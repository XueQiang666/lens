# 跨智能体 Token 用量统计：分析报告

> 状态：分析基线（2026-11-18 实测，后续实现以代码、CHANGELOG 与 `docs/README.md` 为准）。当前术语以 `CONTEXT.md` 为准，关键架构决策以 `docs/adr/` 为准。
> 工作区：lens 仓库根目录

## 一、一句话结论

本机能采到用量的有六个源：WorkBuddy、ZCode、Qoder CN、Codex、CodeBuddy、MiniMax Code。其中 **WorkBuddy 的日志字段最全**，一次请求的 token、首字、总时长、分片间隔都有；ZCode、Codex、CodeBuddy 与 MiniMax Code 是精确 token（CodeBuddy 还带真实积分）；Qoder CN 量最大，但 token 只能估算、时序只能近似。Trae 在本机采不到。

项目目标因此定为两层：**实时层**在请求结束后秒级更新，**事后层**落 SQLite 做多维度分析；再加一个桌面悬浮框看当前会话与最近请求。实时不等于逐 token 流式，后者需要网络拦截，第一阶段不做。

## 二、需求与边界

### 2.1 目标

1. 收拢本机各智能体的模型调用用量，持久化保存。
2. 实时层：新请求结束后秒级进入内存聚合与悬浮框。
3. 事后层：支持时间、来源、模型、项目、会话、子代理、状态等多维度统计。
4. 指标覆盖：每次会话与每次请求的 token、首字时间、输出速率、响应时长、缓存、积分。
5. 区分“真实记录”“近似”“本地估算”“积分”四类口径，报表不混用。
6. 全程本地，只读源文件，不复制会话正文。

### 2.2 第一阶段不做

- 不做 agent 编排、任务分发、对话管理。
- 不做逐 token 流式监控；不拦截网络请求。
- 不做云端同步与多机合并。
- 不做完整 Web 应用；悬浮框是桌面小窗，不是大屏。
- 不修改任何客户端的数据文件。
- 不把 Qoder 积分折算成金额。
- 不逆向 Trae 的加密数据库。

### 2.3 交付形态

- 常驻采集器：Node.js 进程，读日志/SQLite/JSONL，写 SQLite，推送实时事件。
- CLI：`ingest`、`query`、`report`，支持 JSON。
- 实时通道：本地 HTTP + SSE。
- 悬浮框：Electron（已拍板），置顶、半透明、可点击穿透，只显示数字。
- 事后报表：Markdown / JSON；HTML 面板放到后面。

## 三、数据源实测盘点

### 3.1 总表

| 来源 | 落盘位置 | 实测规模 | 时间范围 | token | 首字/时长 | 实时方式 |
|---|---|---|---|---|---|---|
| WorkBuddy（国内版） | `~/.workbuddy/logs/<日期>/*.log` | 81 个日志文件；请求指标 1,340 条（11-19 复测，11-17 起有埋点） | 日志目录 2026-11-17 至 11-19 | 精确（prompt / completion / total） | 精确（`ttft_ms`、`total_cost_ms`、分片间隔） | 日志 tail，最容易 |
| WorkBuddy（国际版） | `~/.workbuddy-ai/logs/<日期>/*.log` | 227 个日志文件；请求指标 7 条（11-19 复测，11-15 起有埋点） | 日志目录 2026-10-18 至 11-19 | 精确（同上） | 精确（同上） | 日志 tail |
| ZCode | `~/.zcode/cli/db/db.sqlite` 的 `model_usage` | 5,871 条请求；23 个会话；8 个项目；DB 1.45 GB | 2026-11-11 至 11-18 | 精确（含 reasoning / cache） | 精确（`time_to_first_token_ms`、`duration_ms`） | SQLite 轮询 |
| Qoder CN | `~/.qoder-cn/projects/**/*.jsonl` | 192 个索引文件；177 个会话；36,675 条请求；约 500 MB（11-19 重建后 39,528 条） | 2026-09-18 起；11-18 至 11-19 曾断流，已恢复（见 §3.4 订正） | 估算（真实字段恒 0） | 近似（消息时间差） | JSONL tail |
| Qoder Desktop | `~/.qoder/projects/**/*.jsonl` | 当前编辑器；1.1.86 起无 usage | 2026-11-19 起采 | 估算（真实 token 恒 0；旧格式会话含真实 credits） | 近似（消息时间差） | JSONL tail，同 qoder 管线 |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` 与 `archived_sessions` | 23 个文件；15 个会话；547 条请求 | 2026-09-04 至 10-19 | 精确 | 近似（事件时间差） | JSONL tail，可选 |
| CodeBuddy | `~/.codebuddy/projects/<编码目录>/<会话>.jsonl`（3.10 起）；旧版 `%LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE\<日期>\<workspace>__<hash>.log` | 2026-11-20 复测：9 个日志文件 / 1,346 条 step / 7 个会话；2026-12-09 实测：1 个会话 / 26 条 usage / 12.78 积分 | 2026-11-18 起；旧日志目录只剩外壳与可清空的历史 | 精确（含 cache / thinking / credit） | 精确（`model_calls[0].time_to_first_token_ms` + `duration_ms`） | JSONL tail；旧日志 tail 保留兼容 |
| MiniMax Code | `<数据根>/.minimax/v2/sessions/<日>/<会话>/messages.jsonl`（应用迁移过数据根，记录过的都读） | 39 个会话文件；2,953 条请求（11-20 复测） | 2026-09-02 至 11-20 | 精确（input/output/cache 分列） | 不可得（只有完成时间戳） | JSONL tail，可选 |
| 华为码道（CodeArts） | `~/.codearts/kernel/sessions/**/history.jsonl` | 1 个会话文件；6 条请求（11-24 实测） | 2026-11-24 起 | 精确（prompt/completion/cache/reasoning） | 不可得（只有完成时间戳） | JSONL tail，独立源 `codearts` |
| 美团妙手（Miaoshou） | `%APPDATA%\catpaw-moon\conversation-appserver-v3\conversation-*.db` | 1 个会话库；67 条请求（11-25 实测） | 2026-11-24 起 | 精确（input/output/cache 分列） | 精确请求时长（开始/完成事件） | 多库 SQLite 轮询，独立源 `miaoshou` |
| 豆包工作（DoubaoWork） | `%LOCALAPPDATA%\DoubaoWork\User Data\Default\.doubaowork\agent_mode\workspace\.sessions` 与 `sdk_storage\log` | 首轮快照：88 个会话、212 条代理轨迹、31,454 条消息（11-26 实测） | 轨迹回合 2026-09-05 至 11-26；前端指标日志仅 11-24 起 | 无请求级真实值；0.1.121 起独立转录粗估 | 前端有用户任务首 token 指标，非逐请求 | `doubaowork` 活动统计默认关；不写请求/积分/账单 |
| Trae | `%APPDATA%\Trae CN\ModularData\ai-agent\database.db` | 915 MB，非 SQLite 格式 | — | 不可得 | 不可得 | 不可采 |
| Qoder CLI | `~/.qoder-cli/ai-stats/` | 8 个项目、若干快照 | 2026-09 起 | 无（代码行归因） | 无 | 本阶段不采 |
| Claude Code | `~/.claude/` | 只有 skills / commands | 无 | 无 | 无 | **2026-12-11 已接入（0.1.192）**：适配器就绪，等有会话即采 |
| Pi（CLI） | `~/.pi/agent/sessions/**/*.jsonl` | 适配器就绪；本机暂无会话 | — | 精确（input/output/cache 分列） | 不可得（只有完成时间戳） | JSONL tail，独立源 `pi` |
| Pi Desktop | `~/.pi-desktop/pi.sqlite` 的 `turns` | 本机 2026-12-15 实测：4 个会话、10 轮、249 条请求 | 2026-12-14 起 | 精确（逐 operation，含 cache/reasoning） | 单请求轮精确、多请求轮近似（轮级开始/结束） | SQLite 水位轮询，独立源 `pi-desktop` |
| QWork CN / Qoder 国际版 | — | 未发现用量文件 | 无 | 无 | 无 | 留适配器位 |

### 3.2 WorkBuddy：字段最全，主源是日志

> **2026-11-19 订正**：本机同时装有两个 WorkBuddy 版本——国内版数据根 `~/.workbuddy/`，国际版 `~/.workbuddy-ai/`（日志 `appName="WorkBuddy AI"`、独立用户 id 与独立数据库）。早期分析只扫了国际版目录，才得出“只有 7 条指标”的结论；国内版日志有 1,340 条（11-17 起），是日常使用的主源。两者现为独立采集源：`workbuddy`（国内）、`workbuddy-intl`（国际），互不混合。

数据库与日志要分开看：

- `~/.workbuddy/workbuddy.db` 里有 `sessions` 231 行、`session_usage` 52 行。`session_usage` 字段是 `session_id / used / size / updated_at / credit_json`；样例 `used=49970, size=192000`。这是**会话当前上下文窗口占用**，不是累计 token；`credit_json` 是积分。数据库没有消息表，会话正文走云端。
- 请求级数据在两个安装各自的 `logs/<YYYY-MM-DD>/<workspace>__<hash>.log`：国内 `~/.workbuddy/logs/`，国际 `~/.workbuddy-ai/logs/`。每行前缀是 `[时间] [Info] [pid=...] [ModelProvider] [SseMonitor#...] qua.end: {...}`，后面是一个完整的请求指标 JSON。
- 关键字段：`conversation_id`、`conversation_request_id`、`message_id`、`model`、`agent_name`、`scene`、`request_type`、`finish_reason`、`total_cost_ms`、`sse_connect_cost_ms`、`ttft_ms`、`text_first_cost_ms`、`text_total_cost_ms`、`think_first_cost_ms`、`think_total_cost_ms`、`prompt_tokens`、`completion_tokens`、`total_tokens`、`text_total_tokens`、`think_total_tokens`，以及 0-50ms 到 60s 以上的分片间隔分布。
- 实测（国际版，2026-11-18 快照）：11-15 至 11-18 共 7 条指标行，分布在 4 个会话；记录到的日期里 `qua.end` 与 `ttft_ms` 一一对应。11-18 当天 5 条：prompt 98,283、completion 1,035、total 99,318，平均 TTFT 2,731ms、平均总时长 4,269ms，模型 `hy4flash-free`。
- 实测（国内版，2026-11-19 复测）：11-17 至 11-19 共 1,340 条，模型以 `deepseek-v4.1-flash`（990）、`minimax-m3.1-flash`（182）、`glm-5.3-flash`（137）为主——这才是日常使用的量级；国际版的 `hy4flash-free` 埋点很稀疏。
- 日志目录从 2026-10-18 开始，约保留一个月。**必须常驻采集**，否则日志滚动后历史就没了。
- `~/.workbuddy-ai/traces/` 有 202 个 trace 文件、35,273 个 `mcp_tools` span、7,011 个 `generation` span，但 span 只有开始/结束时间，没有 usage。它能用来核对请求发生次数，不能替代日志。

结论：WorkBuddy 能算每次请求与会话的 token、首字、输出速率、响应时长；国内版覆盖充分（每日数百条），国际版埋点稀疏（11-15 起共 7 条）。日志约保留一个月，采集器需常驻。

- **结算行从 2026-12-05 起缺席（2026-12-09 实测）**：`~/.workbuddy/logs/2026-12-09/` 8 个日志、20,155,629 字节里没有一条 `credit consumed`（2597 条带 `credit` 字样的行全是安全审查器的 `credit=0.03~0.11`）；同日 `usage_event` 有 1,494 条、119.2M token，但 `credit_event` 为 0，`usage_event.credits` 全为 NULL。11-30 至 12-02 还各有 84.68 / 408.19 / 172.54 积分入库，12-03 起归零，12-05 与 12-09 两条 usage 与结算同时缺席。积分页的差额因此是**采集侧看不见结算行**，不是厂商调价；适配器在“读到 usage 却零结算行”时把覆盖标成 `partial`（`reason='usage without settlement lines'`）并粘滞到后续安静 tick，采集器状态与 UI 会显示该说明而不是安静地显示 0。

### 3.3 ZCode：结构最完整的精确源

`~/.zcode/cli/db/db.sqlite` 的 `model_usage` 表字段：

- 标识：`logical_request_id`、`attempt_index`、`session_id`、`turn_id`、`trace_id`。
- 模型：`provider_id`、`model_id`、`variant`、`agent`、`mode`、`task_type`。
- 时间：`started_at`、`first_token_at`、`completed_at`、`duration_ms`、`time_to_first_token_ms`。
- 用量：`input_tokens`、`output_tokens`、`reasoning_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens`、`provider_total_tokens`、`computed_total_tokens`。
- 质量：`status`、`finish_reason`、`retry_count`、`cancelled_by_user`、`context_exceeded`、错误码。

实测：5,871 条请求、23 个会话、8 个项目，时间 2026-11-11 至 11-18；模型全部 `GLM-5.3-Flash`；输入 1,415,379,058（其中缓存读 1,403,306,688）、输出 4,001,453、reasoning 84,087；`computed_total_tokens` 1,419,380,511，正好等于输入加输出，说明 **cache_read 是 input 的子集**。

请求来源：`main_turn` 5,602、`subagent` 255、`compact` 8、`session_title` 6。`session` 表有 225 个会话，但只有 23 个出现在 `model_usage`；更早的会话没有用量记录。`turn_usage` 是 91 条轮级聚合，只适合校验，不能与 `model_usage` 相加。

数据库是 WAL 模式，ZCode 运行时会占着 `-wal`。采集必须只读、短连接、低频率。

### 3.4 Qoder CN：量最大，但只有积分是真的

> **2026-11-24 订正（新版积分来源）**：Qoder CN 0.5.12 起会话 JSONL 不再携带 `message.usage`，但桌面应用把每轮实扣 Credits 写入 `%APPDATA%/com.qodercn.app.stable/main.sqlite` 的 `chat_session_messages.turn_credits`。Lens 新增 `qoder-credits` 只读适配器，按 `session + turn` 幂等入库到独立 `credit_event` 表；轮次积分不增加请求数、不伪造 token，报表合并时仍与 API 价目估算金额分列。

> **2026-11-19 订正（格式断流与新源）**：Qoder 1.1.86 起会话 JSONL 的 assistant 条目不再携带 `message.usage`（CN 与 Desktop 皆然），转录中的真实 token/积分断供；链尾仍带非空 `stop_reason`，解析器据此发射纯估算记录，CN 源恢复采集（估算口径、无新增校准样本）。Qoder Desktop（当前编辑器，数据根 `~/.qoder/projects`）新增为独立源 `qoder-desktop`，与 CN 同管线同口径；其目录内早期旧格式会话的历史 credits 照常保留。偶发的真实 token 仅见于压缩边界 `compactUsage`，暂未采集。自 0.1.24 起，重建只清除在盘文件对应的事件；上游已删除会话文件的历史在库中保留。

- 会话文件在 `~/.qoder-cn/projects` 下，一个项目一个目录，一个会话一个 jsonl，追加写。
- 一次模型请求会拆成 thinking、text、tool_use 多个 assistant 片段，只有链尾带 `message.usage`；需要按 `parentUuid` 合并。
- 旧版本（≤1.1.79）`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens` 恒为 0；`credits`、`original_credits`、`context_usage_ratio` 是真实值。1.1.86 起整个 `message.usage` 不再落盘；0.5.12+ 的真实积分改由本地应用数据库按轮提供（见上方订正）。
- token 靠上下文估算：ASCII 约 4 字符/token、CJK 约 1.6 字符/token；估算不含系统提示与工具定义，天然偏低。
- 现有索引里有 69 条历史请求带真实 token，`token-panel` 用它们按模型学习校准因子；目前只有 `group/auto-deepseek-v4-1-flash` 有因子：输入 1.662、输出 1.233。
- 实测：36,675 条请求、177 个会话、9 个项目；估算输入 29,063,805,429（约 290.6 亿）、估算输出 21,760,503（约 2,176 万）、credits 25,201.6。
- 项目分布：`D--workspace-novel-selector` 24,829 条请求、约 256.5 亿估算输入；`D--workspace-Jarvis` 9,740 条；`D--workspace-skills-workbench-novel-scribax` 1,722 条。
- 输入是每次请求的上下文快照，同一段历史会在后续请求里反复计入；它适合衡量上下文规模，不能当成 API 新增输入计费量。

### 3.5 Codex：精确 token、近似时序

> 2026-12-11 更新：源早已恢复活跃（本机 25 个 rollout 文件、17 个会话、605 条请求，最新写入当天）。适配器已落地于 0.1.191，读双目录的逐调用 `token_usage_record`；`task_started` 锚点推首字与时长。下方 10-19 的冻结数字保留作写卡基线。

- `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` 3 个，`archived_sessions/` 20 个，共 23 个文件、15 个会话、547 条请求。
- `token_usage_record` 带 `input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens`、`total_tokens`，并有 `response_id`、`session_id`、`turn_id`。
- `event_msg.token_count` 是累计值，不能逐条求和；应以 `token_usage_record` 为准。
- 实测：输入 153,328,991（缓存 138,307,065）、输出 767,732；时间 2026-09-04 至 10-19；模型 `gpt-6.1-sol`、`gpt-5.6-luna-es`、`gpt-5.6-luna`。
- 没有费用或积分字段，订阅制，单次调用没有公开账单金额。
- `sessions` 与 `archived_sessions` 可能重复，需按 `session_id` 去重。
- 10-19 的“停更”判断已被推翻：2026-12-11 起恢复默认开启。

### 3.6 CodeBuddy：IDE 扩展日志带真实 token 与积分

- 落盘位置在扩展侧而非产品数据根：`%LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE\<YYYY-MM-DD>\<workspace>__<hash>.log`。目录结构与文件命名和 WorkBuddy 日志同构（一天一目录、一工作区一文件），可以直接复用同一套 offset tail + 轮转重扫。
- 每次模型调用（step）一行 `notifyStepEnd`，带服务端真实用量：`{"inputTokens":140053,"outputTokens":469,"totalTokens":140522,"cacheTokens":7040,"cachedWriteTokens":0,"cachedMissTokens":133013,"lastTokens":140522,"credit":4.36,"thinkingTokens":266}`。实测 `cacheTokens + cachedMissTokens == inputTokens`，即 **cache 是 input 的子集**；`thinkingTokens` 是 output 的子集；`credit` 是真实积分，不是估算。
- 上下文行补齐关联维度：`onAgentStart` 给 `requestId → conversationId / agent / mode`，`[ModelSelection]` 给 `conversationId → modelId`，`notifyStepStart` 给 step 起止（时长＝差值，与扩展自己打印的 `duration=14582ms` 逐毫秒一致），`streamText onStepFinish` 给 `finishReason`。
- 子代理（`code-explorer`、`summary`）只打 `notifyAgentStart`，没有 `conversationId`：按“当前仍打开的父请求”推断会话并计数（实测 37 条可推断、21 条无父请求），无归属时模型用同一步前的 `ModelProvider initialized` 行兜底，绝不把会话猜成别的。
- 实测（2026-11-20 复测）：9 个文件、1,346 条 step、206,448,045 总 token（输入 205,566,019 / 输出 882,026）、缓存读 203,132,160、推理 434,080、积分 430.15；模型全为 `deepseek-v4.1-flash`；项目分布 novel-selector 856 / lens 466 / 未归属 24。
- **保留期只有 2-3 天**（`Logs/CodeBuddyIDE` 下更早的日期目录为空），比 WorkBuddy 的一个月更紧迫，必须常驻采集。
- **2026-12-09 起布局再次变化（已实测）**：`Logs/CodeBuddyIDE` 只剩宿主/页面日志（`[AgentsWindowRpcService] ok method=getContextUsage`、`[HTTP STATUS] start POST /billing/meter/get-user-resource`），`notifyStepStart` / `notifyStepEnd` / `[ModelSelection]` / `onStepFinish` 全部为 0 条；模型流水改写到产品数据根的 `~/.codebuddy/projects/<编码目录>/<会话>.jsonl`，一条记录一行 JSON。`providerData.usage` 给 `inputTokens / outputTokens / totalTokens / inputTokensDetails[0].cached_tokens / outputTokensDetails[0].reasoning_tokens`，`providerData.rawUsage` 给 `prompt_cache_hit_tokens`、`prompt_cache_write_tokens`、`completion_thinking_tokens`、真实 `credit`，以及 `model_calls[0]` 的 `time_to_first_token_ms` / `duration_ms` / `finish_reason`；`cwd` 给项目归属，文件名的 UUID 给会话 id。该布局的 token 是 3 位数以上的真实量级（例如 `prompt_tokens=24333`），旧日志里同字段是字符串且量级一致，两种布局靠记录形状区分，不靠时间。
- 旧布局仍可能被其它安装版本写出，适配器两套都读：内容一样的文件只跟随一套布局的游标，换布局当天被清掉的旧日志无法回补，覆盖率因此会带 `legacyReplacedSince` / `legacyReplacedBroken` 说明。
- 没有首字标记：`ttft_ms`、`generation_ms` 留空，`timing_quality` 记 approx，只报 step 时长，不拿总时长冒充生成时长。
- 同一行还带 `userInput=` 的提示词片段；适配器只取 id / 模型 / 用量 / 时序，正文不出模块（verify:m27 有泄漏断言）。
- CLI 侧另有 `~/.codebuddy/traces/*/trace_*.jsonl`（`totalTokens`）与 `~/.codebuddy/projects/**/*.jsonl`（Claude Code 风格消息），本机 CLI 未登录、没有可用用量，暂不采。

### 3.7 MiniMax Code（MCode）：JSONL 里每条 assistant 记录自带 usage

- 落盘位置：`<数据父目录>/.minimax/v2/sessions/<年>/<月>/<日>/<HH-mm-ss-mmm>-session_<base64url(sessionId)>/messages.jsonl`，默认数据父目录是 `~`；一次模型调用一条记录；`message.role=assistant` 时带 `usage`，同层还有 `api`（anthropic-messages）/ `provider`（minimax）/ `model` / `stopReason` / `timestamp`（epoch ms）/ `responseId`，顶层有 `message_id` 与 `turn_id`。
- 数据根会搬：应用把当前与历史数据父目录记在自己的 `%APPDATA%/MiniMax/minimax-agent-cn-config.json`（`config.localRuntimeDataParentDir` 与 `config.localRuntimePreviousDataParentDirs`），只读默认根会静默丢掉应用今天正在写的那一侧。缺省配置下所有记录过的父目录都扫；非主根的 relPath 加数据父目录前缀，历史游标键不变。本机实测（2026-12-10）：默认根与 `D:\data\minimax` 两根共 100 个会话文件、3,824 条唯一请求。
- 重叠不双计：搬目录是复制而非搬迁，同一条记录在两根各存一份（本机 3,824 条里 3,253 条重复）。`event_id` 取源 `message_id`，与路径无关，入库天然塌成一行；实测重复半段计入 `duplicates` 而非新增行。
- 显式配置 `sessionsDir` 即只读该目录（不跟数据根）：把 lens 指到副本上跑验证时，不能顺带把真机会话读进库；要多个根就显式列 `extraSessionsDirs`，缺省值 `null` 才表示“跟随应用记录的数据父目录”。
- 口径：`input` **不含缓存**，实测 2,953/2,953 条满足 `totalTokens = input + output + cacheRead + cacheWrite`；入库按项目口径折算 `input_tokens = input + cacheRead + cacheWrite`，缓存读/写各留一列，`total = input_tokens + output` 与源 `totalTokens` 完全一致（17 条 cacheWrite>0 的记录也吻合）。`cost` 字段全为 0，是未计价占位而非免费，`credits` 留空、不折算金额。
- 时序：只有完成时间戳，没有首字与时长，`timing_quality` 记 unknown，不用相邻记录去猜。
- 维度：记录与 `manifest.json` 都没有工作区字段（工作区只出现在提示词正文里），`project_key` 留空归“未归属”，不解析正文去凑项目名。`session_id` 优先从目录名 base64url 解出，解不出再读 `manifest.json.sessionId`，避免每个 tick 都读清单。
- 实测（2026-11-20 复测）：39 个会话文件、2,953 条请求、17 天；总 token 546,935,794（输入 544,929,849，其中缓存读 535,238,246 / 缓存写 72,404；输出 2,005,945）；当日 88 条请求 / 2 个会话；模型以 `MiniMax-M3.1-Flash` 为主（2,550 条），另有 M3、M3.1-Flash-Preview、M2.7。
- 停止原因：`stop` → end_turn、`toolUse` → tool_use（新增共享别名）、`aborted` 记录标为 aborted。
- 隐私：同一文件里有完整提示词、思考与工具输出；适配器只读 id / 模型 / 用量 / 时间戳，正文不出模块。

### 3.8 华为码道（CodeArts）：Assistant 记录自带真实 usage

- 落盘位置：`~/.codearts/kernel/sessions/<工作区>/<会话id>/history.jsonl`，同目录 `meta.json` 保存 `session_id`、`working_directory`、`current_model` 与会话级 token 汇总；`index.v2.json` 只是会话索引，不重复采集。
- 一次模型调用对应一条 `role=Assistant` 的完整 JSONL 记录，`token_usage` 含 `prompt_tokens`、`completion_tokens`、`total_tokens`、`reasoning_tokens`、`cached_tokens`；`model_ref` 给出实际 `provider_id` 与 `model_id`。
- 口径：实测 6/6 条满足 `total_tokens = prompt_tokens + completion_tokens`；会话汇总 input 73,524 / output 1,192 / reasoning 310 与逐条求和一致。`cached_tokens` 是 prompt 子集，`reasoning_tokens` 是 completion 子集，都不重复计入 total。
- 时序：记录只有完成时间戳，没有首字与请求时长；`ttft_ms`、`duration_ms`、`generation_ms` 留空，`timing_quality=unknown`，不用相邻消息差估算。
- 维度：`session_id` 与 `working_directory` 取自 `meta.json`；项目键按现有路径规则归一化。日志只在核字段时读取，采集器不依赖 `%APPDATA%/codearts/app-logs`。
- 隐私：`history.jsonl` 含完整提示词、思考与工具输出；适配器只取 id、模型、用量、时间戳、结束原因与代理名，正文不进入游标或中心库。

### 3.9 美团妙手（Miaoshou）：模型完成事件带真实 usage

- 落盘位置：`%APPDATA%\catpaw-moon\conversation-appserver-v3\conversation-*.db`，每个会话库含 `chat_messages` 与 `chat_conversations`；工作区路径来自 `client_v3_dir_workspaces.body.value.cwd`，不读取标题或消息正文。
- 一次模型调用对应 `chat_messages.payload.blocks[].value.v2ModelEvents.events` 中的 `conversation.model_request.started` 与 `conversation.model_request.completed` 事件对；完成事件的 `payload.model_usage` 含 `input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`，`payload.model` 是实际模型名。
- 口径：实测 67/67 条满足 `current_context_tokens = input_tokens + output_tokens + cache_read_input_tokens + cache_creation_input_tokens`；源 `input_tokens` 不含缓存，入库折叠为 `input + cacheRead + cacheWrite`，`total = input + output` 后与源当前上下文一致。
- 时序：开始/完成事件带毫秒时间戳且同一消息内成对，`duration_ms` 取两者差值，`timing_quality=exact`；没有首字标记，TTFT 与生成速率留空。
- 增量：按库维护 `updated_at_ms` 水位并保留 1 秒重叠，重叠事件由 `(source,event_id)` 去重；新库独立回扫全部历史。文件身份、SQLite header、行数与最大更新时间联合识别同路径重建，重建时按 `raw_ref` 前缀清理对应库旧事件。
- 隐私：payload 同时含提示词、思考与工具输出；适配器只取事件 id、模型、usage、时间、会话/父会话与工作区，正文不进入游标或中心库。

### 3.10 Trae：当前版本本地采不到

- 会话库在 `%APPDATA%\Trae CN\ModularData\ai-agent\database.db`，915 MB，文件头不是 SQLite，只读打开报 `file is not a database`；是加密或私有格式。
- `%APPDATA%\Trae CN\User\globalStorage\state.vscdb` 与各 `workspaceStorage\*/state.vscdb` 只有模型选择、UI 状态、会话元数据，没有消息体和 usage；`ChatStore` 也只是界面状态。
- 日志里没有 token 字段。唯一线索是主日志里调用了 `https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage`，但只记录 URL 和 200，没有响应体；这个接口大概率是账号级额度或积分，不是逐请求明细，调用还需要登录态。
- 结论：第一阶段不采。后续若要接，先做官方接口调研；不建议逆向加密库。

### 3.11 其他方向

- **Qoder CLI**：`~/.qoder-cli/ai-stats` 是 AI 新增/删除代码行的提交归因，不是 token；可作为后续“AI 贡献度”数据域。
- **Claude Code**：本机写卡时只有技能和命令，没有 `projects` 会话。0.1.192 已按公开 transcript 格式接入适配器（`~/.claude/projects/**/*.jsonl`，按 `message.id` 去重、`isSidechain` 归子代理、时序 unknown）；本机暂无会话，真机对账等产生数据后补。
- **QWork CN / Qoder 国际版**：未发现落盘用量；`token-usage` 插件读取的 `%APPDATA%\Qoder\SharedClientCache\cache\db\local.db` 在本机不存在。

### 3.12 豆包工作（DoubaoWork）：有转录与账号额度入口，无请求级 usage

> 2026-11-26 只读实测，客户端版本 2.38.7。截图里的 `system.trajectory.json1` 已变为当前的 `system/trajectory.jsonl`；实际工作盘在 `%LOCALAPPDATA%\DoubaoWork\User Data\Default\.doubaowork\agent_mode\workspace`，不是用户目录下的另一个 `.doubaowork`。

| 数据位置 | 实测结果 | 能采什么 |
|---|---|---|
| `.sessions\<会话ID>\agents\<代理ID>\system\trajectory.jsonl` | 首轮快照：212 个文件、72,871,848 字节；31,454 条记录，其中 user 983 / assistant 14,188 / tool 16,283 | 会话、主代理/子代理、可见消息与工具调用；没有 usage、模型、时间戳或积分字段 |
| 同目录 `system\assignment.md` | 首轮快照：212 份；1,109 个带时间戳的回合，覆盖 2026-09-05 至 11-26；角色为 main 78 / organizer 23 / subagent 98，另有 13 份未写角色 | 代理角色与用户回合时间；1,109 与首轮轨迹 user 983 不等，不能直接逐条对齐 |
| `User Data\sdk_storage\log\saman_frontend_*.log` | 首轮快照：11-24 至 11-26 的 9 个文件；3,409,748 行中只有 52 条 `e2e_message_trace` 带首 token 指标 | 52 个唯一 `log_id` / `query_message_id`；模型 DeepSeek V4.1 Flash 48 / GLM 5.4 3 / Kimi K3.1 Pro 1；首 token 626–2,774ms，均值 924ms |
| `User Data\sdk_storage\log\saman_*.log` | 旧 `CreditModule` 的 13 次配置解析全部 `enable: 0`；没有请求级 token/积分实扣 | 只能证明本地旧积分模块未启用，不能推断账号没有套餐额度 |
| `User Data\Default\IndexedDB\chrome_doubaowork-chat_0.indexeddb.leveldb` | 只读扫描 `.log` / `.ldb` 未发现可解析的请求级 usage 字段 | 不作为第一版来源；不解析 Chromium 私有存储 |
| `User Data\sdk_storage\common.db` | 只有 `settings` / `settings_fields` 等设置表，无会话或账目表 | 不采 |
| Chromium Cache / Network | 扫描 5,748 个可读文件、434,613,912 字节，2 个锁定文件跳过；`credit_usage`、`used_quota` 等命中均为多语言文案模板 | 不能把模板占位符当账号余额或消耗量 |

前端 52 条指标的 `duration_ms` 为 2,553–3,011,986ms，是用户任务从发送到结束的端到端耗时，不是模型请求时长；记录也没有 conversation/session 字段，因此不能直接冒充 `usage_event` 的请求级事件。

**token 只能做“可见转录全量回放粗估”。** 复用现有 `ASCII/4 + CJK/1.6` 估算器，把首轮快照的每条 assistant 记录视为一次待验证的模型响应，累计其前方可见上下文与自身输出：输入回放粗估 3,937,390,316，输出粗估 4,814,407，合计约 39.42 亿；M30 新快照未重算该估值。这个数只说明数量级：它不含系统提示、工具定义和隐藏上下文，也未模拟上游截断/压缩，且 provider 分词器不同；上、下偏差方向同时存在，**不是 token 下界，更不能当账单或计费 token**。

**积分不能从请求数据可靠反推。** 客户端确实调用过官方 `alice/commerce/sale/subscription/quota/summary/`，本地性能日志保留 8 条去重前记录且响应状态均为 200，但响应体未落盘，缓存里也没有账号额度数值。后续若接官方额度接口，只能做账号级 used/total 快照与增量；它可能包含豆包工作之外的消费，不能归因到请求、模型、项目或子代理，也不能按积分反推 token。

**M30 映射验证结果（2026-11-26）：未通过，收口为“不可可靠请求化”。** 验证按每个文件的初始大小读取 212 个轨迹文件与 33 个日志文件，读取前后未检测到 size/mtime 变化；这不是完整哈希冻结。较前次快照新增到 14,191 条 assistant；其中 13,544 条带工具调用，4,811 个 `tool_call_id` 在日志中出现，4,561 条 assistant 有工具执行锚点，9,630 条没有。按工具锚点与会话级模型事件选取 3 个会话、每会话前 10 条，共 30 条**定向反例样本**；30/30 的缺失比例只描述样本，不代表全量。逐条审计证据见 [doubaowork-m30-mapping.json](audit-2026-11-26/doubaowork-m30-mapping.json)。

| 映射闸 | 结果 | 证据 |
|---|---|---|
| assistant → 真实模型请求 ID | 失败 | 30/30 样本无模型请求 ID；4,816 个工具日志 `request_id` 与模型/前端 `trace_id`、`log_id` 的交集均为 0 |
| assistant → 源请求/消息时间 | 失败 | 30/30 样本无 assistant 源时间；只有工具执行时间与任务级 `query_send_timestamp`，不能替代请求时间 |
| 会话与代理 | 通过 | `.sessions/<会话ID>/agents/<代理ID>` 路径稳定，样本 30/30 可定位 |
| 项目 | 允许 unknown | 模型遥测有任务级 `project_id`，但没有项目路径且不能桥接到 assistant；按闸门留空，不解析正文猜测 |
| assistant → 模型 | 失败 | 30 条样本只能得到会话级候选 DeepSeek V4.1 Flash；模型事件、工具实例与前端任务会话 ID 之间无可证明的一一映射 |
| 总体 | **失败** | 请求身份与源时间两项硬闸未过；不新增适配器，不写 `usage_event` |

工具日志中的 `request_id` 是工具操作标识，不是模型请求标识；`instance_id` 与模型遥测 `chat_session_id`、前端 `task_session_id` 的交集也均为 0。前端虽然保留了会话级模型、`project_id`、发送时间和消息 ID，但轨迹 assistant 不带这些 ID，无法严格桥接。按 M30 规则，本次只交调研结论，不降级为回合级/日级请求数据；若未来客户端新增可桥接的请求 ID 与源时间，或用户另行授权“活动统计”数据域，再重开评估。

**活动统计实现（2026-11-26，0.1.121）：** 用户随后明确要求“先做转录粗估”，因此新增独立的 `activity_session` 表与默认关闭的 `doubaowork` 适配器；它只按会话/代理累计可见转录，不写 `usage_event` / `credit_event`，不参与请求、成本、账单、积分或跨源 token 加总。每条 assistant 的输出按 `extractText(content) + JSON.stringify(tool_calls)` 估算，输入回放取其前方可见 user/assistant/tool 上下文；同一会话统一取 main 代理 `assignment.md` 的 `Created` 作为创建日，无 main 时留 unknown，不伪造每日请求。界面不新增单独菜单，粗估并入现有总览、来源、会话、时间与角色报表；活动行 `requests=0`、标“活动粗估·非账单”，总览按刷新快照差量显示新增消息与粗估 token。

`npm run verify:doubaowork` 对 212 个真实轨迹文件建立临时冻结副本并独立复算，当前快照为 212 行活动记录、31,313 条有效消息、14,130 条 assistant；输入回放 3,933,399,028，可见输出 4,777,951，回放合计 3,938,176,979。初始入库、重复采集、半行、轮转、重建、隐私、报表、导出水印、成本排除与源文件只读检查全部通过。该数值仍只说明转录规模，不是 token 下界或账单；源数据继续增长后，以重新验收的快照为准。

### 3.13 Pi（CLI）与 Pi Desktop：会话 JSONL + 桌面 SQLite

- **Pi（CLI）**：会话文件位于 `~/.pi/agent/sessions/--<编码后的 cwd>--/<时间戳>_<会话 id>.jsonl`，首行是 `type=session` 头（`version` / `id` / `cwd`），后续条目用 `id` / `parentId` 组成树。用量来自四类条目：assistant 消息的 `message.usage`（一次响应一条，`message.responseId` 作事件键）、扩展写入的 `type=usage` 记录、带 `usage` 的 `compaction` / `branch_summary` 条目，以及带嵌套 `usage` 的 `toolResult`（归 `agent_role=tool`，不冒充主模型归属）。
- **Pi 口径**：`input` 不含缓存，按公开格式 `totalTokens = input + output + cacheRead + cacheWrite`；入库折算 `input_tokens = input + cacheRead + cacheWrite`，缓存读写各留一列；`reasoning` 是输出子集，只展示不重复计入 total；`cost` 是客户端估算，不计入积分/金额，`credits` 留空。
- **Pi 时序与归属**：条目时间戳写于响应完成，没有首字与请求时长，`timing_quality=unknown`；工作区取会话头 `cwd` 归一化项目键，会话 id 取头部（缺头时回退文件名），正文一律不读。
- **Pi Desktop**：数据在 `~/.pi-desktop/pi.sqlite` 的 `turns` 表；`usage_json.operations[]` 每个元素即一次模型请求（`operationId` 作事件键），字段含 `inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / reasoningTokens / totalTokens` 与 `providerId / modelId`。没有 `operations` 的终态轮（旧版、损坏 JSON、仅汇总列的错误轮）回退为一条轮级事件；`ended_at IS NULL` 的运行中轮次留到结束后再采；零 token 的中止轮跳过。
- **Pi Desktop 口径**：本机实测 249 条 operation 全部满足 `totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`，入库同样把缓存折算进 `input_tokens`；`costStatus` 为 `unknown`，`credits` 留空。带 `error_code` 的轮次 `status=error` 且错误码进 `stop_reason`。
- **Pi Desktop 时序与归属**：`started_at` / `ended_at` 是轮级毫秒时间戳——只有一条 operation 的轮给实测时长（`timing_quality=exact`），多条 operation 的轮无逐请求时间，统一用轮结束时间作近似时间（`timing_quality=approx`）且不把轮时长摊给单条请求。工作区经 `sessions.project_id -> projects.path` 关联；关联表缺失只降级项目归属并在发现阶段报错，用量行照常入库。
- **增量与只读**：Pi 走文件尾部增量（按行 atomic，轮转按文件前缀清理）；Pi Desktop 按 `turns.ended_at` 水位增量，并用 SQLite 文件身份 / change counter / schema cookie / 水位回退识别重建，重建时清理该源 `turns:` 前缀旧行。两者都只读源文件，不写源库。
- **真机对账（2026-12-15）**：Pi Desktop 隔离库实采 249 条事件、坏行 0，输入 23,508,753（含缓存 22,112,320）/ 输出 90,338 / 推理 36,826，与独立直读 `pi.sqlite` 一致；同游标二次采集新增 0。本机尚无 Pi CLI 会话，按公开格式与合成夹具验收。

## 四、指标可行性

### 4.1 指标定义

| 指标 | 定义 | 口径说明 |
|---|---|---|
| 请求 token | 单次模型调用的输入、输出、缓存、推理、总量 | 源有记录用记录；Qoder 用估算 |
| 会话 token | 按 `conversation_id` / `session_id` 聚合的请求 token | WorkBuddy 的 `session_usage.used` 是上下文快照，不用来算累计 |
| 首字 TTFT | 请求开始到首个输出 token 或首包 | 源有记录用记录；否则用事件时间差，标近似 |
| 响应时长 | 请求开始到结束 | 源有记录用记录；否则用事件时间差，标近似 |
| 生成时长 | 响应时长减首字时间 | 用于算速率 |
| 输出速率 | 输出 token ÷ 生成时长，单位 tokens/s | WorkBuddy 另可用分片间隔算分段速率 |
| 正文/思考拆分 | 正文 token 与思考 token 分别统计 | WorkBuddy 有；ZCode 有 reasoning；Qoder 无；Codex 有 reasoning |

### 4.2 逐源可行性

| 指标 | WorkBuddy | ZCode | Qoder CN | Codex | CodeBuddy | MiniMax Code | Trae |
|---|---|---|---|---|---|---|---|
| 每请求 token | 精确 | 精确 | 估算 | 精确 | 精确（step 级） | 精确 | 不可得 |
| 每会话 token | 精确（日志聚合） | 精确 | 估算 | 精确 | 精确（conversationId） | 精确（manifest sessionId） | 不可得 |
| 首字 TTFT | 精确（`ttft_ms`） | 精确（`time_to_first_token_ms`） | 近似 | 近似 | 不可得 | 不可得 | 不可得 |
| 输出速率 | 精确（含分片间隔） | 可算（平均） | 近似 | 近似 | 不可得（只有总时长） | 不可得 | 不可得 |
| 响应时长 | 精确（`total_cost_ms`） | 精确（`duration_ms`） | 近似 | 近似 | 精确（step 起止差） | 不可得（只有完成时刻） | 不可得 |
| 子代理拆分 | `agent_name` / `scene` | `query_source=subagent` | 暂无 | 有 agent 标记 | 有（`code-explorer` / `summary`） | 暂无 | 不可得 |

补充说明：

- WorkBuddy 的 `ttft_ms` 是首包时间；`text_first_cost_ms`、`think_first_cost_ms` 分别是正文与思考的首块时间，口径与原字段一致保留，不在第一阶段强行合成一个新公式。
- Qoder 的首字只能用“提问消息 → 首个 assistant 片段”的时间差近似，包含排队与思考，不等于 SSE 首包。
- Codex 的首字只能用 `task_started` → 首个输出事件的时间差近似；它是批式协议，不保证有流式首字。
- CodeBuddy 有 step 起止时间但没有首字标记：时长按起止差精确记，`generation_ms` 与速率留空，不把总时长当生成时长。
- MiniMax Code 只有完成时间戳，连总时长都没有：`duration_ms` 留空、`timing_quality` 记 unknown，比“用相邻记录相减”估算更诚实。
- Trae 的 token、首字、速率、时长全部不可得；不要用日志里的零散 URL 猜测额度。

## 五、现有资产与差距

| 资产 | 位置 | 能复用什么 | 差距 |
|---|---|---|---|
| token-panel | `~/.qoder-cn/skills/token-panel` | Qoder 增量解析、链式合并、估算与校准、HTML 面板、索引锁 | 只覆盖 Qoder；单个大 JSON 每次全量重写；无时序指标 |
| Qoder 索引 | `~/.qoder-cn/token-meter/index.json` | 36,675 条请求的现成样本，可用于对账 | 20 MB 单文件；只适合单源 |
| token-usage 插件 0.4.0 | `~/.qoder-cn/plugins/cache/qoder-marketplace/token-usage/0.4.0` | 30 款模型参考价、峰谷计价、价格自动更新 | 数据源是 Qoder 国际版本地库，本机没有 |
| WorkBuddy 日志 | `~/.workbuddy-ai/logs` | 请求级 token、首字、时长、分片间隔 | 日志约保留一个月；内部格式；覆盖需验证 |
| WorkBuddy trace | `~/.workbuddy-ai/traces` | 请求发生次数与 agent 工具链核对 | 只有 span 时间，没有 usage |
| token-panel HTML | `~/.qoder-cn/token-meter/token-panel.html` | 单文件、无外部依赖、筛选联动 | 单源快照；多源后需重做数据层 |

结论：Qoder 解析不重写；WorkBuddy 日志解析是新写；存储换 SQLite；悬浮框新建。

## 六、统一数据模型

### 6.1 核心表：`usage_event`

一行代表“一个来源的一次模型请求”。

| 字段 | 说明 |
|---|---|
| `id` | 自增主键 |
| `source` | `workbuddy` / `zcode` / `qoder-cn` / `codex` |
| `event_id` | 源内请求唯一 id：WorkBuddy 用 `message_id`（缺失时回退 `conversation_request_id:lineNo`）；ZCode 用 `logical_request_id` + `attempt_index`；Qoder 用链尾 `uuid`；Codex 用 `response_id` |
| `session_id` | 源内会话 id |
| `project_key` / `project_path` | 归一化项目键与原始目录 |
| `agent_role` | 主代理 / 子代理 / 压缩 / 标题生成 |
| `model_raw` / `model_display` / `provider` | 源内模型键、可读名、提供方 |
| `ts_utc` / `ts_local_day` | 请求时间与本地自然日 |
| `input_tokens` / `cache_read_tokens` / `cache_write_tokens` | 输入含缓存；缓存是输入子集 |
| `output_tokens` / `reasoning_tokens` | 输出含推理；推理是输出子集 |
| `text_output_tokens` / `think_output_tokens` | 正文与思考拆分，能取到才存 |
| `total_tokens` | 源口径总量；统一按 `input + output` 复算 |
| `token_quality` | `recorded` / `estimated` / `mixed` |
| `ttft_ms` | 首包或首 token 时间 |
| `text_ttft_ms` / `think_ttft_ms` | 正文与思考的首块时间，能取到才存 |
| `sse_connect_ms` | 连接耗时，能取到才存 |
| `duration_ms` | 响应总时长 |
| `generation_ms` | 生成时长，等于总时长减首字时间 |
| `output_tps` | 输出速率，tokens/s |
| `timing_quality` | `exact` / `approx` / `unknown`，与 token 质量分开 |
| `chunk_stats_json` | 分片间隔分布，WorkBuddy 专用，可选 |
| `credits` / `credit_unit` | Qoder 积分 |
| `status` / `stop_reason` | 完成、取消、错误、结束原因 |
| `raw_ref` | 源文件路径 + 行号，或表名 + 主键 |
| `ingested_at` | 入库时间 |

约束与索引：

- 唯一键 `(source, event_id)`。
- 常用索引：`ts_local_day`、`(source, ts_utc)`、`(project_key, ts_utc)`、`(model_display, ts_utc)`、`session_id`。
- 不存消息正文；悬浮框只读聚合值。

### 6.2 辅助表

| 表 | 作用 |
|---|---|
| `session` | 来源、会话 id、项目、标题、开始/更新时间、代理类型 |
| `project` | 项目键、原始路径、显示名、别名 |
| `source_state` | 每个源的游标：文件 offset、DB 时间水位、最近成功/错误 |
| `ingest_run` | 每次采集审计：扫描文件、读取字节、新增/重复/坏行、错误 |
| `model_price` | 价格快照：模型、币种、输入/输出/缓存价、峰谷、版本、来源 |
| `calibration` | Qoder 校准因子：模型、方向、因子、样本量、版本、时间 |

### 6.3 去重规则

| 源 | 事件 id | 额外处理 |
|---|---|---|
| WorkBuddy | `conversation_request_id`，缺失时用 `message_id` | 按日志文件 offset 增量；文件轮转后重扫 |
| ZCode | `logical_request_id` + `attempt_index` | 以 DB 为准，不采 rollout；按 `completed_at` 水位 |
| Qoder CN | 链尾 assistant `uuid` | 记录文件 `size + mtime + offset`；文件变小视为重写 |
| Codex | `response_id` | `sessions` 与 `archived_sessions` 按 `session_id` 合并 |

跨源不做合并：同一次调用不会同时出现在两个源里。ZCode 的 DB 与 rollout 是同一批请求的两种落盘，只选 DB。

## 七、多维统计与实时口径

### 7.1 维度

| 维度 | 取值示例 | 用途 |
|---|---|---|
| 时间 | 今天、本周、本月、自定义区间、本地自然日 | 趋势、预算 |
| 来源 | workbuddy / zcode / qoder-cn / codex | 工具选择 |
| 模型 | 混元、GLM-5.3-Flash、DeepSeek-V4-Flash、GPT-6.1-Sol | 性价比 |
| 项目 | novel-selector、Jarvis、lens | 成本归属 |
| 会话 | session id + 标题 | 最费的对话 |
| 代理角色 | 主代理 / 子代理 / 压缩 / 标题 | 子代理成本 |
| 状态 | completed / cancelled / error | 浪费性消耗 |
| 口径 | recorded / estimated / mixed | 防止估算冒充真实 |
| 时序质量 | exact / approx / unknown | 防止近似时延冒充精确 |

### 7.2 指标

- 请求数、会话数、活跃天数。
- 输入、缓存读、缓存写、输出、推理、正文、思考、总量。
- 缓存命中率：`cache_read / input`。
- 首字：平均、P50、P90、最大值，按来源和模型分组。
- 输出速率：平均、P50、P90；WorkBuddy 可加分片速率曲线。
- 响应时长：平均、P50、P90、最大值。
- 每请求平均 token、每天平均 token、会话平均请求数。
- Qoder 积分、原始积分、可计费比例。
- 费用参考值：仅对有单价的模型计算；订阅制标“套餐内”。
- 错误率、取消率、重试次数。

### 7.3 实时口径

- **实时是请求结束后的秒级更新，不是逐 token 流式。** WorkBuddy 的指标行在 `qua.end` 时写；ZCode 的 `model_usage` 在请求结束落库；Qoder 的 usage 在链尾。
- 请求进行中只能显示“请求中 + 已耗时”；结束后填入首字、速率、时长、token。
- 实时层只保留最近活跃会话与最近 N 条事件；全量写入 SQLite，由事后层查询。
- 活跃会话 = 最近 5 分钟有事件的会话；悬浮框默认显示最近一个。

### 7.4 口径规则

1. 总量统一按 `input + output`；`cache_read` 是输入子集，`reasoning` 是输出子集，都不再加第二遍。
2. Qoder 的输入是上下文快照估算，报表必须叫“估算输入（含上下文）”，不能与 API 账单输入混为一谈。
3. 跨源总量分列，不合并：真实记录、近似、估算、混合分别展示。
4. 积分单独成列，不反推 token，不折成金额。
5. 费用只作参考；有官网单价的按价目表估算，注明价格版本与汇率；订阅制标“套餐内”。
6. 时区固定 Asia/Shanghai；源时间转 UTC 入库，再派生本地日。
7. token 质量与时序质量分开标注：Codex 的 token 精确但时序近似；Qoder 两者都是估算/近似。
8. Qoder 校准因子版本化；样本不足标 `estimated_uncalibrated`。
9. 错误与取消也记账，单独按状态统计。
10. 豆包工作没有请求级真实 usage；0.1.121 的转录粗估只写独立 `activity_session`，必须标 `estimated` / `uncalibrated` 且视图标题写“可见转录粗估·非账单”。它不增加请求数，不参与成本、账单、积分或跨源 token 加总；账号额度快照与 token 分列，不反推、不归因到请求，也不并入其他产品积分。

## 八、架构方案

```
WorkBuddy 日志 ─┐
ZCode SQLite ──┼─> 采集器（只读、增量、归一化）
Qoder JSONL ───┤        ├─> SQLite lens.db ─> 查询/报表 CLI ─> Markdown / JSON / HTML
Codex JSONL ───┘        └─> 内存聚合 ─> SSE ─> 桌面悬浮框
```

### 8.1 采集器

- 独立常驻进程，不依赖 GUI 生命周期；托盘常驻。
- 开机自启由设置开关控制，默认关闭；开关状态持久化，重启后保持。默认关的代价是：用户不主动开启时，关机期间的日志可能在下次手动启动前被轮转清理。
- WorkBuddy：扫描 `logs/<日期>/*.log`，按文件 offset tail；只解析含 `qua.end` 的行。
- ZCode：只读打开 SQLite，按 `completed_at` 水位增量；短连接、低频率。
- Qoder：文件 offset 增量，复用链式片段合并；文件变小则整文件重扫。
- Codex：文件 offset 增量，可选。
- 每源独立游标与失败隔离；单源异常不阻塞其他源，错误写入 `ingest_run`。
- 写入统一 `INSERT OR IGNORE`；重复运行新增为 0。
- 实时事件同时进入内存 ring buffer 与 SQLite；ring buffer 供悬浮框补发最近事件。

### 8.2 实时通道与悬浮框

- 采集器暴露本地 HTTP 服务，提供 SSE 推送；悬浮框订阅。
- 悬浮框使用 Electron（已拍板）：置顶、半透明、可切换点击穿透、不抢焦点。
- 显示内容：
  - 当前活跃会话：来源、模型、请求数、累计 token。
  - 最近一次请求：首字、输出速率、响应时长、输入/输出 token。
  - 今日累计：按来源分列，Qoder 标“估算”。
  - 状态：请求中计时 / 空闲。
- 只显示数字与模型名，不显示提问内容。
- 采集器与界面分离；界面崩溃不影响入库。

### 8.3 技术选型

推荐 Node.js 24 + ESM，SQLite 用 Node 内置的 `node:sqlite`：

1. token-panel 的解析、估算、校准都是 ESM，可直接迁移。
2. Node 24 已装，`node:sqlite` 零原生依赖。
3. 悬浮框用 Electron，与采集器同栈，IPC 简单。
4. `node:sqlite` 是实验性 API；遇到稳定性问题换 `better-sqlite3`，只改数据访问层。

备选：Python 3 标准库 `sqlite3`，稳定但 Qoder 解析要重写，悬浮框要另起一套。

### 8.4 存储体积

当前约 4.3 万条请求；WorkBuddy 日志才 7 条，ZCode 5,871，Qoder 36,675，Codex 547。按每条 1 KB 以内估算，SQLite 在几十 MB 量级；每天新增 2,000 条，一年约 70 万条，不需要分库或列存。

## 九、方案取舍

| 决策 | 选择 | 理由 | 被放弃的方案 |
|---|---|---|---|
| 存储 | SQLite 单文件 | 事务、唯一约束、索引、增量写入 | 继续用单个 JSON 索引：多源后全量重写 |
| 粒度 | 请求级 | 上可聚合到会话/天，下可审计 | 只存日汇总：无法换维度复算 |
| 实时 | 请求结束秒级 | 源都在请求结束时落数据，成本低 | 逐 token 流式：需要网络拦截，风险高 |
| 悬浮框 | Electron（已拍板） | 置顶/透明/穿透成熟，Node 同栈，调试资料多 | Tauri：更轻，但 Windows 透明/穿透组合需额外验证，第一阶段不用；浏览器 PiP：不能全局置顶 |
| WorkBuddy 优先级 | 第一 | 字段最全、日志 tail 最简单 | 先做 Qoder：量大但估算与时序近似 |
| Trae | 已拍板：第一阶段不做 | 加密库不可读，日志无用量 | 逆向数据库：不合规、维护成本高 |
| Codex | 可选 | 数据已停更 | 与主力源同优先级 |
| 费用 | 积分与 API 价估算分列 | 订阅制无单次价格 | 全源折成一个金额 |

## 十、风险与开放问题

1. **WorkBuddy 日志覆盖已订正（2026-11-19）。** 早期“只有 7 条样本”是只扫了国际版 `~/.workbuddy-ai/logs` 所致；国内版 `~/.workbuddy/logs` 实测 1,340 条（11-17 起）。国内与国际是两个独立安装，已拆成两个采集源（`workbuddy` / `workbuddy-intl`）。仍待验证的是分页边界的 `qua.start` 与 `qua.end` 差额（首轮实测 10 个 start / 6 个 end，4 个 missingEnd——请求中断或埋点漏写，需继续观察）。
2. **WorkBuddy 日志保留约一个月。** 不常驻采集就会丢历史；开机自启默认关闭，用户忘记开启时只能补采还没被轮转的部分。设置面板要明确提示，并在首次安装时引导开启。
3. **WorkBuddy 日志是内部格式。** 版本升级可能改字段或改名；解析要宽容降级、坏行计数。
4. **Trae 不可采，已拍板第一阶段不做。** 加密库不逆向；官方接口需要登录态、粒度未知。
5. **Qoder 估算偏差。** 不含系统提示与工具定义；只有 69 条真实样本、一个模型有校准因子。
6. **Qoder 时序近似。** 首字与时长来自消息时间差，不是真实 SSE 时间。
7. **Codex 时序近似且数据停更。** 只作补充。
8. **悬浮框常驻成本。** 多文件 tail 与 SQLite 轮询会带来 IO；空闲时降低轮询频率。
9. **隐私。** 会话正文在云端；中心库不存正文；悬浮框只显示数字。
10. **多机与备份。** 本阶段单机；未来多机合并要给事件加设备 id。
11. **豆包工作口径未闭合。** 轨迹没有请求 ID、模型、时间戳与 usage；assignment 回合数与轨迹 user 数不等，前端首 token 指标只覆盖用户任务且日志只剩三天。先验证映射再入库，否则会把任务数当请求数、把全量回放当真实 token。

## 十一、对账基线（2026-11-18 实测；11-19 补 WorkBuddy 国内版）

| 源 | 请求数 | 会话数 | 时间范围 | 输入 / prompt | 其中缓存 | 输出 / completion | 备注 |
|---|---:|---:|---|---:|---:|---:|---|
| WorkBuddy（日志样本，国际版） | 7 | 4 | 11-15 至 11-18 | 98,283 | 未记录 | 1,035 | 平均 TTFT 2,731ms，平均时长 4,269ms，模型 hy4flash-free |
| WorkBuddy（国内版） | 1,350 | 19 | 11-17 至 11-19 | 184,456,058 | 未记录 | 1,060,035 | 2026-11-19 17:15 快照，实时增长中；平均 TTFT 2,078ms；模型以 deepseek-v4.1-flash 为主 |
| ZCode | 5,871 | 23 | 11-11 至 11-18 | 1,415,379,058 | 1,403,306,688 | 4,001,453 | reasoning 84,087；总量 1,419,380,511 |
| Qoder CN | 36,675 | 177 | 09-18 至 11-18 | 29,063,805,429（估算） | 不可得 | 21,760,503（估算） | credits 25,201.6，真实 |
| Codex | 547 | 15 | 09-04 至 10-19 | 153,328,991 | 138,307,065 | 767,732 | 无费用字段 |
| 合计 | 43,100 | — | — | **不可直接相加** | — | — | 跨源只对请求数求和 |

对账方法：

- WorkBuddy：解析日志 `qua.end` 行，逐条比对 `ttft_ms`、`total_cost_ms`、`prompt_tokens`、`completion_tokens`、`total_tokens`；同一批样本复算均值。
- ZCode：对 `model_usage` 做 `count(*)` 与 `sum()`；验证 `input + output = computed_total_tokens`。
- Qoder：与 `~/.qoder-cn/token-meter/index.json` 的 `requests.length` 对齐；估算总量用同一套规则复算。
- Codex：对全部 rollout 的 `token_usage_record` 求和；不要用 `token_count` 累计值。
- 所有源重复采集一次，`rows_new` 应为 0。

## 十二、下一步

进入排期与验收：见 [第一阶段排期与验收](02-roadmap-token-usage.md)。

已收口事项与未来重开条件：

1. 实时粒度：请求结束秒级（推荐）。
2. 悬浮框技术栈：已拍板 Electron；采集器独立进程。
3. 开机自启：已拍板由设置开关控制，默认关闭；首次安装时引导开启。
4. Trae 已拍板：第一阶段不做；是否另开官方接口调研，单独决定。
5. Qoder 展示：真实/估算分列（推荐）。
6. 豆包工作 M30 请求级映射仍为收口失败；0.1.121 已按用户后续指令实现独立活动统计与转录粗估，但请求级采集不实施。仅当未来出现可桥接请求 ID/源时间才重开请求级评估；账号额度 M31 仍需单独授权。
