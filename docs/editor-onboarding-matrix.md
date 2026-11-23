# 编辑器接入矩阵（M42 真实接入验收链）

> 权威表。`scripts/verify-m42.mjs` 直接读本文件断言：六个编辑器 × 三件套（MCP / 规则 / 钩子）每一格必须有状态，且状态只能取三种值之一。表外不另设口径。
>
> 口径来源：`docs/11-phase4-schedule.md` §M42。状态定义：
>
> - `真机通过`：本机已有机器可读证据（注入字节数或注入标记 + 调用分析行号），证据列必须写明可复算的位置。
> - `代码就绪待重启`：配置写入链路已由 `verify:m42` 断言成立，但缺“重启编辑器后真实注入/真实调用”的证据。
> - `不适用`：该编辑器本身没有这一类接入面（例如 Codex CLI 没有钩子通道），原因列必须写明。
>
> 证据不得来自 CHANGELOG 或发布说明的自述，必须能回到本机文件、会话日志或 `memory_mcp_call` 行。

## 一、矩阵

| 编辑器 | MCP 注册 | 项目规则 | 会话钩子 | 证据 |
|---|---|---|---|---|
| ZCode | 真机通过 | 真机通过 | 代码就绪待重启 | MCP：`memory_mcp_call` client=`zcode` 行 1–21（2026-11-22T02:17:28Z…09:40:55Z，21 次）；规则：`~/.zcode/AGENTS.md` 1003 字节含 `lens-memory:start` 块；钩子：`~/.zcode/cli/config.json` 已写 `hooks.enabled=true` + SessionStart 组，本机日志无该钩子产生的注入记录 |
| Claude Code | 代码就绪待重启 | 真机通过 | 代码就绪待重启 | MCP：`~/.claude.json` 已注册 `lens-memory`，但 `memory_mcp_call` 无 `claude*` 行（未连过）；规则：`~/.claude/CLAUDE.md` 1003 字节含 `lens-memory:start` 块；钩子：`~/.claude/settings.json` 已写入 SessionStart 组 |
| Codex CLI | 代码就绪待重启 | 真机通过 | 不适用 | Codex CLI 无 SessionStart 钩子通道，注册表只有 mcp/rules 两个目标；MCP：`~/.codex/config.toml` 含 `[mcp_servers."lens-memory"]` 段，无调用记录；规则：`~/.codex/AGENTS.md` 1003 字节含 `lens-memory:start` 块 |
| Qoder | 代码就绪待重启 | 真机通过 | 不适用 | Qoder 桌面端无 MCP 会话记录（`memory_mcp_call` 无 `qoder*` 行）；规则：`~/.qoder/AGENTS.md` 990 字节含 `lens-memory:start` 块；注册表无 hook 目标 |
| CodeBuddy | 真机通过 | 真机通过 | 代码就绪待重启 | MCP：`memory_mcp_call` client=`Copilot` 行 26–40（2026-11-23T07:00:55Z…08:48:20Z，15 次；genie 自报 `clientInfo.name = Copilot`）；规则：`~/.codebuddy/rules/RULE.mdc` 1093 字节含 `lens-memory:start` 块；钩子：`~/.codebuddy/settings.json` 已写 `matcher: startup` 组，尚无该组产生的注入记录 |
| DSH | 真机通过 | 真机通过 | 真机通过 | MCP：`memory_mcp_call` client=`dsh-mcp-client` 行 22–25（2026-11-23T05:52:45Z…06:21:36Z，4 次）+ 行 47–48（2026-11-23T09:57:37Z，2 次，serve 重启后新会话 connectedAt 09:55:17Z）+ 行 49–51（2026-11-23T10:45:28Z…10:49:54Z，memory_list/memory_update/memory_search，3 次）；规则：会话 `~/.dsh/sessions/--C-Users-14520-Documents-deepseek-harness-default-workspace--/session-2665b7e4-…` 第 10 行（`user/message`，`source.kind = agent-instructions`）携带 989 字节 `lens-memory` 规则块；钩子：会话 `~/.dsh/sessions/--D-workspace-lens--/session-428c36e5-c50a-4f7e-a73a-461a737c5e7a/session.v4.jsonl.zstd` 第 4 行（`agent/inbox/spliced`，seq 3，target=`next-step`）携带 2425 字节注入，与 `lens-hooks-claude-code` SessionStart 命令（`node src/cli.mjs memory recall --hook --hook-format=claude`）输出 `hookSpecificOutput.additionalContext` 字节相等（`EQUAL: True`），即 bundle→插件→config 重启后真机注入成立 |

## 二、汇总（由 `verify:m42` 实算，不手填）

`verify:m42` 从本表读出每格状态并计数；下表数字必须在脚本输出中一致，否则失败。

| 状态 | 计数 |
|---|---:|
| 真机通过 | 10 |
| 代码就绪待重启 | 6 |
| 不适用 | 2 |
| 空格 | 0 |
| 格总数 | 18 |

## 三、未通过项清单（挂 relay）

按验收标准 B 组第 5 条，每条写清“谁在哪个界面点哪一下”。真机侧 3 批 × 5 分钟节奏见 §四。

| 未通过格 | 差什么 | 谁 / 在哪里 / 做什么 |
|---|---|---|
| ZCode · 会话钩子 | 重启后新会话是否真注入 | 用户：桌面「重启后台服务」→ 打开 ZCode → 新会话发「读取本项目约定」→ 看开场是否带记忆块 |
| Claude Code · MCP 注册 | 需要真机连一次 MCP | 用户：打开 Claude Code → 确认 MCP 面板出现 `lens-memory` → 让它调一次 `memory_search` |
| Claude Code · 会话钩子 | 重启后新会话是否真注入 | 用户：同一会话发「读取本项目约定」→ 看开场是否带记忆块 |
| Codex CLI · MCP 注册 | 需要真机连一次 MCP | 用户：打开 Codex CLI → 确认能列出 `lens-memory` 工具 |
| Qoder · MCP 注册 | 需要真机连一次 MCP | 用户：Qoder 里新开会话 → 确认 MCP 面板出现 `lens-memory` → 让它调一次 `memory_search` |
| CodeBuddy · 会话钩子 | 重启后新会话是否真注入 | 用户：重启 CodeBuddy → 新会话发同一句 |

## 四、真机批次（用户动作，每批约 5 分钟）

| 批次 | 目标编辑器 | 步骤 | 落地后要核的证据 |
|---|---|---|---|
| 1 | ZCode + Claude Code | 桌面「重启后台服务」→ 依次打开两个编辑器 → 各发「读取本项目约定」 | ZCode：开场 `additionalContext` 是否被消费；Claude Code：开场是否带记忆块；两者 `memory_mcp_call` 新增行 |
| 2 | CodeBuddy + DSH | 重启两个编辑器 → 各发同一句 | CodeBuddy：日志 `SessionStart hook provided additional context` 与注入字节；DSH：新会话首次出现 `hooks-claude-code` 且内容含「记忆中心」（DSH 已于 2026-11-23 真机通过，见矩阵行） |
| 3 | Qoder + Codex CLI | 打开两个编辑器 → Qoder 连 MCP、Codex 保持现有接入 | Qoder：`memory_mcp_call` 出现 `qoder*` 行；Codex：MCP 会话名册出现 `codex` |

批次不足时相应格维持 `代码就绪待重启`，本卡记“部分通过”，不拦阶段 B 起跑（`docs/11` 连排纪律）。

## 五、复算命令

```bash
npm run verify:m42
npm test -- test/memory-agents.test.mjs
```

矩阵缺状态格、状态值越界、汇总计数与表格行不一致时，`verify:m42` 直接失败。
