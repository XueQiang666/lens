# lens — 个人智能体应用中心

把分散在各个智能体客户端里的使用数据收拢到本机，既能实时看到“刚才这次请求花了多少、首字多快、输出多快”，也能事后按时间、来源、模型、项目、会话做多维度分析。

## 当前阶段

当前发布：**0.1.179**。功能主干覆盖本地用量、积分流水、实时桌面与只读 MCP；当前维护重点是数据可信与可恢复发布：采集重建/轮转同事务、部分失败可见、WAL 快照原子发布、迁移串行回滚、开库完整性守卫、CLI 恢复演练与统一发布门禁。

M8 完整程序界面：`npm run desktop` 启动即开主窗口（总览 / 时间 / 编辑器 / 模型 / 项目 / 会话 / 时延 / 实时八视图），按时间 × 编辑器 × 模型 × 口径筛选，行点击下钻到请求级明细；实时页 SSE 秒级推送请求流。总览页以 token 为主视角：卡片给出总 token / 输入 / 输出（缓存按数据是否存在显示），可切换请求数或总 token 口径查看图表；筛选条件一改即查询（无需点「应用」）。底部还有今日分时趋势与最近请求明细；图表使用**本地内置**的 Apache ECharts（`desktop/renderer/vendor/echarts.min.js`，不走 CDN）；筛选条带自动刷新开关与 1 秒 / 5 秒 / 30 秒 / 1 分钟 / 5 分钟间隔，默认勾选 5 秒（1 秒刷新走版本化缓存与内存快照，空闲轮询不重复查库）。主界面与 CLI 共用 `src/report/engine.mjs` 报表引擎，serve 提供只读 `/api/report`、`/api/query`、`/api/dimensions`，界面数字与 `lens report` 同口径永不漂移。53 项单元测试与 M6（含 live 连接断言）/ M7 / M8 / M9 四套自动化验收全绿。剩可选的 M4 Codex（10-19 后已停更）。M6 悬浮框的透明渲染 / 穿透手感 / 不抢焦点 / 多屏 DPI 仍需手工验证（`npm run desktop`）。

## 快速开始（从零跑起来）

三步：装依赖 → 建库 → 采集并启动界面。

### 1. 环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **≥ 22.15**（推荐 24.x） | 需内置 `node:sqlite` 与 `zlib.zstdDecompressSync`（dsh 源依赖 zstd，低版本会在采集时明确报错）。安装版桌面内功能（后台采集服务托管）用 Electron 自带 runtime 免系统 Node（M40）；CLI 直用与 hook 生成在系统 node 缺失时自动写内置 runtime 垫片（`~/.lens/bin/lens-node.*`） |
| npm | 随 Node 附带 | 仅用于装 Electron 等开发依赖 |

```bash
node --version    # 应输出 v22.15.0 或更高
npm --version
```

### 2. 安装依赖

```bash
git clone https://gitee.com/xuemio/lens.git
cd lens
npm install          # 只装 Electron（界面用）；采集器零第三方运行时依赖
```

### 3. 初始化数据库

```bash
node src/cli.mjs init
```

默认建在 `~/.lens/lens.db`。想换位置：

```bash
# Linux / macOS
LENS_HOME=/your/path node src/cli.mjs init

# Windows PowerShell（set 是 cmd 的写法，PowerShell 用 $env:）
$env:LENS_HOME="D:\your\path"; node src/cli.mjs init

# Windows cmd（注意 set 与命令要分两行或同一行用 & ，不能写 set ... && ...）
set LENS_HOME=D:\your\path
node src/cli.mjs init
```

### 4. 采集一次数据

```bash
node src/cli.mjs ingest            # 采所有启用源，增量幂等
```

只想采某个源：

```bash
node src/cli.mjs ingest --source workbuddy
node src/cli.mjs ingest --source zcode
node src/cli.mjs ingest --source qoder
node src/cli.mjs ingest --source raccoon
node src/cli.mjs ingest --source dsh
node src/cli.mjs ingest --source codebuddy
node src/cli.mjs ingest --source minimax
node src/cli.mjs ingest --source codearts
node src/cli.mjs ingest --source miaoshou
node src/cli.mjs ingest --source stepcode
```

确认采到了什么：

```bash
node src/cli.mjs status            # 各源条数、游标、最近采集记录
```

### 5. 启动界面（两块，按需开）

**必须先起常驻采集服务**，界面本身不采集、只连它：

```bash
# 终端 1：常驻采集 + 本地 HTTP/SSE（默认 127.0.0.1:8787）
node src/cli.mjs serve

# 终端 2：打开桌面（主窗口 + 悬浮框）
npm run desktop
```

启动后：

- **主窗口**自动打开，左侧四组视图（观测 / 分布 / 质量 / 数据，含复盘），筛选一改即查询
- **悬浮框**常驻置顶显示今日用量（托盘可显示/隐藏、切换点击穿透）
- 托盘菜单：打开主界面 / 显示隐藏悬浮框 / 设置 / 退出
- **重启后台服务**：采集器视图右上角与设置页“常规”各有一个按钮。主进程先确认监听端口的确实是 `cli.mjs serve`（否则拒绝，绝不误杀），停掉旧进程后按当前端口拉起新的常驻采集器并等 `/health` 就绪；采集器没起时同一个按钮就是“启动”。安装版会调系统 `node` 跑 `app.asar.unpacked/src/cli.mjs`，所以需要 PATH 里有 Node ≥ 22.15
- **空闲采集间隔**：采集器视图标题栏的下拉可调 1 / 2 / 5 / 10 秒，改完立即生效并写入 `lens.config.json`，不用重启。实测 7 个启用源的空闲 CPU（单核）：1 秒档约 12%，2 秒档约 6.6%，5 秒档约 6%（随源数据量与检查点波动；M15 验收的 0.3% 是单源口径）；有数据时本来就会切回 1 秒一轮，默认保持 5 秒
- **复盘自动更新**：`serve` 启动 15 秒后首次增量采集 Qoder CN、DSH 与小浣熊会话，之后默认每 30 秒采集一次；可用 `realtime.recapInitialDelayMs` / `realtime.recapIntervalMs` 调整。新数据入库后 `/api/recap` 缓存同步失效，`/health.recapCollector` 可查最近状态与错误

只想要命令行，不开界面：

```bash
node src/cli.mjs report source --range 7d      # 按来源
node src/cli.mjs report daily --range 7d       # 按天
node src/cli.mjs report latency                 # 时延与缓存命中率
node src/cli.mjs recap --days 7                 # 采集入库 + 工作骨架（默认增量；--no-collect 只读库）
node src/cli.mjs recap --days 7 --llm --out week.md   # 本机 Ollama 叙述；远程端点需显式允许，外发前脱敏
node src/cli.mjs recap --days 30 --rescan       # 清空重建全部会话元数据
```

### 6. 日常使用

lens 不会自己后台常驻，**每次要用时启动 `serve` 即可**；采集是增量的，重复运行不会重复入库。想让它开机就在，可在 `npm run desktop` 的托盘菜单里打开「开机自启」（默认关闭）。

建议定期备份（事务快照，不是复制文件）：

```bash
npm run backup      # 落到 ~/.lens/backups，默认保留 7 份
```

### 常见问题

| 现象 | 原因与处理 |
|---|---|
| 界面显示「采集器未连接」 | `serve` 没起，或端口不是 8787；先跑 `node src/cli.mjs serve` |
| 某个源 0 条 | 该客户端没装/没用过，或本机没有它的数据目录；用 `node src/cli.mjs status` 看 `sourceStates` 的错误信息 |
| dsh 报 `built-in zstd` | Node 版本过低；升到 ≥ 22.15（推荐 24.x） |
| 悬浮框不显示数据 | 正常现象是它只连 serve；确认 `curl http://127.0.0.1:8787/health` 返回 `ok:true` |
| 数据看起来是旧的 | 采集是一次性的，界面不会自动重采；需要新数据就再跑一次 `ingest`，或让 `serve` 常驻（它会持续轮询增量） |

## 数据在哪、怎么备份

三层要分清，别混：

| 层 | 位置 | 说明 |
|---|---|---|
| **中心库（唯一真相源）** | `~/.lens/lens.db`（`LENS_HOME` 可改） | 采集结果的副本；界面、报表、API 全从它算。源文件被清理也不影响已入库历史 |
| 项目仓库 | 本目录 | **只有代码**；`*.db` / `data/` / `.lens/` 已 `.gitignore`。换机器 clone 是空库，需重新采集 |
| 编辑器源 | WorkBuddy 日志 / ZCode 库 / Qoder JSONL / 小浣熊 JSONL / CodeBuddy 扩展日志 | **只读**，仅在 ingest 时读增量；验收断言源 mtime 不变 |

因此：**源被人清掉，历史还在；库被删掉，历史全丢**。`~/.lens/` 是该备份/迁移的单位。

备份用事务快照，**不要 `cp` 主库文件**——WAL 模式下已提交数据可能还在 `lens.db-wal`，直接复制会得到空库或撕裂库（`verify:m10` 有对照实验）：

```bash
npm run backup                                  # 默认保留 7 份，落在 ~/.lens/backups
node src/cli.mjs backup --keep 30               # 保留 30 份
node src/cli.mjs backup --dir D:/lens-backups   # 指定备份目录（不要放进项目里）
node src/cli.mjs backup --list                  # 列出快照（最新在前）
```

快照是 `VACUUM INTO` 产物：单文件、无 `-wal` 依赖、生成后自动 `integrity_check`，顺带压缩（实测 36MB → 32.8MB）。同一秒内多次备份会加 `-N` 序号，绝不覆盖旧档；保留策略只删自家命名的快照，不碰目录里的其他文件。

POSIX 下中心库与快照会尝试设置为 `0600`；Windows 的 `chmod` 不映射 NTFS ACL，不能据此认定其他本地账户无权读取。需要限制访问时请自行配置 `LENS_HOME` 与备份目录的 NTFS 权限。

恢复前先停掉 serve / 桌面。CLI 默认只检查快照与目标库，不落盘；确认后再 `--apply`：

```bash
node src/cli.mjs backup restore --from D:/lens-backups/lens-2026-11-27-040327.db --dry-run
node src/cli.mjs backup restore --from D:/lens-backups/lens-2026-11-27-040327.db --apply
```

`--apply` 会拒绝在线 serve 或写锁，自动保留 `lens-pre-restore-*` 安全快照，替换后复核 integrity、事件数与关键聚合；坏档或未来 schema 直接拒绝。真实演练记录见 `docs/restore-drill.md`。

发布前运行 `npm run gate`（`--fast` 跳过 Electron 渲染冒烟）；正式发布用 `npm run release`，门禁失败不会进入打包。

## 数据源结论

| 来源 | 能否采集 | 说明 |
|---|---|---|
| WorkBuddy（国内版 / 国际版） | 能，字段最全 | 两个独立安装分别采集：国内 `~/.workbuddy/logs/**/*.log`、国际 `~/.workbuddy-ai/logs/**/*.log`，均解析 `qua.end` 请求指标行，含 TTFT、总时长、输入/输出 token、分片间隔；同一日志的 `credit consumed` 行按 `messageId` 对齐，采集每请求实扣积分（`workbuddy-credit`，单独进 `credit_event`，不混入 token 口径） |
| ZCode | 能，精确 | `~/.zcode/cli/db/db.sqlite` 的 `model_usage`，含首 token 时间、耗时、四类 token、错误与子代理 |
| Qoder CN | 能，token 估算 + 新版实扣积分 | 旧版会话 JSONL 的 `usage.credits` 是真实积分；0.5.12+ 改读本地 `main.sqlite` 的 `chat_session_messages.turn_credits`，按轮记录真实实扣积分。token 始终靠上下文估算，首字与时长只能近似 |
| 小浣熊（office-raccoon） | 能，token 精确、时序近似 | `~/.office-raccoon/agent/sessions/**/session.jsonl` 的 `assistant/message.usage` 是服务端真实计数；首字/时长由 step 与流式片段推导；中断步显式报差额 |
| dsh（deepseek harness） | 能，字段最全 | `~/.dsh/sessions/**/session.v4.jsonl.zstd` 为多帧 zstd（每追加一批一帧，需逐帧解压）；请求级 `usage` 含 cacheRead/cacheWrite，自带按天聚合与成本分桶；口径需换算（dsh 的 input 不含缓存） |
| CodeBuddy | 能，token 精确 + 真实积分 | `%LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE\<日期>\<workspace>__<hash>.log` 的 `notifyStepEnd` 行含 input/output/cache/thinking/credit（cache 是 input 子集，credit 单列）；会话/模型/子代理由同文件上下文行补齐；无首字标记，时长按 step 起止差；**日志只保留 2-3 天，必须常驻** |
| MiniMax Code（MCode） | 能，token 精确 | `~/.minimax/v2/sessions/<年>/<月>/<日>/<会话>/messages.jsonl` 每条 assistant 记录带 `usage`；`totalTokens = input + output + cacheRead + cacheWrite`（实测 2953/2953），input 不含缓存，入库时折算为 `input+cacheRead+cacheWrite`；`cost` 全 0 不是真实价格，积分留空；只有完成时间戳，时序记 unknown；会话里没有工作区字段，项目维度归未归属 |
| 华为码道（CodeArts） | 能，token 精确 | `~/.codearts/kernel/sessions/**/history.jsonl` 每条 Assistant 记录带 `token_usage`；`prompt_tokens` 含缓存、`reasoning_tokens` 是输出子集，`total = prompt + completion`；`meta.json` 提供会话与工作区；只有完成时间戳，时序记 unknown |
| 美团妙手（Miaoshou） | 能，token 精确 + 请求时长 | `%APPDATA%\catpaw-moon\conversation-appserver-v3\conversation-*.db` 的 `chat_messages.payload` 内模型完成事件带 `model_usage`；未缓存输入 + 缓存读写 + 输出 = 当前上下文 token，入库折叠缓存；开始/完成事件可算请求时长，工作区来自目录表 |
| Step Code | 能，token 精确 | `~/.stepcode/agent/sessions/<工作区目录>/<时间戳>_<会话>.jsonl` 首位是会话头（`id`/`cwd`），每条 `type:"message"` 的 assistant `message.usage` 带 input/output/cacheRead/cacheWrite/reasoning/totalTokens；`totalTokens = input + output + cacheRead + cacheWrite`（实测 11/11），input 不含缓存，入库时折算为 `input+cacheRead+cacheWrite`；`reasoning` 是输出子集；`cost` 全 0 不是真实价格，积分留空；只有完成时间戳，时序记 unknown；工作区由会话头 `cwd` 提供 |
| Codex | 未实现 | 10-19 后已停更；默认配置不再残留该 source，避免 collector 因未知源整体失败 |
| Trae | 第一阶段不做 | 会话库是加密或私有格式，日志没有用量字段；官方用量接口需要登录态，粒度未知 |
| Claude Code / QWork / Qoder 国际版 | 本机暂无数据 | 留适配器位 |

## 第一阶段目标

| 做 | 不做 |
|---|---|
| 请求级采集，落本机 SQLite | agent 编排、任务分发 |
| 实时层：请求结束后秒级更新 | 逐 token 流式监控（需要网络拦截，暂不做） |
| 桌面悬浮框（Electron）：当前会话、最近请求、今日累计 | 云端 Web 应用（界面仍是本机 Electron） |
| 完整主界面：时间 / 编辑器 / 模型多维分析 + 下钻 + 实时页 | 前端框架与远程图表 CDN（图表库本地内置） |
| 开机自启：设置开关控制，默认关闭 | 安装后静默自启 |
| 事后多维度：时间 / 来源 / 模型 / 项目 / 会话 / 子代理（项目键跨源归一化） | 云端同步、多人共享；账号维度（仅 Qoder 有真账号，暂不做） |
| 首字、输出速率、响应时长、token、积分分列 | 把积分折算成金额 |
| 增量、幂等、可重复刷新 | 修改任何客户端的数据文件 |

## 用量 MCP（serve 内置，只读）

`lens serve` 在 `http://127.0.0.1:8787/mcp` 挂 MCP Streamable HTTP 服务（仅绑回环，统一校验 Host / Origin / Sec-Fetch-Site，并要求每 boot 随机 Bearer token）。工具面只有两个只读工具：`usage_report`（按项目 / 模型 / 编辑器 / 时间段汇总 token、成本、时延）与 `usage_query`（下钻到单条请求明细）。两者与 `/api/report`、`/api/query`、CLI `report` / `query` 共用同一报表引擎，参数与数字同口径。

**编辑器接入（推荐 stdio 代理）**：

`lens mcp` 读取本机 `~/.lens/serve-auth.json`，在每次上游请求时注入 `Authorization: Bearer`；token 不进 URL、日志或导出文件。先运行 `lens serve`，再配置：

```json
{
  "mcpServers": {
    "lens-usage": {
      "command": "lens",
      "args": ["mcp", "--port", "8787"]
    }
  }
}
```

Claude Code（终端执行）：

```bash
claude mcp add lens-usage -- lens mcp --port 8787
```

高级用户也可直连 `/mcp`，但客户端必须从本机 `serve-auth.json` 读取当前 token 并放入 `Authorization: Bearer` 请求头；不要把 token 拼进 URL。服务重启后 token 自动轮换，旧 token 失效。

服务只读，不写任何客户端数据；数字带来源口径（recorded / estimated），跨来源 token 不相加。

## 文档

- [文档导航与权威矩阵](docs/README.md)
- [领域术语](CONTEXT.md)
- [架构决策记录](docs/adr/)
- [跨智能体 Token 用量统计：分析报告](docs/01-token-usage-analysis.md)
- [第四阶段排期](docs/11-phase4-schedule.md)
- [下一迭代：可靠性收尾](docs/13-reliability-wrap-up-roadmap.md)
- [积分账单、账号额度与签到路线](docs/12-credit-ledger-account-roadmap.md)

## 开发

- 运行环境：Node.js **≥22.15**（推荐 24.x），使用内置 `node:sqlite` 与 `zlib.zstd*`（dsh 源需要）；采集器零第三方运行时依赖，Electron 仅作界面开发依赖（`npm install` 安装）。
- 初始化数据库：`node src/cli.mjs init`
- 采集 WorkBuddy（只读日志，增量幂等）：`node src/cli.mjs ingest --source workbuddy`
- 采集 ZCode（只读数据库，水位增量）：`node src/cli.mjs ingest --source zcode`
- 采集 Qoder CN（只读 JSONL，估算 + 校准）：`node src/cli.mjs ingest --source qoder`
- 采集 Qoder CN 新版轮次实扣积分（只读本地 SQLite）：`node src/cli.mjs ingest --source qoder-credits`
- 采集小浣熊（只读会话 JSONL，真实 token + 近似时序）：`node src/cli.mjs ingest --source raccoon`
- 采集 dsh（只读多帧 zstd 会话，真实 token + 缓存 + 成本）：`node src/cli.mjs ingest --source dsh`
- 采集 CodeBuddy（只读 IDE 扩展日志，真实 token + 积分 + step 时长）：`node src/cli.mjs ingest --source codebuddy`
- 采集 MiniMax Code（只读 MCode 会话 JSONL，真实 token + 缓存分列）：`node src/cli.mjs ingest --source minimax`
- 采集华为码道（只读会话 JSONL，真实 token + 缓存/推理子集）：`node src/cli.mjs ingest --source codearts`
- 采集美团妙手（只读多库 SQLite，真实 token + 缓存 + 请求时长）：`node src/cli.mjs ingest --source miaoshou`
- 采集 Step Code（只读会话 JSONL，真实 token + 缓存/推理子集）：`node src/cli.mjs ingest --source stepcode`
- 采集 fixture（合成验收源）：`node src/cli.mjs ingest --source fixture`
- 查询：`node src/cli.mjs query --range 7d --json`
- 报表：`node src/cli.mjs report source --json`（kind 可选 hourly/daily/weekly/monthly/source/model/project/session/agent/reconcile/latency）
- 按项目 / 按会话：`node src/cli.mjs report project --json`、`node src/cli.mjs report session --json`（项目键已跨源归一化；会话带可读标签与活动窗口）
- 时延报表：`node src/cli.mjs report latency --json`（首字/速率/时长均值与 P50/P90、缓存命中率）
- Markdown 报表：`node src/cli.mjs report daily --range 7d --format md`
- 下钻明细：`node src/cli.mjs query --session <id> --rows --json`
- 状态：`node src/cli.mjs status`
- 备份（一致快照 + 保留策略）：`npm run backup`，列表 `node src/cli.mjs backup --list`
- 实时层（常驻采集器 + 本地 HTTP/SSE，默认端口 8787）：`node src/cli.mjs serve`
- 分析 API（serve 自带，只读）：`/api/report?kind=source&range=7d`、`/api/query?source=zcode&rows=1`、`/api/dimensions`
- 本机报表页（serve 自带，浏览器打开即看；来源 / 模型 / 项目 / 成本四张表，5 秒自动刷新）：`http://127.0.0.1:8787/report`
- 桌面（先启动 serve，再开界面；主窗口 + 悬浮框）：`npm run desktop`
- 测试：`npm test`
- 第 9.7 节缺口验证：Windows 双进程 `npm run verify:concurrency`；性能基线 `npm run verify:performance`；短时 soak `npm run verify:soak -- --seconds 15`（不冒充 24 小时长跑）；完整依赖树审计 `npm run verify:dependencies`；真实 Electron 2× DPI `LENS_UI_SCALE=2 npm run verify:ui`
- M0 验收：`npm run verify:m0`
- M1 验收（真实日志只读对账 + 临时副本增量/坏行/轮转）：`npm run verify:m1`
- M2 验收（真实库只读独立复算对账 + 轮级交叉校验）：`npm run verify:m2`
- M3 验收（与 token-panel 索引同口径对账 + 时序/增量/重建）：`npm run verify:m3`
- M5 验收（SSE 计时 / 断线补发 / 聚合对账 / 重启恢复 / 单源隔离）：`npm run verify:m5`
- M6 验收（Electron 启动 / 窗口属性 / 自启默认关 / 无正文 / 进程分离；视觉项手工）：`npm run verify:m6`
- M7 验收（来源求和 / 口径标签 / 分位数与缓存命中率独立复算 / 对账 / 下钻 / JSON 字段稳定）：`npm run verify:m7`
- M8 验收（API 与 CLI/SQL 三方一致 / 时间求和 / 下钻 / 口径保留 / 主窗口 live 连接）：`npm run verify:m8`
- M9 验收（真实源只读对账 / 逐条 token 一致 / 中断步报告 / 增量幂等 / 坏行 / 轮转 / 半行重试）：`npm run verify:m9`
- M10 验收（快照自包含与 integrity / 聚合一致 / 保留策略 / 同秒不覆盖 / WAL 陷阱对照 / 缺库报错）：`npm run verify:m10`
- M11 验收（多帧解压对账 / 口径映射 / 中断步 / 增量帧 / torn 帧 / 轮转）：`npm run verify:m11`
- 配置：复制 `lens.config.example.json` 为 `lens.config.json` 做本地覆盖（已被忽略）。数据库默认在 `~/.lens/lens.db`，可用 `LENS_HOME` 或 `--db` 覆盖。

## 约定

- 所有数据留在本机，不上传。
- 对各客户端的数据文件只读，不修改、不迁移。
- 中心库默认只存用量与标识，不复制会话正文；悬浮框只显示数字。
- 统计数字标注实测日期与口径，估算值不冒充真实计费值。
- 实时口径是“请求结束后的秒级更新”，不是逐 token 流式。
- 开机自启默认关闭，由设置开关控制；只用当前用户启动项，不写系统级服务。
