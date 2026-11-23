import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep as pathSep } from 'node:path';
import { test } from 'node:test';

import { AGENT_EDITORS, createAgentsService, MCP_SERVER_KEY, RULES_START, RULES_END, HOOK_MARKER } from '../src/memory/agents.mjs';
import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { createMemoryApiHandler } from '../src/memory/api.mjs';

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-agents-'));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

function makeService({ dir, sessions = () => [], callHistory = () => [], bundleDir = null, dshCli = null } = {}) {
  return createAgentsService({
    homeDir: dir,
    dataDir: join(dir, '.lens'),
    defaultUrl: 'http://127.0.0.1:8787/mcp',
    sessions,
    callHistory,
    bundleDir: bundleDir ?? join(dir, 'dsh-bundle'),
    // 测试不跑真实 dsh CLI；安装完成态由测试写 profile package.json 模拟
    dshCli,
  });
}

const URL = 'http://127.0.0.1:8787/mcp';

test('agents registry: six editors with stable home-relative paths, no write targets outside the registry', () => {
  const ids = AGENT_EDITORS.map((editor) => editor.id);
  assert.deepEqual(ids, ['zcode', 'claude', 'codex', 'qoder', 'codebuddy', 'dsh']);
  for (const editor of AGENT_EDITORS) {
    for (const key of ['mcp', 'rules', 'hook']) {
      const target = editor[key];
      if (!target) continue;
      // 注册表路径必须 home 相对、posix 分隔、不含穿越段（AppData 下也有合法目标，
      // 例如 CodeBuddy 桌面端的 connectors/mcp.json，所以不强制点前缀）
      assert.ok(!target.file.includes('\\'), `${editor.id}.${key} uses a home-relative posix path`);
      assert.ok(!target.file.startsWith('/') && !target.file.includes('..'), `${editor.id}.${key} stays inside home`);
    }
  }
  assert.ok(AGENT_EDITORS.every((editor) => editor.rules), 'every editor exposes a rules target');
  assert.ok(AGENT_EDITORS.filter((editor) => editor.mcp).length >= 5, 'at least five editors have MCP targets');
});

test('agents service: zcode nested mcp.servers apply/remove round-trip preserves unrelated keys', () => {
  const home = makeHome();
  try {
    const config = join(home.dir, '.zcode', 'cli', 'config.json');
    mkdirSync(join(home.dir, '.zcode', 'cli'), { recursive: true });
    writeFileSync(config, `${JSON.stringify({ mcp: { servers: { other: { url: 'http://127.0.0.1:9/mcp' } } } }, null, 2)}\n`, 'utf8');
    const agents = makeService(home);
    const applied = agents.applyConfig({ editor: 'zcode', target: 'mcp', action: 'apply', url: URL });
    assert.ok(applied.ok && applied.status === 'applied' && applied.backup, 'apply reports backup');
    const data = JSON.parse(readFileSync(config, 'utf8'));
    assert.equal(data.mcp.servers[MCP_SERVER_KEY].url, URL);
    assert.equal(data.mcp.servers[MCP_SERVER_KEY].type, 'http');
    assert.equal(data.mcp.servers.other.url, 'http://127.0.0.1:9/mcp', 'unrelated server untouched');
    assert.ok(existsSync(applied.backup), 'backup file exists');

    // 幂等：同 URL 重复 apply 不写盘（备份不增长）
    const backupsBefore = existsSync(applied.backup);
    const again = agents.applyConfig({ editor: 'zcode', target: 'mcp', action: 'apply', url: URL });
    assert.ok(again.ok && again.note && backupsBefore, 'repeat apply is a no-op');

    const removed = agents.applyConfig({ editor: 'zcode', target: 'mcp', action: 'remove' });
    assert.ok(removed.ok && removed.status === 'not-applied');
    const after = JSON.parse(readFileSync(config, 'utf8'));
    assert.equal(after.mcp.servers[MCP_SERVER_KEY], undefined);
    assert.equal(after.mcp.servers.other.url, 'http://127.0.0.1:9/mcp', 'remove keeps unrelated keys');
  } finally {
    home.cleanup();
  }
});

test('agents service: claude top-level mcpServers + rules markers + hooks apply/remove', () => {
  const home = makeHome();
  try {
    const agents = makeService(home);
    // ~/.claude.json 不存在 → apply 直接创建
    const applied = agents.applyConfig({ editor: 'claude', target: 'mcp', action: 'apply', url: URL });
    assert.ok(applied.ok && applied.status === 'applied' && !applied.backup, 'creating a missing file has no backup');
    assert.equal(JSON.parse(readFileSync(join(home.dir, '.claude.json'), 'utf8')).mcpServers[MCP_SERVER_KEY].url, URL);

    // 规则片段：marker 块写入 CLAUDE.md
    const rulesApplied = agents.applyConfig({ editor: 'claude', target: 'rules', action: 'apply' });
    assert.ok(rulesApplied.ok && rulesApplied.status === 'applied');
    const md = readFileSync(join(home.dir, '.claude', 'CLAUDE.md'), 'utf8');
    assert.ok(md.includes(RULES_START) && md.includes(RULES_END), 'marker block present');
    assert.ok(md.includes('memory_search'), 'default snippet body present');
    const list = agents.listEditors().find((editor) => editor.id === 'claude');
    assert.equal(list.targets.rules.status, 'applied');

    // hook：settings.json 不存在也直接创建
    const hookApplied = agents.applyConfig({ editor: 'claude', target: 'hook', action: 'apply' });
    assert.ok(hookApplied.ok && hookApplied.status === 'applied');
    const settings = JSON.parse(readFileSync(join(home.dir, '.claude', 'settings.json'), 'utf8'));
    assert.equal(settings.hooks.SessionStart.length, 1);
    assert.ok(settings.hooks.SessionStart[0].hooks[0].command.includes(HOOK_MARKER));
    assert.equal(settings.hooks.SessionStart[0].hooks[0].type, 'command');

    // hook 移除后 SessionStart 键清空（不留空壳，不碰其他键）
    const hookRemoved = agents.applyConfig({ editor: 'claude', target: 'hook', action: 'remove' });
    assert.ok(hookRemoved.ok && hookRemoved.status === 'not-applied');
    const cleaned = JSON.parse(readFileSync(join(home.dir, '.claude', 'settings.json'), 'utf8'));
    assert.equal(cleaned.hooks?.SessionStart, undefined);

    // 规则片段移除：块消失，其余内容保留
    writeFileSync(join(home.dir, '.claude', 'CLAUDE.md'), '# 我的规则\n\nkeep this\n', 'utf8');
    agents.applyConfig({ editor: 'claude', target: 'rules', action: 'apply' });
    const removedRules = agents.applyConfig({ editor: 'claude', target: 'rules', action: 'remove' });
    assert.ok(removedRules.ok);
    const mdAfter = readFileSync(join(home.dir, '.claude', 'CLAUDE.md'), 'utf8');
    assert.ok(mdAfter.includes('# 我的规则') && mdAfter.includes('keep this'));
    assert.ok(!mdAfter.includes(RULES_START), 'marker block removed');
  } finally {
    home.cleanup();
  }
});

test('agents service: zcode hook apply writes hooks.events.SessionStart with enabled:true, preserves user groups, remove leaves enabled', () => {
  const home = makeHome();
  try {
    const config = join(home.dir, '.zcode', 'cli', 'config.json');
    mkdirSync(join(home.dir, '.zcode', 'cli'), { recursive: true });
    writeFileSync(config, `${JSON.stringify({
      mcp: { servers: { other: { url: 'http://127.0.0.1:9/mcp' } } },
      hooks: { enabled: false, events: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } },
    }, null, 2)}\n`, 'utf8');
    const agents = createAgentsService({
      homeDir: home.dir,
      dataDir: join(home.dir, '.lens'),
      defaultUrl: URL,
      cliEntry: 'D:/x/lens/src/cli.mjs',
    });
    const list = agents.listEditors().find((editor) => editor.id === 'zcode');
    assert.ok(list.targets.hook, 'zcode exposes a hook target');
    assert.equal(list.targets.hook.status, 'not-applied');
    assert.ok(list.targets.hook.defaultCommand.includes('D:/x/lens/src/cli.mjs'), 'zcode default command launches via the local lens entry');
    assert.ok(list.targets.hook.defaultCommand.includes('${ZCODE_PROJECT_DIR}'), 'project dir comes from the zcode template variable');
    assert.ok(list.targets.hook.defaultCommand.includes(HOOK_MARKER), 'marker travels inside the command');

    const applied = agents.applyConfig({ editor: 'zcode', target: 'hook', action: 'apply' });
    assert.ok(applied.ok && applied.status === 'applied');
    const data = JSON.parse(readFileSync(config, 'utf8'));
    assert.equal(data.hooks.enabled, true, 'runner explicitly enabled');
    assert.equal(data.hooks.events.SessionStart.length, 1);
    const hook = data.hooks.events.SessionStart[0].hooks[0];
    assert.equal(hook.type, 'command');
    assert.ok(hook.command.includes(HOOK_MARKER));
    assert.equal(data.hooks.events.UserPromptSubmit[0].hooks[0].command, 'echo hi', 'foreign event groups untouched');
    assert.equal(data.mcp.servers.other.url, 'http://127.0.0.1:9/mcp', 'mcp registration untouched');

    // 幂等：同命令重复 apply 是 no-op
    const again = agents.applyConfig({ editor: 'zcode', target: 'hook', action: 'apply' });
    assert.ok(again.ok && again.note, 'repeat apply is a no-op');

    // 命令在但 enabled 被用户关掉 → 未应用；再 apply 重新打开
    data.hooks.enabled = false;
    writeFileSync(config, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    const disabled = agents.listEditors().find((editor) => editor.id === 'zcode');
    assert.equal(disabled.targets.hook.status, 'not-applied', 'command without enabled is not applied');
    const reenabled = agents.applyConfig({ editor: 'zcode', target: 'hook', action: 'apply' });
    assert.ok(reenabled.ok && reenabled.status === 'applied', 're-apply re-enables the runner');
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).hooks.enabled, true);

    // 移除：lens 的组消失，用户的组与 enabled 原样保留
    const removed = agents.applyConfig({ editor: 'zcode', target: 'hook', action: 'remove' });
    assert.ok(removed.ok && removed.status === 'not-applied');
    const after = JSON.parse(readFileSync(config, 'utf8'));
    assert.equal(after.hooks.events.SessionStart, undefined);
    assert.equal(after.hooks.enabled, true, 'remove does not touch the enabled flag');
    assert.equal(after.hooks.events.UserPromptSubmit[0].hooks[0].command, 'echo hi');
    assert.equal(after.mcp.servers.other.url, 'http://127.0.0.1:9/mcp');
  } finally {
    home.cleanup();
  }
});

test('agents service: codex TOML section splice preserves foreign sections and rejects on replace', () => {
  const home = makeHome();
  try {
    const toml = join(home.dir, '.codex', 'config.toml');
    mkdirSync(join(home.dir, '.codex'), { recursive: true });
    const original = [
      'model = "gpt-5.6-luna"',
      '',
      '[mcp_servers.cua_repl]',
      'command = "C:\\\\ChatGPT.exe"',
      'enabled = false',
      '',
      '[desktop]',
      'localeOverride = "zh-CN"',
    ].join('\n');
    writeFileSync(toml, original, 'utf8');
    const agents = makeService(home);
    const applied = agents.applyConfig({ editor: 'codex', target: 'mcp', action: 'apply', url: URL });
    assert.ok(applied.ok && applied.status === 'applied');
    const text = readFileSync(toml, 'utf8');
    assert.ok(text.includes('[mcp_servers."lens-memory"]'), 'section header written');
    assert.ok(text.includes(`url = "${URL}"`), 'url line written');
    assert.ok(text.includes('[mcp_servers.cua_repl]') && text.includes('enabled = false'), 'foreign server section intact');
    assert.ok(text.includes('[desktop]') && text.includes('localeOverride = "zh-CN"'), 'later sections intact');
    assert.ok(text.includes('model = "gpt-5.6-luna"'), 'preamble intact');

    // 换 URL：原节被替换而不是追加第二份
    const second = agents.applyConfig({ editor: 'codex', target: 'mcp', action: 'apply', url: 'http://127.0.0.1:9999/mcp' });
    assert.ok(second.ok);
    const text2 = readFileSync(toml, 'utf8');
    assert.equal((text2.match(/\[mcp_servers\."lens-memory"\]/g) ?? []).length, 1, 'exactly one section');
    assert.ok(text2.includes('127.0.0.1:9999'), 'url replaced');

    // 移除：其他表全部保留
    const removed = agents.applyConfig({ editor: 'codex', target: 'mcp', action: 'remove' });
    assert.ok(removed.ok && removed.status === 'not-applied');
    const text3 = readFileSync(toml, 'utf8');
    assert.ok(!text3.includes('lens-memory'), 'section gone');
    assert.ok(text3.includes('[mcp_servers.cua_repl]') && text3.includes('[desktop]'), 'foreign sections survive removal');
  } finally {
    home.cleanup();
  }
});

test('agents service: parse-error config refuses writes, custom content lands, health merges sessions/history', () => {
  const home = makeHome();
  try {
    const config = join(home.dir, 'AppData', 'Roaming', 'CodeBuddy CN', 'connectors', 'mcp.json');
    mkdirSync(join(home.dir, 'AppData', 'Roaming', 'CodeBuddy CN', 'connectors'), { recursive: true });
    writeFileSync(config, '{ not json !!!', 'utf8');
    const agents = makeService(home);
    const rejected = agents.applyConfig({ editor: 'codebuddy', target: 'mcp', action: 'apply', url: URL });
    assert.ok(!rejected.ok && rejected.error.includes('解析失败'), 'parse-error refuses the write');
    assert.equal(readFileSync(config, 'utf8'), '{ not json !!!', 'broken file untouched');
    const status = agents.listEditors().find((editor) => editor.id === 'codebuddy');
    assert.equal(status.targets.mcp.status, 'parse-error');

    // 自定义片段内容与自定义 hook 命令透传
    const custom = agents.applyConfig({ editor: 'qoder', target: 'rules', action: 'apply', content: '# 自定义记忆规则' });
    assert.ok(custom.ok);
    assert.ok(readFileSync(join(home.dir, '.qoder', 'AGENTS.md'), 'utf8').includes('# 自定义记忆规则'));

    // 健康度：配置 applied + 活跃会话 → online；只有历史调用 → configured
    const agentsWithLive = createAgentsService({
      homeDir: home.dir,
      dataDir: join(home.dir, '.lens'),
      sessions: () => [{ client: 'zcode', connectedAt: '2026-11-22T01:38:18.000Z', lastSeenAt: '2026-11-22T01:38:18.000Z', idleSeconds: 5 }],
      callHistory: () => [{ client: 'codebuddy', lastCallAt: '2026-11-21T10:00:00.000Z' }],
    });
    const zcodeHome = join(home.dir, '.zcode', 'cli');
    mkdirSync(zcodeHome, { recursive: true });
    agentsWithLive.applyConfig({ editor: 'zcode', target: 'mcp', action: 'apply', url: URL });
    const editors = agentsWithLive.listEditors();
    const zcode = editors.find((editor) => editor.id === 'zcode');
    const codebuddy = editors.find((editor) => editor.id === 'codebuddy');
    const dsh = editors.find((editor) => editor.id === 'dsh');
    assert.equal(zcode.health, 'online', 'live session wins');
    assert.ok(zcode.session && zcode.session.client === 'zcode');
    assert.equal(codebuddy.health, 'unconfigured', 'parse-error file is not applied');
    assert.ok(codebuddy.lastCallAt, 'history timestamp surfaces');
    assert.equal(dsh.health, 'unconfigured');
    // dsh 现在有 mcp/hook 目标（cordis 补丁块 + 桥插件 hooks 文件），未接入时 missing-file
    assert.equal(dsh.targets.mcp.status, 'missing-file');
    assert.equal(dsh.targets.hook.status, 'missing-file');
    assert.ok(dsh.targets.rules, 'dsh keeps its rules target');
  } finally {
    home.cleanup();
  }
});

test('agents service: unknown editor/target/action rejected, url validated', () => {
  const home = makeHome();
  try {
    const agents = makeService(home);
    assert.ok(!agents.applyConfig({ editor: 'vscode', target: 'mcp', action: 'apply', url: URL }).ok, 'unknown editor');
    assert.ok(!agents.applyConfig({ editor: 'zcode', target: 'plugin', action: 'apply' }).ok, 'unknown target');
    assert.ok(!agents.applyConfig({ editor: 'zcode', target: 'mcp', action: 'reboot' }).ok, 'unknown action');
    assert.ok(!agents.applyConfig({ editor: 'zcode', target: 'mcp', action: 'apply', url: 'not a url' }).ok, 'bad url');
    assert.ok(!agents.applyConfig({ editor: 'zcode', target: 'mcp', action: 'apply', url: 'ftp://x/y' }).ok, 'bad protocol');
  } finally {
    home.cleanup();
  }
});

test('agents api: GET /api/memory/agents + POST apply through the http router', async () => {
  const home = makeHome();
  const db = openMemoryDatabase(join(home.dir, 'memory.db'));
  const agents = makeService(home);
  const handler = createMemoryApiHandler({
    db,
    config: { retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 }, embedding: null },
    configPath: join(home.dir, 'lens.config.json'),
    dataDir: join(home.dir, '.lens'),
    memoryDbPath: join(home.dir, 'memory.db'),
    agents,
  });
  const server = createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const listed = await (await fetch(`${base}/api/memory/agents`)).json();
    assert.ok(listed.ok && Array.isArray(listed.editors) && listed.editors.length === 6);
    assert.ok(listed.defaults.url.includes('/mcp'), 'defaults.url exposed');
    assert.ok(listed.defaults.rules.includes('memory_search'), 'default rules snippet exposed');
    assert.ok(listed.defaults.hookCommand.includes(HOOK_MARKER), 'default hook command exposed');
    assert.ok(listed.names && listed.names.mcp === 'MCP 注册');

    const apply = await fetch(`${base}/api/memory/agents/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ editor: 'qoder', target: 'mcp', action: 'apply', url: URL }),
    });
    assert.equal(apply.status, 200);
    const applyBody = await apply.json();
    assert.ok(applyBody.ok && applyBody.status === 'applied');
    assert.ok(existsSync(join(home.dir, '.qoder', 'mcp.json')), 'config file created by apply');

    const bad = await fetch(`${base}/api/memory/agents/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ editor: 'nope', target: 'mcp', action: 'apply' }),
    });
    assert.equal(bad.status, 400, 'unknown editor is a 400');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    closeDatabase(db);
    home.cleanup();
  }
});

test('agents service: dsh hook ships as a content-only bundle installed via the dsh CLI', () => {
  const home = makeHome();
  try {
    const svc = makeService({ dir: home.dir });
    const hooksPath = join(home.dir, '.dsh', 'profiles', 'desktop', 'lens-hooks.json');
    const cordisPath = join(home.dir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
    const bundleDir = join(home.dir, 'dsh-bundle');
    mkdirSync(join(home.dir, '.dsh', 'profiles', 'desktop'), { recursive: true });
    // 用户既有补丁行必须原样保留
    writeFileSync(cordisPath, '- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n  config:\n    preference: system\n');

    // 没有 dsh CLI 时 bundle 落盘但安装未完成：ok=false 并指引到插件页
    const hook = svc.applyConfig({ editor: 'dsh', target: 'hook', action: 'apply' });
    assert.equal(hook.ok, false, 'install cannot finish without the dsh CLI');
    assert.ok(hook.note.includes('插件页'));
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8'));
    assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
    const patch = readFileSync(join(bundleDir, 'cordis.patch.yml'), 'utf8');
    assert.ok(patch.includes("name: '@deepseek-ai/dsh-hooks-claude-code'"), 'patch inserts the hooks bridge');
    assert.ok(patch.includes(`configPath: "${hooksPath.split(pathSep).join('/')}"`), 'configPath rendered posix');
    const hooksData = JSON.parse(readFileSync(hooksPath, 'utf8'));
    const command = hooksData.hooks.SessionStart[0].hooks[0].command;
    assert.ok(command.includes(HOOK_MARKER), 'hook command carries the marker');
    assert.ok(command.includes('--hook-format=claude'), 'dsh hook uses the claude output shape');
    assert.ok(command.includes('"$PWD"'), 'dsh hook resolves the project dir via $PWD');

    // 模拟 dsh CLI 安装完成（link 依赖 + bundles 列表）→ 钩子目标 applied
    writeFileSync(join(home.dir, '.dsh', 'profiles', 'desktop', 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { '@local/lens-memory-bundle': `link:${bundleDir.split(pathSep).join('/')}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/lens-memory-bundle'] } },
    }, null, 2));
    const listed = svc.listEditors().find((editor) => editor.id === 'dsh');
    assert.equal(listed.targets.hook.status, 'applied');
    assert.equal(listed.targets.hook.bundle.installed, true);

    // mcp 块只承载 mcp 行：钩子留在 bundle，不再写进 profile patch
    const mcp = svc.applyConfig({ editor: 'dsh', target: 'mcp', action: 'apply', url: URL });
    assert.equal(mcp.ok, true);
    const cordis = readFileSync(cordisPath, 'utf8');
    assert.ok(cordis.includes('# lens-memory:start') && cordis.includes('# lens-memory:end'));
    assert.ok(cordis.includes('id: lens-mcp-client') && cordis.includes('transport: streamable-http'));
    assert.ok(!cordis.includes('lens-hooks-claude-code'), 'hooks stay in the bundle, not the profile patch');
    assert.ok(cordis.includes('id: ui-theme'), 'user patch rows preserved');

    // 幂等：同内容重复 apply mcp 是 no-op
    const again = svc.applyConfig({ editor: 'dsh', target: 'mcp', action: 'apply', url: URL });
    assert.equal(again.status, 'applied');
    assert.ok(again.note?.includes('未改动'));

    // remove：bundle patch 置空（合法禁用层），安装保持
    assert.equal(svc.applyConfig({ editor: 'dsh', target: 'hook', action: 'remove' }).ok, true);
    assert.equal(readFileSync(join(bundleDir, 'cordis.patch.yml'), 'utf8'), '[]\n');
    const after = svc.listEditors().find((editor) => editor.id === 'dsh');
    assert.equal(after.targets.hook.status, 'not-applied');
    assert.equal(after.targets.hook.bundle.installed, true);
  } finally {
    home.cleanup();
  }
});

test('agents service: codebuddy hook writes settings.json directly and preserves foreign hooks', () => {
  const home = makeHome();
  try {
    const svc = makeService({ dir: home.dir });
    const settingsPath = join(home.dir, '.codebuddy', 'settings.json');
    const komCommand = '"D:\\nodejs\\node.exe" "D:\\workspace\\keep-one-memory\\scripts\\kom.mjs" boot --format=plain';
    mkdirSync(join(home.dir, '.codebuddy'), { recursive: true });
    // 真机样张：kom 的 SessionStart（带 matcher）与 SessionEnd 组
    writeFileSync(settingsPath, JSON.stringify({
      enabledPlugins: { 'pptx@codebuddy-plugins-official': true },
      hooks: {
        SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: komCommand, timeout: 15 }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: 'kom capture --entry=codebuddy --hook', timeout: 15 }] }],
      },
    }, null, 2));

    // apply：直接写 settings.json，无需插件市场（一键完成）
    const hook = svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'apply' });
    assert.equal(hook.ok, true);
    assert.equal(hook.status, 'applied');
    assert.ok(hook.note.includes('重启 CodeBuddy'));
    const data = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(data.hooks.SessionStart.length, 2, 'kom group kept, lens group appended');
    const lensGroup = data.hooks.SessionStart.find((group) => group.hooks.some((entry) => entry.command.includes(HOOK_MARKER)));
    assert.equal(lensGroup.matcher, 'startup', 'group matches the host sample shape');
    assert.equal(lensGroup.hooks[0].timeout, 60, 'vector path needs the headroom');
    const command = lensGroup.hooks[0].command;
    assert.ok(command.includes('--hook-format=claude'), 'codebuddy parses hookSpecificOutput.additionalContext');
    assert.ok(command.includes('--project-env CODEBUDDY_PROJECT_DIR'), 'project dir read from the host-injected env var');
    assert.deepEqual(data.hooks.SessionEnd[0].hooks[0].command, 'kom capture --entry=codebuddy --hook', 'SessionEnd untouched');
    assert.equal(data.enabledPlugins['pptx@codebuddy-plugins-official'], true, 'other settings keys untouched');

    // 幂等：同命令重复 apply 不写盘
    const again = svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'apply' });
    assert.equal(again.note, '目标状态已达成，未改动');
    assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).hooks.SessionStart.length, 2);

    // remove：只摘掉 lens 组，kom 组与其余配置留在原处
    const removed = svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'remove' });
    assert.equal(removed.ok, true);
    const after = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(after.hooks.SessionStart.length, 1);
    assert.equal(after.hooks.SessionStart[0].hooks[0].command, komCommand);
    const listed = svc.listEditors().find((editor) => editor.id === 'codebuddy');
    assert.equal(listed.targets.hook.status, 'not-applied');
  } finally {
    home.cleanup();
  }
});

test('agents service: claude hook command carries the full recall invocation (D21)', () => {
  // 2026-11-23 修 D21：claude 此前没有专属构造函数，落到 DEFAULT_HOOK_COMMAND
  // （裸 `lens memory recall --project "$PWD"`）——既依赖 PATH 上的 lens（本机
  // 实测 command not found），又缺 --hook / --hook-format / --hook-marker，
  // 即便跑起来也只输出纯文本，Claude Code 读不到 hookSpecificOutput。
  const home = mkdtempSync(join(tmpdir(), 'lens-claude-hook-'));
  try {
    const svc = createAgentsService({
      homeDir: home,
      dataDir: join(home, '.lens'),
      defaultUrl: URL,
      cliEntry: join(process.cwd(), 'src', 'cli.mjs'),
      nodeAvailable: true,
      bundleDir: join(home, 'dsh-bundle'),
      dshCli: null,
    });
    const claude = svc.listEditors().find((editor) => editor.id === 'claude');
    const command = claude.targets.hook.defaultCommand;

    // 1) 必须走本机 CLI 入口，不能是裸 lens（PATH 上没有它）
    assert.ok(command.startsWith('node "'), `launches via the local CLI entry, got: ${command}`);
    assert.ok(!command.startsWith('lens '), 'must not fall back to a bare lens command');
    // 2) 三个必需参数
    assert.ok(command.includes('--hook '), 'carries --hook (JSON hook output)');
    assert.ok(command.includes('--hook-format=claude'), 'carries the claude output shape');
    assert.ok(command.includes(`--hook-marker "${HOOK_MARKER}"`), 'carries the marker for scoped removal');
    // 3) 项目目录
    assert.ok(command.includes('"$PWD"'), 'project dir comes from the shell PWD');
    // 4) 不夹带 bash 专属的 || true
    assert.ok(!command.includes('|| true'), 'does not append a bash-only guard');
    // 5) 写入后状态为 applied，且读回的命令与默认一致
    const applied = svc.applyConfig({ editor: 'claude', target: 'hook', action: 'apply' });
    assert.ok(applied.ok && applied.status === 'applied');
    const after = svc.listEditors().find((editor) => editor.id === 'claude');
    assert.equal(after.targets.hook.command, command, 'written command matches the default');
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
