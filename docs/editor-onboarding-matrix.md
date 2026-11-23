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
| ZCode | 真机通过 | 真机通过 | 真机通过 | MCP：`memory_mcp_call` client=`zcode` 行 1–21（2026-11-22T02:17:28Z…09:40:55Z，21 次）；规则：`~/.zcode/AGENTS.md` 1003 字节含 `lens-memory:start` 块；钩子：会话 `sess_c70b6d07-eb9a-449f-8f22-779a762c45b0`（2026-11-23T11:17:09Z，用户原话「读取本项目约定」）的模型请求第 3 条消息即 `SessionStart hook additional context:`，载荷 4123 字节，去掉 ZCode 补的 `#N` 编号后与当前 `node src/cli.mjs memory recall --hook` 输出 4118 字节逐字相同；同机另两次会话（09:39:56Z / 09:40:32Z）同为 4310 字节（当时接力棒内容不同） |
| Claude Code | 代码就绪待重启 | 真机通过 | 代码就绪待重启 | MCP：`~/.claude.json` 已注册 `lens-memory`，但 `memory_mcp_call` 无 `claude*` 行（未连过）；规则：`~/.claude/CLAUDE.md` 1003 字节含 `lens-memory:start` 块；钩子：**2026-11-23 修 D21**——此前命令是裸 `lens memory recall --project "$PWD"`（实测 `command not found`，且缺 `--hook`/`--hook-format`/`--hook-marker`，带 `\|\| true` 静默失败），已改为走本机 CLI 入口的完整调用并重写 `~/.claude/settings.json`（备份 `claude-settings.json.20261123-213604.bak`）；实测该命令产出 `{continue, hookSpecificOutput.additionalContext}` 4125 字节，但**尚无 Claude Code 真实会话消费它的证据** |
| Codex CLI | 代码就绪待重启 | 真机通过 | 不适用 | Codex CLI 无 SessionStart 钩子通道，注册表只有 mcp/rules 两个目标；MCP：`~/.codex/config.toml` 含 `[mcp_servers."lens-memory"]` 段，无调用记录；规则：`~/.codex/AGENTS.md` 1003 字节含 `lens-memory:start` 块 |
| Qoder | 代码就绪待重启 | 真机通过 | 不适用 | Qoder 桌面端无 MCP 会话记录（`memory_mcp_call` 无 `qoder*` 行）；规则：`~/.qoder/AGENTS.md` 990 字节含 `lens-memory:start` 块；注册表无 hook 目标 |
| CodeBuddy | 真机通过 | 真机通过 | 真机通过 | MCP：`memory_mcp_call` client=`Copilot` 行 26–40（2026-11-23T07:00:55Z…08:48:20Z，15 次；genie 自报 `clientInfo.name = Copilot`）；规则：`~/.codebuddy/rules/RULE.mdc` 1093 字节含 `lens-memory:start` 块；钩子：`probe:hook codebuddy` 两侧对齐——HookExecutor 4 次执行 lens 钩子（当前形态 `--project-env CODEBUDDY_PROJECT_DIR`，2026-11-23 20:07:21.869Z，80ms 后报 `SessionStart hook provided additional context` 并 `Stored hook contexts on request for later injection`），对话 `b23846fab70d4424b0a74741a13850ec` 的 user 消息在 `<system_reminder>` 内、`<user_query>新会话</user_query>` 之前带 4118 字节注入块，与 `probe:hook compare codebuddy` 的当前 CLI 输出逐字相同（EQUAL） |
| DSH | 真机通过 | 真机通过 | 真机通过 | MCP：`memory_mcp_call` client=`dsh-mcp-client` 共 11 次（id 22–53，2026-11-23T05:52:45Z 起，最近一次随本轮回填）；规则：会话 `session-2665b7e4-…` 第 10 行（`user/message`，`source.kind = agent-instructions`）携带 989 字节 `lens-memory` 规则块；钩子：`probe:hook dsh` 在 14 个含 `hooks-claude-code` 的会话中检出 4 条 lens 注入、kom 为 0，其中 `--D-workspace-lens--/session-428c36e5-…` 第 4 行（`agent/inbox/spliced`, seq 3, target=next-step）载荷 4264 字节 / 2425 字符，与 `lens-hooks-claude-code` 的 SessionStart 输出同形 |

## 二、汇总（由 `verify:m42` 实算，不手填）

`verify:m42` 从本表读出每格状态并计数；下表数字必须在脚本输出中一致，否则失败。

| 状态 | 计数 |
|---|---:|
| 真机通过 | 12 |
| 代码就绪待重启 | 4 |
| 不适用 | 2 |
| 空格 | 0 |
| 格总数 | 18 |

## 三、未通过项清单（挂 relay）

按验收标准 B 组第 5 条，每条写清“谁在哪个界面点哪一下”。真机侧 3 批 × 5 分钟节奏见 §四。

| 未通过格 | 差什么 | 谁 / 在哪里 / 做什么 |
|---|---|---|
| Claude Code · MCP 注册 | 需要真机连一次 MCP | 用户：打开 Claude Code → 确认 MCP 面板出现 `lens-memory` → 让它调一次 `memory_search` |
| Claude Code · 会话钩子 | 重启后新会话是否真注入 | 用户：同一会话发「读取本项目约定」→ 看开场是否带记忆块 |
| Codex CLI · MCP 注册 | 需要真机连一次 MCP | 用户：打开 Codex CLI → 确认能列出 `lens-memory` 工具 |
| Qoder · MCP 注册 | 需要真机连一次 MCP | 用户：Qoder 里新开会话 → 确认 MCP 面板出现 `lens-memory` → 让它调一次 `memory_search` |

## 四、真机批次（用户动作，每批约 5 分钟）

| 批次 | 目标编辑器 | 步骤 | 落地后要核的证据 |
|---|---|---|---|
| 1 | ~~ZCode~~（已验 2026-11-23）+ Claude Code | 桌面「重启后台服务」→ 打开 Claude Code → 发「读取本项目约定」 | Claude Code：开场是否带记忆块；`memory_mcp_call` 新增 `claude*` 行。ZCode 侧已留证：`node scripts/hook-inject-probe.mjs compare zcode` → EQUAL |
| 2 | ~~CodeBuddy~~（已验 2026-11-23）+ ~~DSH~~（已验 2026-11-23） | 无待办 | 两格均已留证：`probe:hook compare codebuddy` → EQUAL；`probe:hook dsh` → 4 条 lens 注入、kom 0 |
| 3 | Qoder + Codex CLI | 打开两个编辑器 → Qoder 连 MCP、Codex 保持现有接入 | Qoder：`memory_mcp_call` 出现 `qoder*` 行；Codex：MCP 会话名册出现 `codex` |

批次不足时相应格维持 `代码就绪待重启`，本卡记“部分通过”，不拦阶段 B 起跑（`docs/11` 连排纪律）。

## 五、复算命令

```bash
npm run verify:m42                                  # 矩阵完整性 + 代码侧链路 + 健康度三态 + 声明与证据一致
node scripts/hook-inject-probe.mjs zcode            # ZCode：从 model-io 请求体反证注入
node scripts/hook-inject-probe.mjs compare zcode    # 注入内容 vs 当前 CLI（期望 EQUAL）
node scripts/hook-inject-probe.mjs dsh              # DSH：按载荷形态区分 lens / kom
node scripts/hook-inject-probe.mjs codebuddy        # CodeBuddy：HookExecutor 日志 + 会话注入块两侧对齐
node scripts/hook-inject-probe.mjs compare codebuddy
npm test -- test/memory-agents.test.mjs
```

矩阵缺状态格、状态值越界、汇总计数与表格行不一致时，`verify:m42` 直接失败。
