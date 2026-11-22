# 记忆中心设计与排期（M30 起）

> 状态：设计定稿（2026-11-21 按用户当日讨论与拍板落地；同日按文档分析修订，编号由 06 改 07 避让 06-defect-schedule.md）。承接 2026-11-21 讨论：记忆中心作为 lens 的第二个顶级域独立建设，参考外部记忆方案的设计但不搬代码、不引依赖；允许引入成熟第三方依赖，不追求零依赖；向量检索本地与远程均支持；页面重新设计，与用量分析物理分开。本卡只管设计与排期，开工另候用户令。M12–M29 记录见 `04-phase2-schedule.md`，本卡不改动历史卡。2026-11-21 实测底座：系统 Node 24.21 的 node:sqlite 支持 FTS5 trigram 与 loadExtension（sqlite-vec 加载通道在）；中文两字词 trigram 0 命中、LIKE 兜底命中，已落 M30 范围与风险表。

## 一、定位与边界

### 1.1 一句话定位

全电脑编辑器共享的本地记忆中心：把各编辑器（Qoder、WorkBuddy、dsh、CodeBuddy、小浣熊等）与手动写入的记忆收拢到本机独立库，通过 MCP 服务向多个编辑器暴露召回与写入能力，并在 lens 内提供独立的分析展示页面。

### 1.2 与用量域的关系

- 两个顶级域，页面物理分开：用量分析继续用 `dashboard.html` 现有骨架；记忆中心使用独立的 `memory.html`。
- 两域各自独立的导航、过滤条与主区，不共用“时间 × 编辑器 × 模型”的用量过滤语义。
- 共用基础设施：本地 serve、SSE 推送、IPC 桥、Electron 壳、设计系统变量。

### 1.3 范围边界

- 内存库独立于用量库：`~/.lens/memory.db`，schema 版本独立，备份、迁移、清理互不牵连。
- 不搬外部记忆方案的代码，不将其作为运行时依赖；只参考其数据模型与检索思路，按 lens 的工程标准重写。
- 不追求零第三方依赖：MCP 协议用官方 SDK，向量索引用成熟组件；但依赖数量控制在必要范围。
- 本卡不含：各编辑器会话原料的自动采集、外部记忆数据的批量迁移、跨机同步、梦境类派生生成。这些留给后续里程碑并按需立卡。

## 二、基线参数与里程碑总表

### 2.1 基线参数

| 参数 | 值 |
|---|---|
| 起跑日期 | 2026-11-23（开工令后顺排；逢周末顺延） |
| 每周投入 | 5 人日 |
| 并行轨道 | 单轨顺序（依赖链线性：存储 → 检索 → 服务 → 页面 → 分析） |
| 风险缓冲 | 15% |
| 总投入 | 9.5 人日，含缓冲 10.93 人日 |
| 预计收口 | 2026-12-07（11 个工作日，约 2 周） |
| 关键路径 | M30 → M31 → M32 → M33 → M34 |

### 2.2 里程碑总表

| 代码 | 里程碑 | 泳道 | 人日 | 含缓冲 | 开始 | 结束 | 工作日 | 依赖 | 关键路径 |
|---|---|---|---:|---:|---|---|---:|---|---|
| M30 | 记忆内核：库、CLI 与全文检索 | 记忆中心 | 1.5 | 1.73 | 2026-11-23 | 2026-11-24 | 2 | 无 | 是 |
| M31 | 向量嵌入与混合检索 | 记忆中心 | 2 | 2.3 | 2026-11-25 | 2026-11-26 | 2 | M30 | 是 |
| M32 | MCP over HTTP 服务 | 记忆中心 | 2 | 2.3 | 2026-11-27 | 2026-11-30 | 2 | M31 | 是 |
| M33 | 记忆中心页面（独立域） | 记忆中心 | 2.5 | 2.88 | 2026-12-01 | 2026-12-03 | 3 | M32 | 是 |
| M34 | 调用分析与反馈闭环 | 记忆中心 | 1.5 | 1.73 | 2026-12-04 | 2026-12-07 | 2 | M33 | 是 |

## 三、总体架构

### 3.1 模块地图

| 路径 | 职责 |
|---|---|
| `src/memory/config.mjs` | 独立配置（库路径、embedding 本地/远程、检索参数），并入 `lens.config.json` 的 `memory` 块 |
| `src/memory/db.mjs` | `~/.lens/memory.db` 连接、独立 schema 版本迁移、FTS5 trigram 与向量表 |
| `src/memory/store.mjs` | 写入去重、更新、软删/恢复、置顶、冲突标记、审计 |
| `src/memory/embed.mjs` | OpenAI 兼容 embedding 客户端（本地 Ollama / 远程），批量、超时、重试、维度校验 |
| `src/memory/search.mjs` | 向量 Top-K + FTS Top-K + RRF 融合 + 重排过滤，输出可解释分数 |
| `src/memory/scan.mjs` | 写入前注入扫描（指令覆盖、角色劫持、记忆操纵） |
| `src/memory/mcp.mjs` | MCP 服务（Streamable HTTP），挂 `/mcp`，工具面与调用审计 |
| `src/memory/recall.mjs` | 召回上下文拼装（token 预算内），供 MCP 与 hook 共用 |
| `src/memory/report.mjs` | 记忆域统计：规模、分布、检索质量、调用量 |
| `src/cli.mjs` | 新增 `memory add/search/list/get/update/delete/recall/stats/export/import` |
| `src/realtime/server.mjs` | 挂 `/mcp`、`/api/memory/*`，广播 `memory-changed` 帧 |
| `desktop/renderer/memory.html` `memory.js` `memory.css` | 记忆域独立页面，与 dashboard 并列 |
| `desktop/ipc-bridge.mjs` | 白名单新增 `/api/memory/*`，渲染端仍零直连 |
| `scripts/verify-m30.mjs` … `verify-m34.mjs` | 每里程碑独立验收脚本 |

### 3.2 数据模型

独立库 `~/.lens/memory.db`，schema 版本从 1 起：

- `memory_item`：id、kind、scope（session/project/global）、project_key、session_id（`<source_tool>:<原始 id>` 隔离）、title、body、source、trust（trusted/reported/untrusted）、content_hash、status（active/archived/deleted）、superseded_by、conflicted_with、pinned、access_count、last_access_at、created_at、updated_at、embedding_status（pending/ready/failed）、embedding_model、embedding_dim、embedding。
- `memory_tag`：item_id × tag。
- `memory_audit`：动作、条目 id、来源、内容哈希、威胁类型、结构化 detail；不记正文。
- `memory_mcp_call`：客户端、工具、查询哈希、召回条数、延迟、成功与否；不记检索词原文。
- `memory_feedback`：query_id × item_id × 判定（relevant/irrelevant/corrected）。
- `memory_fts`：FTS5 虚表（trigram 分词，中文子串可命中），title/body/tags。
- `memory_vec`：向量表（sqlite-vec）。

约束：活跃行 `content_hash` 唯一（NFC + 换行统一 LF + trim 后 SHA-256），重复写入返回已有 id；软删后重新写入新建行；单条正文上限 64KB。`memory_item.tags` 为空格拼接的反规范化列，仅作 FTS external-content 的内容列（SQLite 列名映射要求）；关系表 `memory_tag` 是标签唯一真相源，写入路径（store 层事务内）同步维护两者，检索过滤一律走 `memory_tag`。

冲突判定与处置：写入时若同 scope + project_key 下已有活跃条目 title 相同且 content_hash 不同，双向写 `conflicted_with` 并记审计，条目照常入库；M31 起可叠加近重复判定（向量相似度超阈值）进同一清单。处置三选一：保留（清标记）、取代（旧条目写 `superseded_by` 并归档）、合并（人工改写后取代）。

信任级初始值：CLI 手写默认 trusted；MCP 写入默认 reported，人工确认后升 trusted；untrusted 仅由人工降级产生。信任级在检索页详情操作，逐次记审计。

温度层（热/温/冷/归档）不落库，由时间衰减与访问热度惰性计算：归档只改 `status`，不删数据，默认检索不返回，可显式包含。

### 3.3 写入与嵌入解耦

写入路径不等 embedding：先落库标 `pending`，后台 worker 补向量；失败重试与退避，连续失败标 `failed`。检索时 `pending/failed` 条目只走 FTS，结果带“向量未就绪”标注。serve 启动时扫 `pending` 重投后台队列；`failed` 不自动重投，模型或维度变更触发全量重嵌入。

### 3.4 检索管线

query → embedding → 向量 Top-K → FTS Top-K → RRF 融合 → 过滤（scope/project/session/status/trust）→ 重排（项目加成 × 工具加成 × 时间衰减 × 访问热度，置顶恒最前）→ 近重复剔除 → token 预算截断（context 工具用）。每条结果返回分数分解：向量相似度、关键词命中、项目加成、时间衰减、访问热度。

### 3.5 Embedding 配置

- 本地：OpenAI 兼容端点，默认 Ollama `http://localhost:11434/v1`，模型与维度可配。
- 远程：任意 OpenAI 兼容 base_url + 密钥环境变量名；密钥只从环境变量读，不落库、不写日志。
- 配置页显式提示：远程 embedding 会把记忆正文发送到第三方服务，默认本地。
- 健康检查：连接测试、模型存在性、维度一致性、平均延迟。

### 3.6 MCP 服务

- 官方 SDK 实现 Streamable HTTP，挂载于现有 serve 的 `/mcp`，仅绑 `127.0.0.1`，固定 URL `http://127.0.0.1:8787/mcp`（随 serve 端口配置走）。
- 校验 Origin/Host 头，拒绝非本机来源（防 DNS rebinding 与恶意页面跨域 POST，MCP 规范建议项）。
- 首版工具面 7 个：`memory_save`、`memory_search`、`memory_get`、`memory_update`、`memory_delete`、`memory_list`、`memory_stats`；M34 增加 `memory_context` 与 `memory_feedback`。
- 工具描述直接写触发场景（例如“当用户问‘上次/以前/为什么这么定’时调用”），工具数量克制，避免客户端折叠为延迟加载。
- 每次调用落 `memory_mcp_call`，作为调用分析页的数据源。

### 3.7 保证模型调用的三件套

1. MCP initialize 下发常驻使用说明（何时检索、何时写入、写入字段要求）。
2. 项目规则文件片段：回答项目历史、决策原因、以前做过什么之前，先调 `memory_search`（M32 交付）。
3. 宿主注入兜底：SessionStart hook 调 `lens memory recall`，开局自动注入相关记忆，不依赖模型主动调用（M32 交付）。

### 3.8 安全

- 写入前注入扫描，命中拒绝并记审计；`--force` 仅限用户明确确认后使用。
- 审计与调用记录不存正文与检索词原文。
- 远程 embedding 的隐私边界在配置页与 README 中明确标注。
- 页面经 IPC 桥取数，渲染端保持零直连；MCP 与 API 只绑回环。

## 四、页面设计

### 4.1 域划分

新页面 `memory.html` 与 `dashboard.html` 并列，零回归。品牌区下方提供域切换（用量分析 / 记忆中心），切换为整页跳转。记忆域不出现“模型”“口径”“自动刷新间隔”等用量语义；拥有自己的上下文栏：项目 / scope / 类型 / 状态 / 信任级。设计系统（字体、色板变量、卡片规范）共用，但视觉隐喻不同：用量域是仪表盘与示波器，记忆域是索引卡与藏书目录。

### 4.2 五个页面

1. 检索（首页）：首屏大搜索框（自然语言混合检索）；过滤类型/scope/项目/信任级/状态；结果双栏，左列表带可解释分数，右详情含正文、标签、来源、版本、取代/冲突链、访问记录；详情可直接置顶、归档、编辑。
2. 总览：四个状态卡（条目总数、本周新增、待处理冲突、嵌入失败）；温度分布横条（热/温/冷/归档）；scope × 项目分布；信任级分布；embedding 健康（服务、模型、维度、平均延迟、待补向量积压）；最近写入时间线。放状态，不放趋势。
3. 维护：冲突与近重复处置（保留/取代/合并）；归档区与恢复；审计日志（只记动作）；写入注入拦截记录。
4. 调用分析：MCP 调用量按客户端 × 工具 × 时间；空结果率、平均召回条数、检索延迟 p50/p95；未命中清单（查询哈希）；feedback 命中率。与用量分析域完全分开。
5. 设置与健康：embedding 本地/远程切换与测连接；检索参数（top_k、RRF 常数、衰减半衰期）折叠在高级项；备份、导出、导入。

### 4.3 交互与视觉原则

- 搜索优先：记忆页的首屏是检索，不是九宫格卡片。
- 条目是一等公民：详情可下钻、可操作，不只是一行统计。
- 分数可解释：任何排序结果都能展开看各因子贡献。
- 所有破坏性操作二次确认；归档优先于删除。

## 五、逐里程碑范围与验收

### M30 记忆内核：库、CLI 与全文检索

- 泳道：记忆中心；窗口 2026-11-23 → 2026-11-24（2 工作日）。
- 范围：独立 `memory.db` 与 schema v1；store 写入去重、冲突判定、更新、软删/恢复、置顶、审计；FTS5 trigram 中文检索（两字词 LIKE 兜底）；注入扫描；CLI `memory add/search/list/get/update/delete/export/import`（导出/导入为 JSON 全量文件，导入复用写入去重）。
- 验收标准：
  1. 独立库初始化与 schema 版本迁移可重入；重复写入返回 `created=false` 与已有 id；title 相同内容不同的写入进冲突清单；
  2. FTS 中文子串检索命中（测试集覆盖词中断、同义组合、标识符子串、两字词；两字词经 LIKE 兜底命中）；
  3. 审计覆盖率：保存/更新/删除/恢复/置顶/拦截逐项留痕且不记正文；
  4. 注入样本（指令覆盖、角色劫持、记忆操纵）全部拒绝并记审计；
  5. `verify:m30` 脚本与单元测试全绿。
- 备注：不在此里程碑引入 embedding；库与检索层先能独立工作。

### M31 向量嵌入与混合检索

- 泳道：记忆中心；窗口 2026-11-25 → 2026-11-26（2 工作日）。
- 范围：OpenAI 兼容 embedding 客户端（本地/远程）；异步补向量队列；sqlite-vec 索引；向量 + FTS + RRF 混合检索；可解释分数；`memory recall` 上下文拼装。
- 验收标准：
  1. 首个任务完成 sqlite-vec 在系统 Node 下的加载验证与分发路径确认；失败时按备选方案（纯 JS 余弦，向量存 BLOB）切换并在卡内记录；
  2. 本地 Ollama 与远程端点各跑通一次写入-补向量-检索闭环；
  3. 维度不一致、服务不可达、超时三类故障均显式报错并降级 FTS；
  4. 检索结果分数分解完整，混检召回不低于纯 FTS 基线（测试集对比）；
  5. `verify:m31` 与单元测试全绿。
- 备注：远程密钥只经环境变量；向量模型变更时触发全量重嵌入，复用 embedding_model 与 embedding_dim 做版本判断；混检对比测试集（≥30 条真实中文记忆，含两字词）随本里程碑构建；性能门槛主备路径一致：万级条目检索 p95 < 100ms。

### M32 MCP over HTTP 服务

- 泳道：记忆中心；窗口 2026-11-27 → 2026-11-30（2 工作日）。
- 范围：官方 SDK 实现 Streamable HTTP，挂 `/mcp`；首版 7 个工具；initialize 使用说明；调用审计落 `memory_mcp_call`；`/health` 增加记忆域状态；三件套之二、三——项目规则文件片段与 SessionStart hook 配置（hook 调 `lens memory recall`）；README 提供各编辑器 mcpServers 注册片段（URL 固定）。
- 验收标准：
  1. 标准 MCP 客户端完成 initialize → tools/list → 七工具逐次调用；
  2. 服务仅绑 `127.0.0.1`；校验 Origin/Host 头，伪造来源与恶意页面跨域请求被拒；
  3. 每次调用落审计：客户端、工具、召回条数、延迟，不记检索词原文；
  4. 并发写入（两客户端同时保存相同内容）最终只有一条；
  5. `verify:m32` 全绿。
  6. README 含至少两个主流客户端的注册片段并实测其一连通；SessionStart hook 调 `lens memory recall` 输出含召回条目。
- 备注：stdio 传输不在本里程碑；若某客户端只支持 stdio，重启触发器见第六节。

### M33 记忆中心页面（独立域）

- 泳道：记忆中心；窗口 2026-12-01 → 2026-12-03（3 工作日）。
- 范围：`memory.html` / `memory.js` / `memory.css`；域切换入口；五个页面（检索、总览、维护、调用分析骨架、设置）；`/api/memory/*` 只读与维护写接口；IPC 桥白名单扩展；`memory-changed` SSE 推送；设置页备份/导出/导入复用 M30 导出导入实现与既有 `lens backup` 机制。
- 验收标准：
  1. 用量域回归零变化（0.1.59 后现有 8 个视图及页内面逐项渲染通过）；
  2. 记忆页五个页面可用，检索支持过滤与详情展开，分数分解可见；
  3. 破坏性操作二次确认；归档/恢复/置顶/冲突处置往返一致；
  4. 渲染端零直连，桥白名单拦截越权路径；
  5. 与独立 HTTP 逐值对账一致；
  6. `verify:m33` 全绿。
- 备注：调用分析页本里程碑只落骨架与基础计数，完整统计在 M34。

### M34 调用分析与反馈闭环

- 泳道：记忆中心；窗口 2026-12-04 → 2026-12-07（2 工作日）。
- 范围：`memory_context` 与 `memory_feedback` 工具；调用分析页完整统计（客户端 × 工具 × 时间、空结果率、召回分布、延迟分位、未命中哈希清单）；feedback 统计与 precision@k 只读报告；`lens memory stats` 与 `lens memory eval`。
- 验收标准：
  1. 调用分析页数字与 `memory stats` / 独立 SQL 三方一致；
  2. 空结果率、延迟分位数独立复算一致；
  3. feedback 只读评估报告输出 precision@k 与 MRR，不改动排序与配置；
  4. 未命中清单不含查询原文；
  5. `verify:m34` 全绿。
- 备注：自动调参不做，候选阈值只报告。

### M35 编辑器接入页（智能体，2026-11-22 追加卡）

- 泳道：记忆中心；本卡为卡外追加（用户 2026-11-22 点单：新增智能体菜单管理编辑器接入），不占 M30-M34 排期。
- 范围：`memory.html` 第七个导航项“智能体”；`src/memory/agents.mjs` 编辑器注册表（zcode / claude / codex / qoder / codebuddy / dsh，路径全部主目录相对、注册表外路径不可写）；三件套的可视化编辑与一键写入/移除——MCP 注册（mcpServers 片段：zcode 嵌套 `mcp.servers`、claude 顶层 `mcpServers`、qoder/codebuddy 通用 JSON、codex TOML 文本节切片不引解析器）、项目规则片段（marker 块 `<!-- lens-memory:start|end -->`）、SessionStart hook（claude settings.json，按命令标记只动 lens 自己的组）；写入前自动备份到 `~/.lens/backups/editor-configs/`、tmp+rename 原子替换、JSON 解析失败拒绝写入；健康度三级判定（配置已写入 + /mcp 活跃会话 + memory_mcp_call 历史调用）；API `GET /api/memory/agents` 与 `POST /api/memory/agents/apply`。
- 验收标准：
  1. 各格式往返：apply → 状态 applied，remove → not-applied，同内容重复 apply 是 no-op 且不产生新备份；
  2. 无关键保全：zcode/claude JSON 其他键、codex 其余 TOML 表、规则文件非块内容、用户其他 hook 组全部原样；
  3. 坏配置防御：JSON 解析失败拒绝写入并显式报错，源文件零改动；
  4. 注入面：编辑器/目标/动作白名单校验，未知 id 400；页面侧应用/移除走 IPC 桥（零直连），移除二次确认；
  5. 真机对账：listEditors 对本机状态判定与人工核对一致（zcode applied、其余未接入）。
- 落地修订（代理自行拍板，用户未否决）：dsh 只保留规则目标（其 MCP 配置形态未实证，不猜路径）；qoder 的 `~/.qoder/mcp.json` 按 README“通用 JSON”口径落，文件不存在时 apply 直接创建；健康度不做主动探测（页面自身经 serve 通信已证活，编辑器侧以会话清单 + 调用历史为准）；Qoder/Claude 等“配置已写但编辑器未重启”阶段由页面说明文案提示。

### M36 kom 退役与记忆迁移（2026-11-22 追加卡）

- 泳道：记忆中心；本卡为卡外追加（用户 2026-11-22 拍板“逐渐退役 kom、转向 lens”，命中上方重启触发器），不占 M30–M34 排期；完整方案与阶段 gate 见 `08-kom-retire-migration.md`。
- 范围一句话：`scripts/kom-import.mjs` dry-run 导入器 + 知识层逐条迁移（全局 profile/coding-style/toolchain + 7 项目 conventions/decisions/glossary/INDEX）+ open-loops→pinned relay 接力棒约定 + 编辑器三件套接线 + AGENTS.md kom 块退役。
- 验收标准：
  1. dry-run 清单先行，导入幂等（重跑零新增，content_hash 去重）；
  2. 抽查命中：全局 10 条 + 每项目 3 条 memory_search 全命中；
  3. 接力棒闭环：真实收尾更新 relay 条目→下次会话 hook 注入接力到位；
  4. 退役干净：8 处 AGENTS.md 无 kom 块，keep-one-memory skill 停用，连续 2 个真实会话无 kom 正常跑；
  5. 回滚通道：迁移条目统一 tag=kom-import 可批量归档；kom 数据全程未删（全局层先行 zip 备份）。
- 落地修订（代理自行拍板，用户未否决）：72 份日志默认不迁、只抽 LESSON 行（reported）；接力棒用 pinned relay 约定替代而非新功能；导入器直调 store.mjs 走 source=`import` 不经 MCP；trust 口径知识层 trusted / LESSON reported；编号顺延 M36（M35 被智能体卡占用）。

## 六、风险与重启触发器

| 风险 | 处置 |
|---|---|
| sqlite-vec 在系统 Node / 打包路径下加载失败 | M31 首个任务验证（2026-11-21 实测 loadExtension 通道可用）；失败即切纯 JS 余弦备选，性能门槛主备一致：万级条目 p95 < 100ms |
| 远程 embedding 隐私边界 | 默认本地；配置页与 README 显式提示正文外发；密钥只走环境变量 |
| 中文 FTS 效果不达预期 | trigram 为主，前缀匹配与两字词 LIKE 兜底（2026-11-21 实测两字词 trigram 0 命中、LIKE 命中）；测试集验收，不达标再评估分词方案 |
| 客户端折叠工具导致调用率低 | 工具面控制在 7–9 个；描述写触发场景；hook 注入兜底 |
| 记忆库体积增长 | 单条正文上限 64KB；归档优先于删除；导出/导入与备份 |
| 页面双入口维护成本 | 独立 CSS/JS，仅共用设计变量；记忆页零依赖 dashboard 脚本 |
| 模型不调用 MCP（概率问题） | 三件套：initialize 说明 + 规则文件 + hook 注入；调用分析页持续观测 |

重启触发器：

- 某主流客户端只支持 stdio 且无法桥接 → 补 stdio 传输，不改变存储与检索层。
- 检索质量经 feedback 评估持续偏低 → 评估重排策略与向量模型，按数据立项。
- 用户提出外部记忆数据批量迁移需求 → 另立迁移卡，本卡不预留工期。（2026-11-22 触发：用户拍板 kom 退役转向 lens，落为 M36，见 `08-kom-retire-migration.md`；M35 编号已被智能体卡占用。）
- 用户明确提出跨机共享 → 另立同步卡，需先过隐私设计评审。

## 七、明确不做

- 不搬外部记忆方案代码，不引其作为运行时依赖。
- 不做各编辑器会话原料的自动采集（后续按需立卡）。
- 不做梦境类派生生成、自动调参、团队共享与多用户权限、跨设备实时同步。
- 不把记忆视图塞进用量 dashboard，不共用用量过滤条。