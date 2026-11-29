const pad = (value) => String(value).padStart(2, '0');
const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];

function partsOf(ms, timezone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const out = {};
  for (const part of fmt.formatToParts(new Date(ms))) out[part.type] = part.value;
  return out;
}

function dateKey(ms, timezone) {
  const p = partsOf(ms, timezone);
  return `${p.year}-${p.month}-${p.day}`;
}

function shortTime(ms, timezone) {
  if (!Number.isFinite(ms)) return '—';
  const p = partsOf(ms, timezone);
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

function tail2(file) {
  return String(file).split('/').slice(-2).join('/');
}

function headline(session) {
  const clean = session.human.find((item) => item.clean && item.text);
  if (clean) return clean.text.slice(0, 50);
  const hasText = session.human.some((item) => item.text);
  return hasText ? '（无干净用户输入）' : '—（库模式不存正文）';
}

function fmtInt(value) {
  return Number(value ?? 0).toLocaleString('en-US');
}

function moneyText(value, currency, amounts = {}) {
  if (value != null) return `${currency || ''} ${Math.round(value)}`.trim();
  const parts = Object.entries(amounts).map(([code, amount]) => `${code} ${Math.round(amount)}`);
  return parts.length ? parts.join(' / ') : '—';
}

function mdEscape(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function creditsText(value, byUnit = {}) {
  const parts = Object.entries(byUnit ?? {});
  if (parts.length) return parts.map(([unit, amount]) => `${mdEscape(unit)} ${Number(amount).toFixed(1)}`).join(' / ');
  return value !== null && value !== undefined && Number.isFinite(Number(value)) ? Number(value).toFixed(1) : '—';
}

export function renderRecapMd({
  days, since, until, generatedAt, timezone = 'Asia/Shanghai',
  sessions, projects, files, todos, totals, cost,
  bySource = [], sources = null,
  skills = [],
  scannedFiles = 0, skippedByMtime = 0, badLines = 0,
  collected = null, mode = 'store',
  polished = null, llm = null, llmError = null,
}) {
  const lines = [];
  let section = 0;
  const head = (title) => {
    section += 1;
    return `## ${CN_NUM[section - 1]}、${title}`;
  };
  const window = `${dateKey(since, timezone)} ~ ${dateKey(until, timezone)}`;

  lines.push(`# 工作骨架 · ${window}（${days} 天）`, '');
  const coveredSources = sources ?? (bySource.length ? bySource.map((row) => row.source) : ['qoder']);
  lines.push(`> 机器生成 · **工具面覆盖 ${coveredSources.map((source) => mdEscape(({ qoder: 'Qoder CN', dsh: 'DSH', raccoon: '小浣熊' })[source] ?? source)).join(' / ')} 会话**，按源分列；`);
  lines.push('> 库里只存结构化计数（消息数 / 工具调用 / 改动文件）与规则命中的待办引文（≤60 字），不存消息正文。', '');
  lines.push(`> 生成时刻 ${shortTime(generatedAt, timezone)} · 模式 ${mode === 'store' ? '读库' : '现扫'}${collected ? ` · 本轮读取 ${collected.filesRead} 个文件 / 跳过 ${collected.filesSkipped} / 重建 ${collected.filesRebuilt}` : ''} · 坏行 ${badLines}`, '');

  lines.push(head('总览'), '');
  lines.push(`- 会话 ${totals.sessions} 个（主 ${totals.sessions - totals.subagentSessions} / 子代理 ${totals.subagentSessions}）；真人消息 ${totals.human} 条；工具调用 ${fmtInt(totals.tools)} 次；活跃天 ${totals.days} 天`);
  lines.push(`- 项目 ${projects.length} 个：${projects.slice(0, 8).map((p) => mdEscape(p.project)).join('、')}${projects.length > 8 ? ' 等' : ''}`);
  if (cost?.summary) {
    const s = cost.summary;
    const amount = moneyText(s.estimatedAmount, s.currency, s.estimatedAmountsByCurrency);
    const official = moneyText(s.officialAmount, s.currency, s.officialAmountsByCurrency);
    const assumed = moneyText(s.assumedAmount, s.currency, s.assumedAmountsByCurrency);
    lines.push(`- 全源成本（lens report cost ${days}d）：估算 ${mdEscape(amount)}（official ${mdEscape(official)} / assumed ${mdEscape(assumed)}）；真实积分 ${creditsText(s.realCredits, s.creditsByUnit)}；请求 ${s.totalRequests}；已定价 token 覆盖 ${(s.pricedTokenRatio * 100).toFixed(1)}%`);
  }
  lines.push(`- Qoder 会话面 token ${fmtInt(totals.tokens)}（仅库内 qoder 系可关联部分）`, '');

  if (bySource.length) {
    lines.push(head('分源口径'), '');
    lines.push('| 来源 | 会话 | 真人消息 | 工具调用 | 改动 | tokens | 口径 |');
    lines.push('|---|---:|---:|---:|---:|---:|---|');
    for (const row of bySource) {
      lines.push(`| ${mdEscape(row.source)} | ${row.sessions} | ${row.human} | ${row.tools} | ${row.edits ?? 0} | ${row.source === 'qoder' ? fmtInt(row.tokens) : '—'} | ${row.source === 'qoder' ? '可关联用量' : '仅结构计数'} |`);
    }
    lines.push('');
  }

  lines.push(head('按项目'), '');
  lines.push('| 项目 | 会话 | 子代理 | 真人消息 | 工具调用 | Bash | 改动次数 | 改动文件数 | tokens | 活跃天 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const p of projects) {
    lines.push(`| ${mdEscape(p.project)} | ${p.sessions} | ${p.subagentSessions} | ${p.human} | ${p.tools} | ${p.bash} | ${p.edits} | ${p.files} | ${fmtInt(p.tokens)} | ${p.days} |`);
  }
  lines.push('');

  lines.push(head('会话明细（按最近活动）'), '');
  lines.push('| 最近活动 | 来源 | 类型 | 项目 | 模型 | 真人 | 工具 | 开头（标题候选） | 改动文件 Top3 |');
  lines.push('|---|---|---|---|---|---:|---:|---|---|');
  for (const session of sessions) {
    const top3 = Object.entries(session.edits).sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([file, count]) => `${tail2(file)}×${count}`).join(', ') || '—';
    lines.push(`| ${shortTime(session.lastTs, timezone)} | ${mdEscape(session.source ?? 'qoder')} | ${session.subagent ? '子代理' : '主'} | ${mdEscape(session.project)} | ${mdEscape(session.model ?? '—')} | ${session.human.length} | ${session.tools} | ${mdEscape(headline(session))} | ${mdEscape(top3)} |`);
  }
  lines.push('');

  lines.push(head(`改动文件 Top ${files.length}（Edit+Write）`), '');
  if (!files.length) lines.push('（窗口内无写文件调用）');
  for (const file of files) lines.push(`- ${mdEscape(file.file)} — ${file.edits} 次 / ${file.sessions} 会话`);
  lines.push('');

  lines.push(head('待办候选（规则命中，未确认）'), '');
  if (!todos.length) lines.push('（无命中）');
  for (const todo of todos) {
    const status = ({ candidate: '候选', confirmed: '已确认', done: '已完成', ignored: '已忽略' })[todo.status] ?? todo.status;
    lines.push(`- [${todo.status === 'done' ? 'x' : ' '}] ${mdEscape(todo.quote)} · ${mdEscape(status)} · ${shortTime(todo.ts, timezone)} · ${mdEscape(todo.project)} · \`${mdEscape((todo.displaySessionId ?? todo.sessionId).slice(0, 8))}\``);
  }
  lines.push('');

  if (skills.length) {
    lines.push(head('技能使用（Qoder 计数器）'), '');
    lines.push('| 技能 | 次数 | 最近使用 |');
    lines.push('|---|---:|---|');
    for (const skill of skills) lines.push(`| ${mdEscape(skill.skill)} | ${skill.usageCount} | ${shortTime(skill.lastUsedAt, timezone)} |`);
    lines.push('');
  }

  if (polished) {
    lines.push(head('模型叙述（未确认）'), '');
    const destination = llm.destination;
    const destinationText = destination
      ? `${destination.loopback ? '本机回环' : '远程端点（已显式允许）'} ${mdEscape(destination.origin)}`
      : '目的地未记录';
    lines.push(`> 模型 \`${mdEscape(llm.model)}\` · ${llm.promptChars.toLocaleString('en-US')} 字符输入 · ${(llm.elapsedMs / 1000).toFixed(1)}s · 数据发往：${destinationText}`, '');
    lines.push(polished, '');
  }
  if (llmError) {
    lines.push('## 附：模型叙述未生成', '');
    lines.push(`> ${mdEscape(llmError)}`, '');
    lines.push('已降级为骨架；修复 Ollama 后可重跑 `--llm`。', '');
  }

  lines.push(head('覆盖声明'), '');
  lines.push('- 工具面来自 Qoder CN / DSH / 小浣熊 transcript；采集只读，不写源文件。');
  lines.push('- 库内 recap_* 表存结构化计数与待办引文（≤60 字），不存消息正文与 assistant 文本；新增会话需重跑才能进统计。');
  lines.push('- 会话标题只存在于现扫模式；读库模式下该列显示“—”，因为标题来自正文片段。');
  lines.push('- 成本为全源合计（含 CodeBuddy/MiniMax/dsh 等），与 Qoder 会话不是同一口径，不可相互加总。');
  lines.push('- 待办候选来自规则命中的原话；状态变更与操作人写入审计，可撤销；模型若启用，只负责叙述，不产生新待办。');
  return `${lines.join('\n')}\n`;
}

export { dateKey, shortTime };