# 缺陷登记：MCP 会话空闲即删（D18 起）

> 来源：2026-11-23 修 M42 期间的真实故障——接力棒三次 `memory_update` 全部返回 `Session terminated`，库内 `updated_at` 停在 10:53:16Z 不动，`memory_mcp_call` 也无对应行。
> 本文按 `docs/06` 的格式登记该缺陷族；不另立排期卡（量小，随下一批镜像进去即可）。
> 基线：`99ae398` / 0.1.94；实测服务 `pid 11276` / `version 0.1.91` / `uptime 17007s`。数字随使用漂移，验收以同一时刻复算为准。
>
> **状态：D18 / D19 / D20 已修（0.1.96，2026-11-23）。** 实现按方案 A：`pruneStaleSessions` 拆成「只标记」的 `markStaleSessions`（GET 路径）与「真清理」的 `reapExpiredSessions`（低频定时器），请求侧命中即清 stale；`closeAllMcpSessions` 从空实现改为真关 transport。验收 `test/mcp-session-d18.test.mjs` 5 条全绿；`verify:m42` 30/30 不回退。

## 一、结论先行

**症状**：建好的 MCP 会话静置超过 10 分钟后，客户端再调任何工具都失败；服务端返回 `404 session not found`，MCP SDK 把它表现为 `Session terminated`。

**根因**：`src/memory/mcp.mjs` 把「名册展示的整洁」和「会话生命周期」混成了一个动作——

```js
const STALE_SESSION_MS = 10 * 60 * 1000;            // :461
function pruneStaleSessions() {
  for (const [id, session] of sessions) {
    if (now - (session.lastSeenAt ?? 0) > STALE_SESSION_MS) sessions.delete(id);   // :465
  }
}
```

三处叠加成灾：

1. `pruneStaleSessions()` 会**真的删会话**，而不只是标记；
2. 它被挂在 `handler.sessionCount` 与 `handler.sessionList` 上（`:534`、`:542`），也就是**每次 `/health` 都执行**——看一眼健康面板就顺手清理；
3. 未知 session 的 `tools/call` 直接 `404`（`:523`），客户端没有重建路径。

**影响面**：所有常驻编辑器的 MCP 接入口。实测证据是可复算的「名册消失」而非某个瞬时秒数：2026-11-23 12:32Z 的快照里 `Copilot`（CodeBuddy）与 `zcode` 尚在名册，到 12:39Z 两者都不见了（同一次查询其余条目仍在），中间没有任何 DELETE——只可能是 prune 删除；用户侧表现为「配置是对的、工具就是调不动」，且**审计表不留痕**（失败的调用不写 `memory_mcp_call`），事后无从查证。

## 二、缺陷总表

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 批次 | 依赖 | 证据 |
|---|---|---|---:|---:|---:|---|---|---|
| D18 | MCP 会话空闲 10 分钟即删，客户端无重建路径 | 记忆中心 | 高 | 0.5 | 0.58 | 下一批 | 无 | E-D18 实测 + 代码 :461/:465/:523 |
| D19 | `/health` 带写副作用：读健康面板会触发会话清理 | 工程硬化 | 中 | 0.25 | 0.29 | 下一批 | 与 D18 同文件串行 | 代码 :534/:542 + E-D18 实测 |
| D20 | prune 只删 Map 不关 transport，会话对象与 server 悬挂 | 工程硬化 | 低 | 0.25 | 0.29 | 下一批 | 与 D18 同文件串行 | 代码对照确证（未做内存压测） |

合计 1 人日，含 15% 缓冲 1.16 人日（逐项四舍五入到分位后求和）。

> 编号说明：D18–D20 接 `docs/06` 的 D01–D17 顺延；D19、D20 与 D18 同文件同函数，**一并修，不单独开批**。严重度按「用户可感知的失败」定：D18 高（工具直接不可用），D19 中（放大器），D20 低（无实测内存证据，仅结构问题）。

## 三、逐缺陷范围与验收

### D18 MCP 会话空闲 10 分钟即删，客户端无重建路径

- 泳道：记忆中心；严重度：高；0.5 人日；与 D19/D20 同批。
- 快照证据（E-D18，2026-11-23 实测，真实服务 127.0.0.1:8787）：

  | 步骤 | 操作 | 结果 |
  |---|---|---|
  | 1 | `initialize`（clientInfo.name=`defect-repro`） | `200`，拿到 session id |
  | 2 | 会话内 `memory_list` | `200`，正常返回 |
  | 3 | `GET /health`（触发 prune） | 名册里本会话 `idle=0` |
  | 4 | 同会话再 `memory_list` | `200` —— **未超阈不误杀**，prune 判断是准的 |
  | 5 | 该客户端审计行数 | `2`（成功调用才落库） |

  反证（伪造未知 session 直接调 `tools/call`）：`404 {"code":-32000,"message":"session not found"}`。
  注意两条 404 分支错误码不同，实现/测试不得混同：`tools/call` 未知会话 → `-32000`（`:523`）；`DELETE` 未知会话 → `-32601`（`:481`）。
  真实故障复现：2026-11-23 三次 `memory_update` 落 `Session terminated`，库内 `updated_at` 停在 `10:53:16Z`，`memory_mcp_call` 从 id 53 直接跳到 54（中间无记录）。

- 设计要点（三选一，建议 A，理由见下）：
  - **A. 只标记不删，请求侧自动续期**：`sessions` 条目类改带 `stale` 标记用于名册展示（**当前 `sessions` 条目无 `stale` 字段，`pruneStaleSessions` 是直接 `delete`**——方案 A 需把 `:465` 的 `sessions.delete(id)` 改为 `session.stale = true`，并给 `buildSession` 的 `session` 对象加 `stale: false` 初值）；`tools/call` 命中的会话若标 stale，先清标记（`session.stale = false`）再 `await session.transport.handleRequest`。名册整洁与会话存活解耦。
  - B. 删的时候让客户端知道：未知 session 返回 `404` 时带 `reset: true` 语义（或改用 MCP 的 `-32001` + 明确 message），由客户端重建。**成本转嫁给所有客户端**，本项目内 6 个编辑器各要改，不建议。
  - C. 阈内滚动续期：每次请求刷新 `lastSeenAt`（已如此），把阈拉到 60 分钟。治标不治本，长任务仍会踩。
  - 建议 **A**：改动只在本文件、名册语义不变、对客户端零要求。
- 验收标准：
  1. 构造空闲超阈会话（测试里把 `STALE_SESSION_MS` 注入为极小值——**当前该值是 `src/memory/mcp.mjs:461` 的模块级 `const`，不可注入**；方案 A 实现时应改为构造参数或导出，否则本验收无法执行），随后**同一 session id** 调 `memory_list` 必须成功，且 `memory_mcp_call` 落行；
  2. 名册仍能显示「该会话已空闲 N 秒」而不误删；
  3. 客户端真 DELETE 时 `sessions` 条目消失（现有行为不回退）；
  4. `verify:m42` A3.3/A3.4（活跃会话 online、历史调用 configured）不回退。
- **实际落地（0.1.96）**：`pruneStaleSessions` → `markStaleSessions`（只置 `session.stale`，不 delete）；`buildSession` 的 session 对象加 `stale:false` / `closed:false`；POST 与 DELETE 命中会话时先清 `stale` 再刷 `lastSeenAt`，客户端无需重连；新增 `sessionTotal()` 报 Map 实际大小，`sessionCount/sessionList` 报「名册内（未超阈）」会话数，读数语义已区分。阈值经 `reapAfterMs` 注入（默认仍 10 分钟），真清理窗口 = 6 倍。

### D19 `/health` 带写副作用：读健康面板会触发会话清理

- 泳道：工程硬化；严重度：中；0.25 人日；与 D18 同函数，串行。
- 快照证据：`src/cli.mjs:854-855` 把 `sessionCount()` / `sessionList()` 接进 `/health.memory`；`src/memory/mcp.mjs:534/542` 两者都调 `pruneStaleSessions()`。前端 `desktop/renderer/memory.js:507` 的 `loadService()` 每次打开服务状态页都会 `GET /health`。
- 范围与理由：GET 请求不应改变服务端状态。现在「看一眼健康面板」等于「主动清理会话」，把 D18 的故障概率放大到每开一次页面一次。
- 设计要点：`sessionCount` / `sessionList` 改为**只读**——名册计算改成纯函数（用 `STALE_SESSION_MS` 判断是否计入展示，不 delete）；清理动作移到真正需要的地方（例如 `onsessionclosed` 或独立的低频定时器）。
- 验收标准：
  1. 连续调 `/health` 20 次，`sessions.size` 与所有 session id 保持不变（新增单测）；
  2. 名册仍能隐藏超阈条目（展示语义不回退）；
  3. `verify:m42` A3 组全绿。
- **实际落地（0.1.96）**：`sessionCount` / `sessionList` 只调 `markStaleSessions`，移除全部删除动作；验收用例连读 20 次后断言 `sessionTotal()` 与会话 id 集合均不变，且两个会话仍能 200 调通。

### D20 prune 只删 Map 不关 transport，会话对象与 server 悬挂

- 泳道：工程硬化；严重度：低；0.25 人日；与 D18 同函数，串行。
- 快照证据：`pruneStaleSessions()` 只有 `sessions.delete(id)`；`buildSession()`（`:435-456`）创建的 `McpServer` / `StreamableHTTPServerTransport` 上没有对应的 `close()` 调用。同文件 `DELETE` 分支（`:475-484`）走的是 `transport.handleRequest`，由 SDK 触发 `onsessionclosed`。
- 范围与理由：`sessions.delete` 后 transport 仍持有 `server.connect(transport)` 的 promise 与监听器，属悬挂对象。**本条无内存实测证据**，只从结构判定；不主张它会泄漏放大，只要求修 D18 时顺手把关闭路径补上。
- 设计要点：删会话前 `await session.transport.close()`（或 `session.server.close()`），并确保 `onsessionclosed` 与 `transport.onclose` 不重复删除（现有两处都 `sessions.delete`，本身是幂等的，但要避免 close 触发递归）。
- 验收标准：
  1. 单测：构造会话 → 强制清理 → 断言 `transport` 的 `onclose` 已触发一次（可用 spy）；
  2. `DELETE` 路径不回退（未知会话 `404 {"code":-32601,"message":"session not found"}` 语义保持，不得改变错误码，见 D18 快照证据注）；
  3. 无重复删除（同时挂 `onsessionclosed` 与 `onclose` 时不炸）；
  4. `transport.close()` 后 `onsessionclosed` 不得再次触发 close（防递归删除）。
- **实际落地（0.1.96）**：新增 `reapExpiredSessions()`（唯一真清理入口，close 前先判 `closed`，close 后兜底摘 Map 并计数）；`closeAllMcpSessions` 从空实现改为调用 `handler.closeSessionTransports()`（逐条 close，失败继续）；`transport.onclose` 里置 `session.closed = true` 并摘 Map，作为「关闭」的唯一真相。cli 侧接 `reapIntervalMs: 5 分钟`（`unref`），清理只在定时器里发生，GET 不触发。验收用 spy 包**服务端** transport 计数，断言只 close 一次、二次 reap 不重复。

### D21 Claude Code 钩子命令不可执行（2026-11-23 修 M42 时发现，同批修复）

- 泳道：记忆中心；严重度：高；0.5 人日（已落地）。
- 快照证据（本机实测）：`~/.claude/settings.json` 里 SessionStart 命令是
  `lens memory recall --project "$PWD" "本项目约定与历史决策" || true`。
  实测 `lens: command not found`（PATH 上没有该命令）；且命令缺 `--hook`、
  `--hook-format`、`--hook-marker` 三个参数——即便跑起来也只输出纯文本，
  Claude Code 读不到 `hookSpecificOutput.additionalContext`。尾部 `|| true`
  让失败完全静默。
- 根因：`AGENT_EDITORS` 里 claude 的 `hook.format` 是 `claude-hooks`，但
  `editorDefaultHook()` 只对 zcode / dsh / codebuddy 三个 format 给了专属
  构造函数，claude 落到了 `DEFAULT_HOOK_COMMAND`——那条模板只有
  `${HOOK_MARKER} --project "$PWD" ...`，既依赖 PATH 上的 `lens`，又不带钩子参数。
- 修复：新增 `buildClaudeHookCommand(launcher)`，与 dsh 同语义（`--hook
  --hook-format=claude --project "$PWD" --hook-marker ...`），走本机 CLI 入口
  而非裸 `lens`，去掉 bash 专属的 `|| true`；`editorDefaultHook` 增加
  `claude-hooks` 分支。已对本机 `~/.claude/settings.json` 重写（备份在
  `~/.lens/backups/editor-configs/claude-settings.json.20261123-213604.bak`）。
- 验收：`test/memory-agents.test.mjs` 新增 D21 用例——断言走本机 CLI 入口、
  三个参数齐备、用 `$PWD`、不带 `|| true`、写入后读回一致；反向验证（撤掉
  claude 分支）该用例必红，且报出正是那条坏命令。
- **同时补上检查缺口**：`verify:m42` 的 A2c.2 此前只查命令里有没有 marker
  字样——坏命令的 marker 出现在**命令名**位置（`lens memory recall`），照样
  能通过。现改为必须同时具备 `--hook`、`--hook-marker`，非 zcode 还必须有
  `--hook-format=claude`。反向验证时该组当场报
  `claude(applied;缺 --hook/--hook-marker/--hook-format=claude)`。
- 教训：这条缺陷与 D18 同型——都是「配置看起来写好了、其实从不生效」。区别
  是 D18 卡在会话生命周期，D21 卡在命令本身能不能跑。M42 的 A 组验收本该
  抓住它，是断言太宽放过了。

## 四、复算与调整

- 工期：沿用 `docs/06` 公式（人日 ×(1+15%) 逐项四舍五入到分位后求和）；本族合计 1 人日 / 含缓冲 1.16。
- 复现脚本：本轮在 `.box-agent-scratch/repro-session-prune.mjs`（临时，未入库）。若要长期保留，建议**新增** `verify:m42` 的 A6 组（当前 `scripts/verify-m42.mjs` 止于 A5、无 A4/A6 组，需扩组）或独立 `scripts/verify-d18.mjs`。
- 证据时效：E-D18 的实测发生在 `service.version=0.1.91`；修复应落在 0.1.95，验收时先确认服务重启到新版本（`/health.service.version`），否则测的是旧进程。
- 风险登记：
  - D18 方案 A 会把「看起来消失」的会话留在内存里——若某客户端真的永不回来，条目会积累。缓解：名册只展示阈内条目，内部 Map 用低频定时器（如 1 小时）做一次真清理并 close，**不在 GET 路径上做**；该定时器清理处正是 **D20 `transport.close()` 的落地位置**，两条缺陷在此收敛，实现时一并接线。
  - D19 改只读后，`/health` 的 `mcpSessions` 数字语义要写清（是「阈内会话数」还是「Map 大小」），避免页面读数再次漂移。

## 五、与 M42 的关系

- 这三条**不阻塞** M42 收口：M42 验的是「配置是否真注入」，D18 影响的是「MCP 工具长会话可用性」，属不同链路。
- 但 M42 的 A5 组取证脚本（`probe:hook`）与 `verify:m42` 都依赖 MCP 可用性，**修完 D18 前不要用它做长时段交叉验证**（会误判成注入失败）。**这是施工顺序约束**：接力棒「下一步」须保留「M42 剩余 4 格 → 修 D18/D19/D20 → 补 Claude Code 钩子取证」的次序，勿在 D18 修复前跑长时窗交叉验证。
- 建议顺序：M42 剩余 4 格真机批次 → D18/D19/D20 一并修（同文件，一次动完）→ 再回头补 M42 的 Claude Code 钩子取证通道。
