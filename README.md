<div align="center">

# lens

**把散落在各个 AI 编辑器里的用量，收拢成本机的一张账。**

实时看到刚才那次请求花了多少 token、首字多快、输出多快；事后按时间、来源、模型、项目、会话任意切片。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/installer-Windows%20x64-lightgrey.svg)](https://github.com/XueQiang666/lens/releases)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-brightgreen.svg)](.nvmrc)

当前发布：**0.1.198**

[下载安装包](https://github.com/XueQiang666/lens/releases) · [文档导航](docs/README.md) · [领域术语](CONTEXT.md) · [变更日志](CHANGELOG.md)

</div>

![总览](docs/screenshots/overview.png)

---

## 这是什么

你在 WorkBuddy、Qoder、DSH、CodeBuddy、小浣熊、ZCode 之间来回切换，每家的用量都只躺在自己的日志里。lens 做三件事：

1. **只读采集**——读各客户端本地写下的日志、SQLite 与 JSONL，不修改、不迁移、不上传。
2. **统一口径**——把 token、缓存、积分、时延拆开记，标清哪些是服务端实测、哪些是估算，跨来源不硬加。
3. **本机呈现**——Electron 主界面 11 个视图 + 常驻悬浮框 + 只读 MCP，让编辑器里的 agent 自己查用量。

全部数据留在本机 `~/.lens/lens.db`。没有账号，没有云端。

## 界面

主界面分三组：观测（总览 / 时间 / 复盘 / 项目档案）、分析（分布 / 成本 / 账单 / 积分 / 质量）、数据（采集器 / 实时）。筛选一改即查询，行点进去下钻到请求级明细。

<table>
<tr>
<td width="50%"><img src="docs/screenshots/time.png" alt="时间"></td>
<td width="50%"><img src="docs/screenshots/distribution.png" alt="分布"></td>
</tr>
<tr>
<td align="center"><sub>时间：按日趋势、分册明细、热力</sub></td>
<td align="center"><sub>分布：按编辑器 / 模型 / 角色 / 项目切片</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/cost.png" alt="成本"></td>
<td width="50%"><img src="docs/screenshots/credits.png" alt="积分"></td>
</tr>
<tr>
<td align="center"><sub>成本：按价目表估算金额，未定价模型单列</sub></td>
<td align="center"><sub>积分：按积分单位分列的真实流水，不折算金额</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/collectors.png" alt="采集器"></td>
<td width="50%"><img src="docs/screenshots/quality.png" alt="质量"></td>
</tr>
<tr>
<td align="center"><sub>采集器：每个源的健康、增量、最后事件</sub></td>
<td align="center"><sub>质量：状态 × 编辑器矩阵、截断与错误归因</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/projects.png" alt="项目档案"></td>
<td width="50%"><img src="docs/screenshots/recap.png" alt="复盘"></td>
</tr>
<tr>
<td align="center"><sub>项目档案：用量、成本、复盘、待办同一个窗口</sub></td>
<td align="center"><sub>复盘：只留结构事实与待办引文，不存正文</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/live.png" alt="实时"></td>
</tr>
<tr>
<td colspan="2" align="center"><sub>实时：今日累计与最近活跃会话，请求结束后秒级刷新</sub></td>
</tr>
</table>

<p align="center">
<img src="docs/screenshots/float.png" alt="悬浮框" width="300">
<br>
<sub>悬浮框：常驻置顶，可点击穿透，只显示数字</sub>
</p>

> 截图来自合成数据（虚构项目名、随机 token 量），不含任何真实用户数据。

## 支持的数据源

19 个适配器，默认开启 17 个（`fixture` 是合成验收源，`doubaowork` 需手动打开）。

| 来源 | 精度 | 读什么 |
|---|---|---|
| **WorkBuddy**（国内 / 国际） | 字段最全 | `~/.workbuddy/logs/**/*.log`、`~/.workbuddy-ai/logs/**/*.log`；`qua.end` 行含 TTFT、总时长、输入/输出 token；`credit consumed` 按 `messageId` 对齐实扣积分 |
| **ZCode** | 精确 | `~/.zcode/cli/db/db.sqlite` 的 `model_usage`，含首 token 时间、四类 token、错误与子代理 |
| **Qoder CN** | token 估算 + 实扣积分 | 旧版会话 JSONL 的 `usage.credits` 是真实积分；0.5.12+ 改读本地 `main.sqlite` 的 `turn_credits`，按轮记实扣 |
| **Qoder Desktop** | 同上 | `~/.qoder/projects/**` 的会话 JSONL |
| **小浣熊**（office-raccoon） | token 精确、时序近似 | `~/.office-raccoon/agent/sessions/**/session.jsonl` 的服务端真实计数；首字/时长由流式片段推导 |
| **dsh**（DeepSeek Harness） | 字段最全 | `~/.dsh/sessions/**/session.v4.jsonl.zstd` 多帧 zstd，逐帧解压；请求级 `usage` 含 cacheRead/cacheWrite |
| **CodeBuddy** | token 精确 + 真实积分 | `~/.codebuddy/projects/<目录>/<会话>.jsonl`（3.10 起的会话流水，含 `credit` / `ttft` / `duration`）；旧版从 `%LOCALAPPDATA%\CodeBuddyExtension\Logs\...` 的 `notifyStepEnd` 行读，两套布局共用同一个解析器与游标 |
| **MiniMax Code** | token 精确 | `<数据根>/.minimax/v2/sessions/**/messages.jsonl`（应用搬过数据根，记录过的都扫）；`input` 不含缓存，入库时折算 |
| **华为码道**（CodeArts） | token 精确 | `~/.codearts/kernel/sessions/**/history.jsonl`；`prompt_tokens` 含缓存、`reasoning_tokens` 是输出子集 |
| **美团妙手**（Miaoshou） | token 精确 + 请求时长 | `%APPDATA%\catpaw-moon\conversation-appserver-v3\conversation-*.db` 的 `model_usage` |
| **Step Code** | token 精确 | `~/.stepcode/agent/sessions/**/*.jsonl`；工作区来自会话头 `cwd` |
| **Claude Code** | token 精确 | `~/.claude/projects/**/*.jsonl` 的 assistant 记录；同一 `message.id` 的分块记录只计一次，`isSidechain` 归到子代理；时序无锚点，标 unknown |
| **Pi** | token 精确 | `~/.pi/agent/sessions/**/*.jsonl` 的 assistant 消息与 `usage` / `compaction` / `branch_summary` / 嵌套工具用量；`input` 不含缓存，入库时折算；工作区来自会话头 `cwd`；时序无锚点，标 unknown |
| **Pi Desktop** | token 精确 | `~/.pi-desktop/pi.sqlite` 的 `turns.usage_json` 逐 operation（缺 operations 时回退轮汇总列）；运行中的轮次等结束后再采；工作区经 `sessions`/`projects` 关联 |
| **Codex** | token 精确、时序近似 | `~/.codex/sessions/**/rollout-*.jsonl` 与 `~/.codex/archived_sessions/*.jsonl` 的逐调用 `token_usage_record`；模型取自 `turn_context`，首字/时长由 `task_started` 锚点推导；不采累计型 `token_count` |
| **豆包工作**（DoubaoWork） | 仅活动粗估 | 只做转录回放的会话级粗估，**不进**请求数、token、积分与账单；默认关闭 |

口径细节见 [分析报告 §6–§7](docs/01-token-usage-analysis.md) 与 [领域术语](CONTEXT.md)。任何 token、积分、金额都不跨来源直接相加。

暂不支持：Trae（会话库加密，日志无用量字段）、Qoder 国际版（本机暂无数据，留适配器位）。

## 快速开始

### 方式一：装安装包（推荐）

到 [Releases](https://github.com/XueQiang666/lens/releases) 下载 `Lens Setup x.y.z.exe`，装完从开始菜单启动。安装版自带 Node runtime，不需要另装环境。

首次启动会自动建库、拉起常驻采集服务，并在主窗口右侧给出采集器状态。

### 方式二：从源码跑

需要 **Node.js ≥ 22.16**（推荐 24.x，需内置 `node:sqlite`、`DatabaseSync.isTransaction` 与 `zlib.zstdDecompressSync`）。

```bash
git clone https://github.com/XueQiang666/lens.git
cd lens
npm install                 # 只装 Electron 等开发依赖；采集器零第三方运行时依赖
node src/cli.mjs init       # 建库，默认 ~/.lens/lens.db
node src/cli.mjs ingest     # 采一次，增量幂等
```

界面分两块，**必须先起常驻采集服务**（界面只连它，不自己采集）：

```bash
# 终端 1
node src/cli.mjs serve      # 默认 127.0.0.1:8787

# 终端 2
npm run desktop             # 主窗口 + 悬浮框
```

想换数据目录：`LENS_HOME=/your/path`（PowerShell 用 `$env:LENS_HOME="..."`）。

### 只用命令行

```bash
node src/cli.mjs report daily --range 7d      # 按天
node src/cli.mjs report source --range 7d     # 按来源
node src/cli.mjs report latency               # 时延与缓存命中率
node src/cli.mjs recap --days 7               # 采集入库 + 工作骨架
node src/cli.mjs status                       # 各源条数、游标、最近采集记录
```

## 数据在哪、怎么备份

三层要分清：

| 层 | 位置 | 说明 |
|---|---|---|
| **中心库（唯一真相源）** | `~/.lens/lens.db`（`LENS_HOME` 可改） | 采集结果的副本；界面、报表、API 全从它算。源文件被清理也不影响已入库历史 |
| 项目仓库 | 本目录 | **只有代码**；`*.db` / `data/` / `.lens/` 已忽略。换机器 clone 是空库，需重新采集 |
| 编辑器源 | 各客户端自己的日志与库 | **只读**，仅在采集时读增量 |

所以：**源被清掉，历史还在；库被删掉，历史全丢。** `~/.lens/` 是该备份的单位。

备份用事务快照，**不要直接复制主库文件**——WAL 模式下已提交数据可能还在 `lens.db-wal`，复制会得到空库或撕裂库：

```bash
npm run backup                                # 落到 ~/.lens/backups，默认保留 7 份
node src/cli.mjs backup --keep 30
node src/cli.mjs backup --list
node src/cli.mjs backup restore --from <file> --dry-run   # 先体检
node src/cli.mjs backup restore --from <file> --apply     # 确认后再换
```

`--apply` 会拒绝在线 serve 或写锁，自动留 `lens-pre-restore-*` 安全快照，替换后复核 integrity、事件数与关键聚合。真实演练记录见 [docs/restore-drill.md](docs/restore-drill.md)。

### 跨机备份与合并（M57–M59、M62）

同一份 `~/.lens/` 要跨机器对齐，走**加密信封 + 事实分片**，不做整库合并。手工分片可单独用 `backup export/import`；日常多机同步直接走 `backup sync`（见下一节「云端备份」），一次完成拉取对端分片 → 合并 → 导出并推送本机分片：

```bash
# 1) 加密：明文快照或分片只有加过密才离开本机
node src/cli.mjs backup seal --in <snapshot.db> --out lens.enc --passphrase-file <pass.txt>
node src/cli.mjs backup verify --in lens.enc --passphrase-file <pass.txt> --expect <sha256>
node src/cli.mjs backup unseal --in lens.enc --out <restored.db> --passphrase-file <pass.txt>

# 2) 导出本机事实分片（首次会自动在 lens.config.json 生成 device.id）
node src/cli.mjs backup export --out lens-shard.db --since full
node src/cli.mjs backup export --out lens-shard.db --since auto    # 增量：只发上次水位之后

# 3) 在另一台机器合并（幂等；同键不同内容记为冲突并留痕，不改本机行）
node src/cli.mjs backup import --from lens-shard.db --dry-run
node src/cli.mjs backup import --from lens-shard.db
node src/cli.mjs backup devices                                 # 看各设备的导入/导出水位
```

要点：

- **口令不进 argv**（进程列表会留痕），走 `--passphrase-file` 或 `LENS_BACKUP_PASSPHRASE`；解密失败会删掉半截明文，不会留残片。
- **分片只带事实**：`usage_event` / `credit_event` / `activity_session` 与维度、recap 结构；`source_state`（本机游标）、`model_price` / `calibration`（本机口径）、`credit_account*`（凭据相关）**永不随分片迁移**。分片若夹带这些表，导入只报告、不合并。
- **合并是增量的**：`UNIQUE(source, event_id)` 兜底跨机重复事件；同键内容不同时本机行保留、对端载荷写入 `merge_conflict` 供人工核对。导入前后本机事件数只增不减。
- **设备身份**：本机采集行记 `device_id='local'`，导出时映射成 `lens.config.json` 的 `device.id`，因此 `local` 永远不会与某台机器的 id 撞车。
- **自动互并（M62）**：`backup sync` 与桌面自动同步会在推送快照后继续：拉取 `shards/<其他设备>/*.db.enc` 并逐个解密导入（已处理水位记在 `merge_state` 的 `import:<device>`），再导出本机增量分片、加密写到 `shards/<本机设备>/` 并 push。导出水位只在 push 成功后落盘；`--force-with-lease` 遇到对端抢推时重新拉取最新状态并重试（最多 3 次）。同一 staging 目录用文件锁互斥，避免桌面定时器与任务计划并发。对端每 24 小时至少发布一份全量分片（`fullEveryMinutes`），用来补齐因保留份数被剪掉（`backup.offsite.shardsKeep`，默认 14）的增量缺口；发现缺口会在报告的 `gaps` 中明示。
- **滚动单提交（只同步最新状态）**：远端分支始终只有一个提交，内容是当前最新的快照与分片文件；每次同步只上传新增的密文，旧版本不再随历史堆积或重传。`backup.offsite.keep` 控制每台设备保留几份快照（默认 4；设为 1 就是只留最新一份），`shardsKeep` 控制分片份数；`manifest.jsonl` 仍保留完整发布记录，本地旧对象会在推送成功后自动清理。
- 完整口径、里程碑与门控见 [docs/15-backup-sync-share-roadmap.md](docs/15-backup-sync-share-roadmap.md)。

想验证这条链路在本机是否真的可用，跑一次真机演练（只读快照 + 临时目录，不写真实库、不停 serve）：

```bash
npm run verify:restore-drill-offsite
```

实测记录见 [docs/restore-drill.md](docs/restore-drill.md)「G4 外送通道恢复演练」。

### 云端备份（M61 / M62）

`backup sync` 把「事务快照 → AES-256-GCM 加密 → git 提交 → push」和「拉取对端分片 → 合并 → 导出本机分片 → 加密推送」串成一条命令，推到**私有仓**。Gitee、GitHub 或任意 HTTPS/SSH 远端都行；明文 `.db` 永远进不了仓库，多条机器指向同一私有仓即自动互为增量合并。

```bash
# 首次：指定私有仓并同步（repo / branch / keep 会写回 lens.config.json 的 backup.offsite）
node src/cli.mjs backup sync --repo git@gitee.com:you/lens-data-private.git --passphrase-file ~/.lens/pass.txt

# 之后：一条命令
node src/cli.mjs backup sync --passphrase-file ~/.lens/pass.txt

# 查看远端状态；换机后拉取快照
node src/cli.mjs backup remote
node src/cli.mjs backup pull --repo git@gitee.com:you/lens-data-private.git --staging ~/.lens/offsite

# 设置自动同步节奏（桌面客户端按此推送；off 关闭）
node src/cli.mjs backup sync --interval 30m --passphrase-file ~/.lens/pass.txt
```

恢复时先解密、再走现有 restore 通道：

```bash
node src/cli.mjs backup unseal --in ~/.lens/offsite/snapshots/<device>/<name>.db.enc \
  --out restored.db --passphrase-file ~/.lens/pass.txt --expect <sha256>
node src/cli.mjs backup restore --from restored.db --apply
```

要点：

- **客户端入口**：数据页 →「云端备份」面板，可保存私有仓 / 分支 / 保留份数 / 口令文件与「自动同步」节奏（关闭 / 5 分钟 / 15 分钟 / 30 分钟 / 1 小时 / 1 天），一键同步、拉取远端快照，并把快照解密到本地备份目录后走恢复向导。
- **口令**：面板「新口令」填一次并保存，就会写入「口令文件」指向的路径（留空默认 `~/.lens/pass.txt`，至少 12 位），不用手工建文件；文件已存在时不覆盖，换口令要自己先删或改文件。
- **自动同步**：节奏存 `backup.offsite.intervalMinutes`，由桌面客户端在后台计时推送（关闭客户端即暂停，重开按配置恢复）；每次跑完再排下一次，手动同步进行中到点则跳过。CLI 侧用 `backup sync --interval 30m` 写入同一配置，`backup remote` 会回报当前节奏。
- 仓库里只有 `snapshots/<device>/*.db.enc`、`shards/<device>/*.db.enc`、`manifest.jsonl`（时间 / 字节 / 明文 SHA-256 / 行数，不含数据）和 `.gitignore`；提交前会检查索引，发现明文库直接拒绝。
- 远端默认留最近 **4** 份快照（`--keep` 或 `backup.offsite.keep`）与 **14** 份分片（`backup.offsite.shardsKeep`），旧密文删除，本地 `~/.lens/backups` 的 7 份不受影响。
- 同步结果里的 `merge` 字段报告本轮合并：`pulled.imported`（各对端分片的 `inserted` / `duplicates` / `conflicts`）、`pulled.gaps`（缺口，等待对端全量分片补齐）、`pushed.envelope` 与 `pushed.full`；桌面「云端备份」面板会直接显示合并份数、新增行与冲突数。
- 凭据归 git：HTTPS 用 `git credential`（Windows 可用 Git Credential Manager），SSH 用本机密钥；本工具不读取、不落盘、不打印任何 token。
- **口令丢失 = 数据永久不可解**，`pass.txt` 请用密码管理器或另一台设备单独保存。
- 不装客户端、只用命令行的机器没有常驻进程：写一次 `--interval` 后交给系统任务计划（Windows 任务计划程序 / cron）执行 `backup sync` 即可。
- 完整口径与验收见 [docs/15-backup-sync-share-roadmap.md](docs/15-backup-sync-share-roadmap.md)。

## 用量 MCP

`lens serve` 在 `http://127.0.0.1:8787/mcp` 挂一个 MCP Streamable HTTP 服务（仅回环，校验 Host / Origin / Sec-Fetch-Site，并要求每次启动随机生成的 Bearer token）。工具面只有两个只读工具：`usage_report`（按项目 / 模型 / 编辑器 / 时间段汇总）与 `usage_query`（下钻单条请求）。两者与 `/api/report`、CLI `report` / `query` 共用同一报表引擎，数字同口径。

推荐用 stdio 代理接入，token 不进 URL、日志或导出文件：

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

Claude Code 一行搞定：

```bash
claude mcp add lens-usage -- lens mcp --port 8787
```

先运行 `lens serve`；服务重启后 token 自动轮换。直连 `/mcp` 也可以，但客户端必须自己从 `~/.lens/serve-auth.json` 读 token 放进 `Authorization: Bearer`。

## 设计上的几条硬线

- **只读**：对各客户端的数据文件不写入、不迁移、不删除。
- **不存正文**：中心库只存用量与标识；复盘只保留消息数、工具调用、改动文件与待办短引文。
- **口径不混**：`recorded` / `estimated` / `mixed` 与 `exact` / `approx` / `unknown` 显式标注；估算值不冒充真实计费。
- **积分不折钱**：积分是厂商自己的单位，按积分单位分列，不换算成金额，也不与 token 合并。
- **零运行时依赖**：除 MCP SDK 外，采集与报表只用 Node 内置模块。
- **实时是“请求结束后秒级更新”**，不是逐 token 流式（那需要拦截网络，不在范围内）。

## 开发

```bash
npm test                 # 单元测试（当前 1077 项）
npm run gate:fast        # 快速门禁：测试 + 发布一致性 + 主要验收（跳过 Electron 长跑）
npm run gate             # 完整门禁
npm run dist             # 打 NSIS 安装包到 dist/
```

验收脚本按里程碑编号（`npm run verify:m9`、`verify:m18` 等），每个都对应一份可复算的证据。新增来源适配器的约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

| 入口 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | 文档导航与权威矩阵 |
| [CONTEXT.md](CONTEXT.md) | 领域术语的唯一语义来源 |
| [docs/adr/](docs/adr/) | 架构决策记录 |
| [docs/01-token-usage-analysis.md](docs/01-token-usage-analysis.md) | 跨智能体 token 用量分析报告 |
| [docs/12-credit-ledger-account-roadmap.md](docs/12-credit-ledger-account-roadmap.md) | 积分账单与账号额度路线 |
| [CHANGELOG.md](CHANGELOG.md) | 变更日志 |

## 参与

欢迎 Issue 与 PR，先读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。安全问题请**不要**开公开 issue，按 [SECURITY.md](SECURITY.md) 走私密报告。

## 许可证

[MIT](LICENSE) © 2026 mio

第三方组件与字体许可见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)（ECharts 为 Apache-2.0，JetBrains Mono 与 Space Grotesk 为 OFL-1.1，图表库与字体均本地内置，不走 CDN）。
