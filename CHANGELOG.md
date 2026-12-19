# Changelog

## 0.1.198 — 2026-12-20

独立的首次安装引导窗口；首次启动不再隐藏主界面；卸载与升级前自动停止后台采集服务。

### 新增

- **独立首启引导窗口**：首次启动（`desktop-settings.json` 未标记 `onboardingDone: true`）时先打开独立的引导窗口，不再把引导卡藏在默认不显示的主界面里。流程为 5 步：欢迎与隐私说明 → 采集来源开关（复用 `/api/collectors`）→ 首次导入实时进度与来源明细 → 偏好设置（开机自启、启动时显示主界面、更新检查）→ 完成摘要。完成或跳过后自动创建悬浮框并显示主界面；首启默认勾选「启动时显示主界面」，之后启动即打开主界面。引导页使用独立最小权限 preload，采集服务未响应时自动重试。
- **真机验收脚本**：新增 `scripts/verify-onboarding.mjs`（`npm run verify:onboarding`），用真实 Electron + 临时主目录走完 5 步、采集器开关与来源级导入进度并核对完成落盘，13 项全部通过。

### 修复

- **首次启动不显示主界面**：未完成首启引导时冷启动显示引导窗口；引导完成后调用 `showMainWindow()` 露出主界面并同时创建悬浮框；正常启动仍遵循 `openMainOnStart` 设置。
- **卸载后采集服务仍在运行**：新增 NSIS 钩子 `desktop/installer.nsh`（接入 `build.nsis.include`），在 `customUnInstall` 与 `customInstall` 中结束安装目录下的 `Lens.exe` 与 detached `cli.mjs serve` 进程（含 `LENS_NODE` 宿主），并清理 Electron 写入的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 自启项。
- **云端同步失败提示保留真实错误**：后台子进程非零退出时不再只截取 stderr 最后 3 行（此前只会看到 `at cli.mjs:1513:1 | at ModuleJob.run | ...` 这类堆栈尾部），改为保留首行错误消息与抛出位置，并把完整 stderr 追加到 `~/.lens/offsite-sync.log` 便于排查。

## 0.1.197 — 2026-12-20

首次启动引导与导入进度；桌面云端同步改为后台子进程执行，同时把快照仓改为只同步最新状态的滚动单提交。

### 新增

- **首启引导与首次导入进度**：首次安装不再只显示静态空状态卡，而是按「启动本机服务 → 首次导入 → 完成 / 等待来源」四态推进。导入中展示来源级进度（已处理/总来源、分段进度条、当前来源、各来源状态与已读字节/已入库条数），支持「后台导入」收起为顶部细条并随时展开；完成后展示导入摘要、需处理来源与「开机自启」「自动备份」两张首次提示卡；无日志时列出启用来源状态与可一键启用的停用来源。「开始使用」后本次会话不再出现。
- **采集器来源级瞬时进度**：`collector.status.progress` 在每轮采集进行中暴露 `startedAt / sourcesTotal / sourcesDone / currentSource / rowsNew / bytesRead / completed[]`，仅存内存、不写库，轮次结束即清空为 `null`；新增 `test/collector-progress.test.mjs`、`test/onboarding.test.mjs`，并更新 `scripts/verify-ui.mjs` 的引导卡断言。

### 修复

- **桌面端「立即同步到云端」卡死无响应**：快照、加密与 `git push` 原先在 Electron 主进程里同步执行，远端积压提交上传期间整个窗口冻结。现改为由主进程拉起子进程执行 `backup sync --json`（口令经子进程环境变量传递，不进 argv），主进程异步等待结果，界面保持响应；同步进行中按钮与自动同步共用同一把互斥标志。新增 `desktop/offsite-run.mjs` 与 `test/offsite-run.test.mjs` 4 项单测。
- **同步只传最新状态（滚动单提交）**：远端分支改为始终只有一个滚动提交，同步时先合并远端最新状态（保留本机设备目录与 manifest 记录）再重建根提交，并用 `--force-with-lease` 安全推送、冲突自动重试；保留份数仍由 `backup.offsite.keep` / `shardsKeep` 控制（`keep=1` 即只留最新一份），`manifest.jsonl` 保留完整发布记录，推送成功后自动清理本地旧对象，不再重传积压的历史版本。新增 `test/offsite-sync.test.mjs` 滚动提交回归；`verify:m61` 的 M61-5 改为校验最新提交与快照文件存在。

## 0.1.196 — 2026-12-19

多主机分片自动同步（M62）：两台机器指向同一私有仓即自动互为增量合并；同时包含 Pi 与 Pi Desktop 采集器。

### 新增

- **多机分片自动同步（M62）**：`backup sync` 与桌面「云端备份」自动同步现在一次完成「拉取对端分片 → 解密合并 → 导出本机分片 → 加密推送」：仓库新增 `shards/<device>/*.db.enc`（`backup.offsite.shardsKeep` 默认保留 14 份），每设备至少每 24 小时发一份全量分片用于补齐被剪枝的增量缺口；导出水位在 push 成功后才落盘，push 被对端抢先时自动 rebase 重试；同一 staging 目录加文件锁防止桌面定时器与任务计划并发。`backup remote` 列出分片，同步输出含 `merge` 报告（合并份数 / 新增行 / 冲突 / 缺口），桌面面板显示合并摘要。新增 `test/shard-sync.test.mjs`、`scripts/verify-m62.mjs`（`npm run verify:m62`）。
- **修复**：`importShard` 合并事件表时不再带入源机自增 `id`，避免跨机导入与本机行 `id` 碰撞被静默丢弃；插入计数按实际变更数统计。补回归测试。
- **Pi 采集器**：读取 `~/.pi/agent/sessions/**/*.jsonl` 的会话树，采集 assistant 消息、`usage` 条目、`compaction` / `branch_summary` 摘要请求与嵌套工具用量；`input` 不含缓存，按项目口径折算进 `input_tokens`，`reasoning` 只展示不重计；工作区取会话头 `cwd`，时序无锚点标 `unknown`。默认开启，源 id `pi`。
- **Pi Desktop 采集器**：读取 `~/.pi-desktop/pi.sqlite` 的 `turns` 表，把 `usage_json.operations[]` 每条 operation 记为一条用量事件，缺 operations 时回退轮汇总列；运行中轮次等结束后再采，零 token 中止轮跳过；单 operation 轮给实测时长（`exact`），多 operation 轮以轮结束时间作近似（`approx`）；项目归属经 `sessions`/`projects` 关联，缺表只降级归属不丢用量。按 `ended_at` 水位增量并用 SQLite 身份识别重建。默认开启，源 id `pi-desktop`。
- README 中英文源表、`docs/01` 源盘点与口径、示例配置与仪表盘来源名同步；新增 `test/pi.test.mjs`、`test/pi-desktop.test.mjs`，Pi 接入 A16 文件适配器契约矩阵（9 个文件场景）。真机隔离库对账 Pi Desktop 249 条请求与独立直读一致、二次采集新增 0。

## 0.1.195 — 2026-12-13

云端备份的口令可以在面板里直接填，不必先手工建口令文件。

- **口令录入**：「云端备份」面板新增「新口令」输入框。点「保存设置」时主进程把口令写进「口令文件」指向的路径（留空则用默认 `~/.lens/pass.txt`，目录不存在会自动创建），随后清空输入框、把实际路径回填到面板。口令仍不进配置、不进日志、不回显。
- **不覆盖**：目标文件已存在时保存直接失败（`offsite_passphrase_exists`），因为换口令会让已推送的快照永久解不开；更换口令仍是「手动编辑或删除文件」这个显式动作。
- **落盘前校验**：少于 12 个字符在写文件之前就被拒绝（`offsite_passphrase_too_short`），不会留下半截文件或空目录。
- **测试**：`test/offsite.test.mjs` 增 1 项（自动建文件、拒绝覆盖、短口令不落盘）；真机在面板里录入口令验证了「写入 → 回填路径 → 再次保存被拒」全流程。

## 0.1.194 — 2026-12-13

采集数据云端备份闭环（M61）：加密快照一键推私有仓，重装系统可恢复全量历史。

- **自动外送（M61）**：新增 `src/store/offsite-sync.mjs`，把「`runBackup` 事务快照 → `sealFile` AES-256-GCM 加密 → git 提交 → push」串成一条链路。CLI 新增 `backup sync|pull|remote`：
  - `backup sync --repo <url> [--branch main] [--staging DIR] [--keep N]`：生成快照、加密写入 staging 仓、提交并推送；首次执行把 `repo/branch/keep` 写回 `lens.config.json` 的 `backup.offsite`，之后一条 `backup sync` 即可。
  - `backup pull [--repo <url>] [--staging DIR]`：在新机器拉取远端已发布的加密快照（空 staging 自动初始化并检出远端分支）。
  - `backup remote`：查看远端、分支、最近提交、工作树状态与快照列表。
- **只提交密文**：仓库里只有 `snapshots/<device>/*.db.enc`、`manifest.jsonl`（时间/字节/明文 SHA-256/行数，不含数据）和 `.gitignore`；提交前检查索引，发现 `.db` / `.sqlite` 直接拒绝。staging 的 `.gitignore` 同时兜底排除 WAL/SHM。
- **远端保留策略**：默认保留最近 4 份（`backup.offsite.keep` 或 `--keep`），旧密文删除、manifest 追加保留发布历史；本地 `~/.lens/backups` 的保留策略不受影响。
- **凭据归 git**：HTTPS 走 credential helper，SSH 走本机密钥；本工具不读取、不落盘、不打印 token。非交互场景默认 `GIT_TERMINAL_PROMPT=0`，需要弹窗时显式设为 `1`。
- **客户端入口（M61）**：数据页新增「云端备份」面板——保存私有仓 / 分支 / 远端保留份数 / 口令文件，一键「立即同步到云端」「拉取远端快照」，并可把选中的远端快照解密到本地备份目录，随后走现有恢复向导。界面只传口令文件路径，主进程读取口令；口令不落盘、不回传渲染层。
- **自动同步**：面板新增「自动同步」下拉（关闭 / 每 5 分钟 / 15 分钟 / 30 分钟 / 1 小时 / 1 天），值存 `backup.offsite.intervalMinutes`（0=关闭）。计时器在桌面主进程里，用链式 `setTimeout` 实现——本次跑完才排下一次，慢推送不会堆叠；与「立即同步」共用同一条 `performOffsiteSync`，手动同步进行中到点的任务记为「跳过」而不是失败。推送结果通过 `offsite-auto-sync` 事件回送渲染层，状态行显示「已推送 / 失败」与下次时间，成功时顺带刷新恢复向导。CLI 侧 `backup sync|pull --interval <5|15|30|60|1440|30m|1h|1d|off>` 只写配置（供 `backup remote` 回报与桌面端下次启动装载），非法值直接报错而不是静默关闭。
- **git 身份兜底**：staging 仓归本工具所有，机器上没有任何 `user.email` 时（全新 Windows 很常见）自动写入 repo-local `lens@localhost` / `lens offsite sync`；否则无人值守推送会卡在 `unable to auto-detect email address`。用户已配置的 git 身份不受影响。
- **测试与验收**：`test/offsite-sync.test.mjs` 9 项（用本地裸仓库模拟远端：只提交密文、剪枝、拉取解密、状态、缺 repo 拒绝、manifest 容错，新增间隔解析、设置兜底、身份兜底）与 `scripts/verify-m61.mjs` 10 项端到端（发布→远端树校验→干净 staging 拉取→解密还原→状态→剪枝→错口令无残留→`--interval` 持久化 / 非法值拒绝 / `off` 关闭），`npm run verify:m61` 全绿。
- **边界**：客户端关闭后不做自动推送（重新打开按配置恢复）；CLI 不内置常驻守护进程，无人值守的机器仍可写 `--interval` 后交给系统任务计划。M60（脱敏共享与设备维度）仍未实施。

## 0.1.193 — 2026-12-12

备份外送与跨机合并落地：加密信封 + 事实分片，一次做完 M57–M59，M60 按砍线不实施。

- **加密外送（M57）**：新增 `src/store/offsite.mjs`，AES-256-GCM + scrypt（N=2¹⁵）的 `LENSBKP1` 信封（52 B 开销），流式读写；CLI 加 `backup seal|unseal|verify`。口令只走 `--passphrase-file` 或 `LENS_BACKUP_PASSPHRASE`，不进 argv；解密失败会删除半截明文，`verify` 比对明文 SHA-256 后自动清临时文件。
- **设备归属与分片导出（M58）**：迁移 v25 给 `usage_event` / `credit_event` / `activity_session` 加 `device_id TEXT NOT NULL DEFAULT 'local'`，并新增 `merge_state` / `merge_conflict` 两张合并台账。`backup export --out <shard.db> [--since auto|full] [--device id]` 用 `VACUUM INTO` 出一致副本后裁剪：只留事实表与维度/recap 结构，本机游标（`source_state`）、口径（`model_price` / `calibration`）、凭据相关表（`credit_account*`）一律不带走。首次导出会自动在 `lens.config.json` 生成 `device.id`，导出时把 `local` 映射为该 id。分片带 `content_sha256`（同数据两次导出一致）与 `shard_manifest`（设备、时间、水位、行数）。
- **分片合并与冲突报告（M59）**：`backup import --from <shard.db> [--dry-run]` 按表合并——事件表以 `UNIQUE(source, event_id)` 去重（跨机同事件只留一行），维度与 recap 结构取最新；同键不同内容计入 `conflicts` 且本机行不被覆盖，对端载荷落 `merge_conflict`；`recap_todo_state` 按 `(version, updated_at)` 取最新，审计全量追加。导入在单事务内，`--dry-run` 全量回滚，结束写 `merge_state` 水位；`backup devices` 可查各设备水线。
- **设计取舍（与原方案不同，均已注明）**：不重建事件表以扩唯一键——重建要连 8 个索引与 4 个积分触发器一起动，爆炸半径过大；冲突「保留双方」的可核对形态改为本机行保留 + 对端载荷入 `merge_conflict`；分片确定性按内容摘要判定（SQLite 文件头每次不同，文件 SHA 只用于分发校验）。
- **未做（按砍线）**：M60 报表 `--device` 维度与脱敏聚合导出不实施，原验收项留档，待跨机分享成为刚需时补 `verify:m60`。
- **测试与验收**：新增 `test/offsite.test.mjs`（5 项）、`test/shard.test.mjs`（7 项）、`test/migration-v25.test.mjs`（2 项，含 v24→v25 回放）；新增 `scripts/verify-m57|m58|m59.mjs` 并挂 `npm run verify:mNN`，三脚本全绿。全量 `npm test` 1135 项（1133 通过 / 2 跳过 / 0 失败）。`backup` 子命令表补齐新面，旧命令行为不变。
- **G4 真机恢复演练**：新增 `scripts/restore-drill-offsite.mjs`（`npm run verify:restore-drill-offsite`），对真实库做只读快照后走「加密 → 传输拷贝 → 校验 → 解密 → dry-run → apply → 独立 SQL 复算」全链路，11 项检查全绿；真实库 mtime 未变、serve 未中断、临时目录零残留。实测记录进 `docs/restore-drill.md`。**未覆盖**：真实 Gitee/GitHub 往返（本机 GitHub 被 hosts 屏蔽、Gitee 凭据未配），传输环节为同机目录拷贝，验的是字节不损坏而非网络与配额。

## 0.1.192 — 2026-12-11

接入 Claude Code：`~/.claude/projects/**/*.jsonl` 的会话用量进总览。

- **新增适配器**：读 assistant 记录的 `message.usage`（input / cache_creation / cache_read / output）。同一响应会被拆成 thinking/text/tool_use 多条记录、每条都带相同 `message.id` 与相同 usage，按 `message.id` 只计一次，否则整条响应翻数倍；跨块重复由唯一键兜底。
- **口径**：`input_tokens` 不含缓存，按 lens 约定折算 `input + cache_read + cache_creation`，缓存留在各自列；`output_tokens_details.thinking_tokens` 进推理列（output 的可见子集，不重复计入 total）；`isSidechain: true` 记 `agent_role=subagent`，角色维度可分开；transcript 没有首字/时长锚点，`timing_quality=unknown`，不造数。
- **默认开启**：`sources['claude-code'].projectsDir = ~/.claude/projects`；示例配置、README 中英文源表、仪表盘来源名同步；`docs/01` 的“留适配器位”改为已接入。
- **测试**：单测 10 项（分块去重、缓存口径、sidechain、坏行、id 回退、隐私）；A16 契约矩阵 9 个文件场景；CLI 冒烟 4 条记录塌成 2 行，缓存折算与 agent 维度正确。
- **真机对账**：开发中 `~/.claude/projects` 出现首个真实会话（286 行记录 / 67 条 assistant / 27 个请求），适配器与独立直读逐项一致（input 2,325,639 / cache 2,195,584 / output 25,562 / thinking 18,904），坏行 0；安装包内运行同样可采。

## 0.1.191 — 2026-12-11

接上 Codex：`~/.codex` 的会话流水终于进总览与积分页。

- **新增适配器**：读 `~/.codex/sessions/**/rollout-*.jsonl` 与 `~/.codex/archived_sessions/*.jsonl`，一次模型调用对应一条顶层 `token_usage_record`。事件键取 `response_id`，两个目录同一条记录入库塌成一行（`UNIQUE(source, event_id)`）。
- **口径**：`input_tokens` 不含缓存，入库按 lens 约定折算成 `input = input + cached + cache_write`，缓存留在各自列（同 dsh/stepcode）。`event_msg/token_count` 是同一批数字的累计形态，按 M4 规格**不采**，否则双计；更老的归档只有累计形态，表现为安静无用量，不记坏行。
- **模型与时序**：模型取最近 `turn_context.payload.model`（样例里 `token_usage_record` 本身不带模型）；首字 = `task_started.started_at` 到本轮首个 assistant 侧 `response_item` 的间隔，时长 = 距同轮上一条 usage 的间隔，`timing_quality=approx`。这些跨块状态（model、cwd、未结算 turn）进每文件 `parseState`，长会话跨多次读取不丢锚点。
- **默认开启**：`sources.codex.dataDir = ~/.codex`。0.1.151 删掉的占位源在本次以真实实现回归默认配置，示例配置与 README 源表同步。
- **测试**：`test/codex.test.mjs` 10 项（口径、忽略 token_count、ttft/时长、坏行、跨块续接、增量续接 cwd/model、双目录去重、老归档安静、隐私）；接入 A16 契约矩阵 9 个文件场景；`qoder.test.mjs` 里“默认配置不得出现 codex”的历史断言改为正向断言。
- **验收**：真机 `~/.codex` 25 个 rollout 文件、17 个会话、598 条请求、坏行 0；输入 / 缓存读 / 输出 / 推理与独立直读逐项一致（301,036,913 / 142,754,681 / 883,161 / 422,825），同游标二次读取新增 0、字节 0。

## 0.1.190 — 2026-12-11

修掉 0.1.189 装完仍拉不起采集服务：打包产物缺依赖，serve 一启动就退出。

- **根因**：`asarUnpack` 只解包了 `node_modules/@modelcontextprotocol/**`，没解包它的依赖。serve 用 `ELECTRON_RUN_AS_NODE`（纯 Node 语义）跑解包后的 `src/cli.mjs`，而纯 Node 读不了 asar，于是启动即 `ERR_MODULE_NOT_FOUND: Cannot find package 'zod'`，退出码 1。0.1.189 的 ensure 逻辑本身没问题，是我只从工作区代码验证了拉起、没验证打包产物里的 spawn——这次现场日志是硬证据。
- **修复**：`asarUnpack` 改为 `node_modules/**`——serve 要 import 的每个包都必须在归档之外，逐个补会打地鼠。
- **留痕**：detached serve 的 stdout/stderr 以前是 `'ignore'`，崩了什么都不留。现在追加写 `<数据目录>/serve.log`（默认 `~/.lens/serve.log`），父子进程各自持句柄，失败原因有据可查。
- **测试**：静态断言升级为“解包规则必须覆盖整个 `node_modules` 与 `package.json`”（原来只查 SDK 目录，正是漏检点）；新增“spawn 的日志 fd 落到指定文件”。`npm test` 1,077 项（1,075 通过 / 2 跳过）；`gate:fast` 全绿。
- **验收**：对打包目录（`win-unpacked`）用 `ELECTRON_RUN_AS_NODE` 实拉 serve，`/health` 返回 200；不再依赖“装完试试看”。

## 0.1.189 — 2026-12-11

开机自启把采集服务一起带起来：桌面壳启动时确保后台 `lens serve` 在监听。

- **根因**：登录项注册的只有桌面壳（`app.setLoginItemSettings({ openAtLogin })`），`app.whenReady()` 从不拉起 `cli.mjs serve`。开机后悬浮框与采集器页全部 `connect ECONNREFUSED 127.0.0.1:8787`，库里最后一条停在服务退出那一刻，直到有人手动点“重启后台服务”才恢复。0.1.184 那次“装完采集服务没一起启动”是同一个缺口的另一半，当时只修了 IPC 信任校验。
- **新增 `ensureServe`**：端口上已有健康的 `cli.mjs serve` 就原样不动（不重启、不丢游标）；没有就 detached 拉起并等 `/health`；端口上的进程被证明是自家 serve 但不再应答，才停掉换新的；被外部进程占用只报原因，绝不结束别人。
- **接线**：`app.whenReady()` 在单实例锁之后调用，与“重启后台服务”共用同一份启动参数（内置 runtime + `ELECTRON_RUN_AS_NODE` + 持久化的 `--db/--config` 携带参数）；结果以 `event: serve-ensure` 落桌面日志。冷启动不等健康探测，首帧照常出。
- **测试**：`test/serve-control.test.mjs` 新增 6 项（健康即返回且零 kill 零 spawn、缺席则拉起、外部占用拒绝动手、僵死则替换、端口非法先不碰进程、静态断言启动时序真的调用了 ensure）；摘掉“健康即返回”那条早退，健康用例即红。
- **验证**：`npm test` 1,076 项（1,074 通过 / 2 跳过）；`gate:fast` 除 `verify:qoder-v01` 外全绿——该项是拿真机 Qoder 流水与真库对账的实时审计，采集停摆期间源比库多 3 轮（库中最后一条 `2026-12-10T17:24:43Z` 正是 serve 退出时刻），服务恢复后自然转绿。

## 0.1.188 — 2026-12-11

MiniMax Code 换了数据目录也能继续采：跟随应用自己记录的数据父目录，多根一起扫。

- **根因**：MiniMax Code 把运行数据搬到别处后，只往新父目录写；lens 仍只读 `~/.minimax/v2/sessions`，于是界面看起来“采不到了”——旧根最后一条停在迁移那天，当天的会话其实在 `<新父目录>/.minimax/v2/sessions`。
- **发现数据根**：读取 `%APPDATA%/MiniMax/minimax-agent-cn-config.json` 里的 `config.localRuntimeDataParentDir` 与 `config.localRuntimePreviousDataParentDirs`（当前与迁移前的父目录都算），每个父目录都扫。读不到配置就退回单根，不报错。
- **游标不破**：主根保持历史 relPath，别的根加数据父目录前缀，历史游标键与 `raw_ref` 都不变；每根各有自己的 offset/anchor。
- **重叠不双计**：MiniMax 搬目录是复制，同一条记录在两根各存一份（本机 3,824 条唯一请求里 3,253 条重复）。`event_id` 取源 `message_id` 与路径无关，入库塌成一行，重复半段计入 `duplicates`。
- **隔离**：显式配置 `sessionsDir` 就只读那一个目录，不再跟随应用记录的数据父目录——把 lens 指向会话副本做验证时不会顺带把真机会话读进库；缺省（`extraSessionsDirs: null`）才自动跟随。这条是 m28 验收跑出来的：临时副本用例原本读到 3,812 行真机数据。
- **界面**：采集器页的覆盖详情多根时显示“数据根 N 个：<路径>”，`~` 前缀折叠本机主目录。
- **测试**：`test/minimax.test.mjs` 新增 7 项（多根 discover 与增量、每根游标独立、`rootTag` 只给非主根加前缀、数据父目录解析与降级、显式 `sessionsDir` 严格接管、默认根跟随记录父目录、重叠根塌缩不双计）；m28 验收脚本改按同一口径扫多根并按 `message_id` 去重。摘掉多根或摘掉隔离门控，相应用例即红。
- **验证**：真机 `verify:m28` 十项全绿（100 个会话文件 / 3,826 行 / 22 天，含迁移当天）；`npm test` 1,070 项（1,068 通过 / 2 跳过）；`gate:fast` 全绿。

## 0.1.187 — 2026-12-10

更新检查内置默认清单，装上开启开关即可用，不再要求先填地址。

- **默认清单**：`https://github.com/XueQiang666/lens/releases/latest/download/latest.json`——每次发布把 `latest.json` 作为 Release 资产上传，GitHub 的 `releases/latest/download` 永远指向最新一版，地址恒定。设置页留空即用默认，填值覆盖（镜像、内网源）。
- **网络栈**：检查与下载改走 Electron `net.fetch`（Chromium 网络栈，走系统证书与代理）；本机若用本地 TLS 终止代理，Node fetch 不认系统证书会导致检查失败，桌面壳不会。
- **设置页**：开启开关即可检查，“立即检查”不再依赖地址非空；地址输入框占位符显示默认清单。
- **测试**：update-check 增加默认清单地址断言；全量 `npm test` 1,063 项（1,061 通过 / 2 跳过）；`gate:fast` 全绿。

## 0.1.186 — 2026-12-10

更新检查从“只报版本号”扩成可下载安装：开启后自动提醒，下载强制 sha512 校验，安装前退出应用。

- **自动检查**：开启“允许检查更新”后，启动约 60 秒检查一次、之后每 6 小时一次；发现新版本用托盘气泡提示，并把结果广播给窗口（设置页显示版本与说明）。关闭开关即停止定时，不发起任何网络请求。
- **下载**：清单新增 `url`、`sha512`、`size`；下载在主进程流式写入系统临时目录（先写 `<target>.part`，校验通过才改名），缺 sha512 直接拒绝，大小上限 512 MB，进度以 200ms 节流推给设置页。
- **安装**：安装前重新计算文件 sha512；启动 NSIS 安装包后应用退出（留 500ms 让 IPC 回复送达）。只允许安装与最近一次检查版本一致的包，发现更新的版本要求重新下载。
- **设置页**：更新区块新增“新版本”行（版本、说明）、下载与“安装并重启”按钮及进度文本；清单缺下载字段时只提示版本号。渲染端仍不持有任何网络权限。
- **清单示例**：`{ "version": "0.1.186", "url": "https://…/Lens-Setup-0.1.186.exe", "sha512": "<hex 或 base64>", "size": 124501453, "notes": "…" }`；sha512 可直接取 `dist/latest.yml` 的值。
- **测试**：新增 `test/update-check.test.mjs` 8 项（清单字段与 URL 校验、hex/base64 sha512、流式下载与进度、错误哈希丢弃、缺哈希与大小上限拒绝）；m21 的静态断言同步到新链路。`npm test` 1,062 项（1,060 通过 / 2 跳过）；`gate:fast` 全绿。

## 0.1.185 — 2026-12-10

装在 `D:\Program Files\Lens` 之后界面全挂：IPC 信任校验没解码 `file://` URL，含空格的安装路径被当成外来页面。

- **编码路径的受信判定**：Electron 交给主进程的发送方 URL 是编码形态（空格为 `%20`、中文为 UTF-8 转义），而 `isTrustedSenderUrl` 拿未编码的 renderer 根目录做前缀比较，装在 `Program Files` 这类带空格目录时永远不匹配——窗口能渲染，但所有 `/api` 与 `/snapshot` 请求都返回 `untrusted sender`，采集器页空白、右下角提示“加载失败”。现在比较前用 `decodeURI` 解码（保留字符不解码，编码的 `/` 与 `..` 不会扩大前缀匹配）。
- **测试**：`bridge.test.mjs` 增加带空格与中文安装路径的用例，含“相似前缀的邻近目录仍不受信”。`npm test` 1,054 项（1,052 通过 / 2 跳过）；`gate:fast` 全绿。
- **说明**：桌面壳不会在启动时自动拉起 serve；它连接 8787 上已有的 `lens serve`。升级安装后如果旧 serve 仍在跑，需要在采集器页点“重启后台服务”让新版本接管（或退出旧 serve 后重开）。

## 0.1.184 — 2026-12-10

浮窗与总览数字分叉：`/snapshot` 的内存快照现在每次读取都与库对账，不再依赖“启动后才生效”的重载时机。

- **读时对账**：`createSnapshotState.snapshot()` 每次读取先用当天聚合（`usage_event` 与 `credit_event` 各一条走 `idx_*_day` 索引的查询，本机约 0.6ms）与内存合计比对——请求数、输入、输出、总 token、积分与最新时间任一不符即从 SQLite 重载。此前快照只在启动、本进程提交（reset / credit 事件）与跨天时重载，来自其他路径的写入（升级重建、备份恢复、漏传 reset 的 purge）会让浮窗长期停在旧数字上，而总览走 `/api` 实时查库，两处从此可能分叉。
- **语句复用**：对账 SQL 首次读取时 prepare 后常驻，轮询只重复执行不重复解析；`/snapshot` 的内存快路径语义保留，报表缓存用例仍断言 prepare 次数不随轮询增长。
- **测试**：新增 2 条（同连接绕过 apply 的写入与外部删除都能自愈、仅 credit 写入也会触发对账）；24 小时窗口用例改为先批量入库再 apply，避免把纯内存喂数误判成漂移。`npm test` 1,053 项（1,051 通过 / 2 跳过）；`gate:fast` 全绿。

## 0.1.183 — 2026-12-09

CodeBuddy 换了日志落点、WorkBuddy 的结算行缺席：两处都不再静默，积分页的差额可以被解释。

- **CodeBuddy 改读会话流水（parserVersion 3）**：3.10 起模型流水不再写 `%LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE`（实测该目录只剩宿主/页面日志，`notifyStepEnd`/`[ModelSelection]`/onStepFinish 全为 0 条），而是写到 `~/.codebuddy/projects/<编码目录>/<会话>.jsonl`。适配器两套布局都读：JSONL 从 `providerData.usage` / `rawUsage` 取 input/output/cache/reasoning/credit，并从 `model_calls[0]` 取 `time_to_first_token_ms` 与 `duration_ms`（时序质量由此从近似升为精确，输出速率按生成窗口算，不再把首字等待计入）、从 `cwd` 与文件名 UUID 取项目与会话；旧日志路径与行语法原样保留。两套布局共用一套游标（按文件 relPath 分区、墓碑跨布局保留），换布局当天被清掉的旧日志无法回补，覆盖率带 `legacyReplacedSince`（只在完整租约块内解释）与 `legacyReplacedBroken`（说明不了时留白）两个字段。
- **CodeBuddy 实测**：本机真实库副本首读新增 26 行（与库里 2,646 条零重叠）、103.8 万 token、12.78 积分、cache 读 93.6 万，坏行 0；再跑一次全部判重。
- **WorkBuddy 结算行缺席显式化**：2026-12-05 起日志不再写 `credit consumed`（12-09 的 8 个日志 20.2MB 里 0 条），但 usage 照旧。适配器在“读到 usage 且零结算行”时把覆盖标成 `outcome: 'partial'` / `reason: 'usage without settlement lines'` 并粘滞，避免每两分钟的安静 tick 把提示闪掉；一旦又读到结算行即自动清除。
- **“成功但覆盖不全”不再伪装成正常**：`statusOf` 过去只在不带报错的源里承认 `ok`，`outcome:'partial'` 而 `last_error` 为空会被归类为 ok。现在`coverage.outcome==='partial'`（Miaoshou 的库扫描比或 WorkBuddy 的说明型）在没有报错时也落到 `partial`；采集器行与总览/浮动框/报表页的“完整度”列同时输出 `coverageReason`/`coverageDetail`（Miaoshou 仍是“库 x/y”，说明型显示原因标签）。
- **测试**：新增 `test/workbuddy-credit-gap.test.mjs`（2 条：标出与清除粘滞）、collectors 的 `partial` 归类用例、CodeBuddy 的 7 条 JSONL 用例（无旧日志树可读、不泄漏思考/参数、跨 tick 续接与断行、仓库往返、换布局说明与跨块留白、双根 discover），`adapter-contract` 的 CodeBuddy 语法版本基线改为 3。`npm test` 1,050 项（1,048 通过 / 2 跳过）；`verify:m20` 的夹具补了 WorkBuddy 结算行（否则夹具里会出现两个 partial 源、且积分页冒出第二个 credit 单位）。
- **文档**：`README`/`README.en` 与 `docs/01-token-usage-analysis.md` 的 CodeBuddy 与 WorkBuddy 段落改为新事实，旧的 `CodeBuddyExtension` 路径只作为兼容说明保留。

## 0.1.182 — 2026-12-09

把 CI 拉回全绿：Node 下限提到代码实际用到的版本，文件快照判定不再依赖时间戳。

- **Node 下限 22.16**：`DatabaseSync.isTransaction` 是 Node v22.16.0 才加入的 API，而 `engines` 声明 `>=22.15.0`、CI 矩阵也跑 22.15。在 22.15 上该属性不存在，`withReadSnapshot` 等嵌套事务守卫全部读成 false，嵌套报表二次 `BEGIN` 被 SQLite 拒绝（`cannot start a transaction within a transaction`），一次红出 31 个失败，报错却落在备份、积分账本与摘要上。现在 `engines.node` 与 CI 矩阵都改为 22.16 起，并在 `openDatabase` 首次连接时用 `assertSqliteRuntime()` 校验该 API，旧运行时直接报出版本与升级建议，而不是散落各处的假故障。
- **文件快照只认 dev+ino**：`src/adapters/file-state.mjs` 的 `assertFileSnapshot` 原先把 ctime/mtime 当作“文件未变”的证据，而 `readLineTail` 在二次 open 后是按句柄断言的；Windows runner 的 8.3 短路径下，按路径 `statSync` 与按句柄 `fstatSync` 取到的字段并不一致，没人写入的文件也会被判成变了。现在 `fileIdentity()` 只取 dev+ino，快照改用 `readSnapshotSync()`（`openSync` + `fstatSync` + 读文件头），判定收敛为 identity、size 单调、头哈希三条。
- **测试不再钉住运行时细节**：`test/dsh.test.mjs` 不再假设整缓冲 zstd 解码只看第一帧（Node 24.22 会把所有帧拼起来），改为用 `splitFrames` 只解第一帧；`scripts/verify-m27.mjs` 的 M27-1 在当天日志没有用量行时带标签跳过，不再硬红。
- **验证**：CI 在 Node 22.16 与 24 两档全绿；`npm test` 1040 项（1038 通过 / 2 跳过）；`npm run gate:fast` 全绿。

## 0.1.181 — 2026-12-09

首次以 MIT 许可证公开：仓库去掉本机痕迹，补齐社区文件与 CI，README 换成可对外阅读的门面。

- **许可证与社区文件**：新增 `LICENSE`（MIT）、`SECURITY.md`（私密报告渠道与支持范围）、`CONTRIBUTING.md`（Node ≥ 22.15、零运行时依赖、ESM、迁移只追加、conventional commit）、`CODE_OF_CONDUCT.md`、`THIRD-PARTY-NOTICES.md`（ECharts Apache-2.0、两套字体 OFL-1.1、依赖树 MIT/ISC/BSD/Apache 分项），以及 `.gitattributes`（统一 LF，二进制白名单，bat/cmd/ps1 保 CRLF）、`.editorconfig`、`.nvmrc`、`.mailmap`。
- **本机内容退出仓库**：`.keep-memory/`（含本机路径与真实用量数字）与 `.scratch/` 加入忽略并停止跟踪；`AGENTS.md` 与 `docs/agents/issue-tracker.md` 改为说明公开渠道是 GitHub Issues、本地探索只在开发者机器上保留。
- **CI 与协作模板**：`.github/workflows/ci.yml` 在 windows-latest 上跑 Node 22.15 与 24 两档（`npm test` + 发布一致性检查），`.github/dependabot.yml`（npm 周更，electron 开发依赖合并，忽略 major；actions 月更），issue 模板（缺陷 / 功能 / 新来源）与 PR 模板。
- **修未映射模型的定价丢失**：`src/pricing/model-identity.mjs` 的 `resolveModelIdentity()` 返回 `raw` / `displayName`，而 `src/pricing/store.mjs` 仍按旧字段名 `modelRaw` / `modelDisplay` 取值，导致没有映射条目的模型拿不到原始名、落进“未定价”。现在两个字段名都认，新增 `test/pricing.test.mjs` 用例锁定行为。
- **门禁可重复**：`src/adapters/qoder.mjs` 导出 `parserVersion`（qoder 6、qoder-desktop 5），`scripts/verify-qoder-v01.mjs` 改为与导出值比对并镜像 0.1.179 的轮次语义（工具结果行不推进轮次、通知轮带 `task-notification:` 前缀）。
- **测试与脚本去本机化**：`scripts/verify-*.mjs` 与若干测试里的本机绝对路径改成合成路径；形似真实密钥的样例改成同形假值；`test/project-archive.test.mjs` 改用 `createRealtimeServer({ clock })` 注入，`src/realtime/handlers/read-api.mjs` 的归档分支补 `now` 注入。
- **锁文件**：`package-lock.json` 的 351 条 `resolved` 从镜像源统一回 `registry.npmjs.org`。
- **README**：换成面向外部读者的版本，补 11 个视图的截图（`docs/screenshots/`，合成数据）、安装包下载入口、许可证与社区文件链接、当前测试规模。
- **验证**：`npm test` 1040 项（1038 通过 / 2 跳过）、`npm run gate:fast` 全绿。

## 0.1.180 — 2026-12-03

补跑 m18/m20 全量验收，并修掉它们暴露的一个界面缺陷。

- **子页切换不再被在途刷新吞掉**：`refreshView` 的去重键只含视图与筛选，切到质量页后立刻点“告警”等子标签时，新子页会复用上一子页的在途请求并保持空白（M18-8 抓到）。现在去重键包含 quality / time / dist 的子标签。
- **m18 验收可重复**：临时环境补 `portExplicit`（否则回落 8787 连到真实库）、Electron 用独立 `--user-data-dir`（避免运行中 Lens 的单实例锁）、CDP 往返加 15 秒上限（坏渲染器失败而不是挂死）；浮动框徽标改在离开告警页后验证（产品对正在查看的告警页按设计自动标已读）。
- **m20 验收可重复**：同样补 `portExplicit`；陈旧源高亮与豆包增量两例改为显式触发刷新（隐藏窗口按 D158 不自动刷新）。
- **验证**：`verify:m18` 8/8、`verify:m20` 29/29 全绿；`npm test` 与发布一致性检查照旧。

## 0.1.179 — 2026-12-03

Qoder 积分去重与连接指示器解耦：同一用户轮的请求级估算积分不再与轮次实扣重复计入，一次报表刷新超时也不再被当成采集器断开。

- **V02 Qoder 轮次键修正**：Qoder JSONL 的工具调用结果行同样带 `promptId`，解析器原先在每一条 user 行上推进 turn id，一个用户轮被拆成多个 turn；而账本 `chat_session_messages.turn_credits` 按整轮记账，M49 的轮次级去重只能匹配轮末那一条，其余子请求的估算积分与整轮实扣同时进入报表，造成总览高估。现在工具结果行不再推进 turn id，通知触发的轮补 `task-notification:` 前缀与账本对齐；`qoder` parserVersion 6、`qoder-desktop` 5 触发一次全量重建。今日 Qoder 总览积分 314 → 227（实扣 157.74 + 未结算轮补缺 69.2），全库请求积分 74955 → 31996；原始日志与 `credit_event` 未改动，重建前快照保留在备份目录。
- **连接指示器只跟随 SSE**：桌面 `conn` 原先在每次报表刷新成功/失败时改写，一次 10 秒桥超时就会被永久标成「采集器未连接」。现在只有实时流状态驱动该指示器，刷新失败仅在提示区报告；点击重试按实际流状态恢复，不再卡在「正在重新查询」。serve 同时由 0.1.175 旧进程重启到 0.1.178（现为 0.1.179 代码）。
- **验证**：`npm test` 1036/1039（2 skip；唯一失败是 `db-busy` 时序断言在并发负载下的抖动，单跑 5/5 全绿）；`verify:ui` 全绿；真实 Qoder 日志重建后逐轮核对（如 `49.503 + 14.0731 + 12.4457 = 76.022` 对应实扣 `76.02`）。已知遗留：`agent-message:` 前缀轮全库 1 条、0.17 积分仍无法映射，影响可忽略。

## 0.1.178 — 2026-12-02

审查批次 3：结构性遗留收口——路由与健康检查的单一事实源、Step Code 的版本契约与共享骨架、SSE 缺口信号、v24 迁移可回档，以及计划文档围栏。

- **ARCH-01 路由表成为唯一事实源**：公开路由从 `routes` 的 `public` 字段推导（仍是原始 URL 精确匹配，不放开 `/health?x=1`）；`bodyBytes` 由分派层随请求下传，`handleModelMappings` 不再硬编码 64 KiB。
- **ARCH-02 Step Code 补 `parserVersion`**：`PARSER_VERSION = 1`，读侧 `needsParserUpgrade(..., 1)`、写侧 `nextUpgradeVersion(..., 1)`；版本升级时全量重读并 purge 可读文件，任一文件读失败则保留旧版本待下轮重试。
- **ARCH-03 抽 `scanLineFiles` 薄骨架**：轮转判定、未变更跳过、回退、tail 截断、失败文件保留旧 cursor、身份复用收敛到 `src/adapters/file-incremental/scan-line-files.mjs`，codearts 与 stepcode 改为注入 `parse` / `readIdentity`；`isReplacement` 对无 offset 的整文件 cursor 改用追踪 size，dsh 改用统一判定。
- **ARCH-04 dsh 写侧补 `floor=1`**：与读侧一致；v24 注释改为当前 `PARSER_VERSION`。
- **DATA-02 SSE 重放缺口可见**：`RingBuffer.replay()` 同时处理 ring 淘汰与 `replayLimit` 截断，先发 `event: gap`（requested / firstSeq / lastSeq / dropped / evicted）再重放，客户端可据此走全量刷新。
- **DATA-03 v24 清理前先归档**：`migration_backup_dsh_ttft` 保存被清空的 dsh ttft（唯一索引 + `INSERT OR IGNORE`），迁移本身仍不可重放，但未升级的库可手工回填。
- **SEC-02 `/health` 未认证只回 `{ ok: true }`**：详情（源、备份、进程、缓存）仅 boot token 可见；只读报表 cookie 不解锁该视图。
- **DOC-01**：修复计划文档 Task 8 的围栏错位，「落地结果」不再渲染成 shell。
- **RELEASE-01 发布基线与依赖补齐**：README「当前发布」与积分路线图的代码/库基线自 0.1.175 起未随 schema v22–v24 同步，`gate` 的一致性检查因此必定失败；本轮更新为 0.1.178 / schema v24。`overrides.tar` 提到 `^8.0.5`，清掉 tar 7.x 上不再回补的 1 个 high（symlink 逃逸系列），打包链使用的 `tar.extract({ file, cwd, strip, filter })` 已按同签名冒烟验证。
- **验收面随 SEC-02 校准**：`verify:stepcode` 的独立回放把源里缺失的 `reasoning` 记为 0（存储层是 NULL「未报告」），429 限流记录触发 SC-2 误报，回放改为同样保留缺失；`verify:m39` 匿名读 `/health` 取不到 backup 块、`verify:m6` 的 `clients` 断言同样落空，两者改为从 `serve-auth.json` 读 boot token。
- **验证**：`npm test` 1037（1035 pass / 2 skip）；`npm run gate:fast` 37 项全绿（`test` + 19 个 verify，m18/m20 按 fast 跳过，389s）；`verify:stepcode` 10/10（真源 3 文件 / 3 会话 / 433 请求）。

## 0.1.177 — 2026-12-02

审查批次 2：失败路径不再互相牵连——投递、重定价、审计写和采集循环各自隔离。

- **ROB-01 发布不再中断整批**：`publishIngestBatch` 遇到 `ring.push`/`onEvent` 抛错时跳过该条并继续，失败按 stage 聚合（`+N more`），不再让第一条失败吞掉同批其余事件（`src/store/ingest/publish.mjs`）。
- **ROB-02 提交后的失败不再回退 cursor**：`recalibrateEvents` 与 `upsertCalibration` 走独立的 post-commit 通道，失败只记 `run.errors`/`run.error` 并按已提交 cursor 记录；catch 增加 `commitDone` 守卫，任何提交后的异常都无法把游标退回旧 offset（`src/store/ingest.mjs`）。
- **ROB-03 一个源不再拖垮一轮采集**：`recordIngestRun` 失败被就地吞掉并记为 `audit` 阶段错误；collector 对每个源单独 try/catch，某源在 `loadSourceState`/配置展开处抛错时其余源照常采集（`src/store/ingest.mjs`、`src/realtime/collector.mjs`）。
- **ROB-04 已落盘的写不再回 500**：源开关、空闲采集间隔、备份开关在配置已写盘后，若运行时动作（`buildCollectors`/`setIntervals`/`backupRunNow`）失败，返回 `200 {ok:true, warning}`，而不是让调用方以为没有生效（`src/realtime/handlers/writes.mjs`）。
- **ROB-05 dsh 整文件不可解码会上报**：所有帧撕裂时除移出 `scannedFiles` 外写入 `errors`，源不再显示“健康但少读一个文件”（`src/adapters/dsh.mjs`）。
- **验证**：`npm test` 1031（1028 pass / 3 skip）。新增 7 条回归；ROB-01 与 ROB-02 做了变异验证——把 `continue` 还原成 `break`、让 post-commit 重新抛出，对应用例立即变红。

## 0.1.176 — 2026-12-02

审查批次 1：Step Code 轮转不再丢项目归属，`/report` 不再把主凭据交给浏览器。

- **DATA-01 Step Code 轮转丢项目**：`readIncremental` 在轮转分支显式丢弃了刚解析出的会话头（`cwd: rotated ? null : …`），而轮转正是从 offset 0 重读、头就在这一块里；游标又按 `prev.sessionId` 复用身份，于是该文件之后每次追加都落成 `project_key = null`，且不可自愈。现在轮转直接用重读到的 `session` 恢复 `sessionId`/`cwd`；只有头部真的缺失（截断）时才回退文件名，并且不猜工作区（`src/adapters/stepcode.mjs`）。
- **SEC-01 报表页凭据降权**：`/report` 匿名可开，却把 boot token 当 cookie 下发，等于任何能连 loopback 的客户端都能领到可写凭据（含 `POST /api/collectors/interval` 改配置）。现在每个 boot 另生成一枚只存在内存的 `lens_report`：cookie 只读（非 GET 一律 403 `insufficient_scope`），两种凭据不互认（cookie 不能当 Bearer，boot token 不能当 cookie）。报表页随之移除“空闲采集”下拉，该旋钮仍在桌面端与 API（`src/realtime/http-auth.mjs`、`http-router.mjs`、`handlers/live.mjs`、`report-page.mjs`）。
- **验证**：`npm test` 1024（1021 pass / 3 skip）；两条新增/改写的回归先红后绿——DATA-01 还原旧表达式即在 `cwd` 断言处失败，SEC-01 断言 cookie 值 ≠ boot token、四类写接口 403、两凭据不互认、页面不含写调用。

## 0.1.175 — 2026-12-02

响应速率补齐：dsh / CodeBuddy / 小浣熊的 `output_tps` 落入账本，历史一次性迁移回填；dsh 的 `ttft` 不再等于整段耗时。

- **dsh 真时序**：`assistant/message` 的 `stream` 带块级时间戳，`ttft` 取“step 开始 → 首块”、`generation` 取“首块 → 完成”，`output_tps` 用 generation。块时间被抹平（重放）或属批量返回（块跨度 <10 ms，或推算速率 >5000 t/s）时不拆：`ttft` 留空、generation 回退整段，速率只作下界。parserVersion 10 触发全量重扫（`src/adapters/dsh.mjs`）。
- **CodeBuddy / 小浣熊**：日志没有首字标记，速率按 `output_tokens / duration_ms` 计算，含首字等待与工具空档，是**下界**；小浣熊仍优先用首块之后的生成期，缺锚点时回退步骤窗口，窗口短于自身 TTFT 的错乱行保持 NULL（`codebuddy.mjs`、`raccoon.mjs`）。
- **落点**：三处适配器在 normalize 时直接写入 `output_tps`，新数据不再依赖二次回填。
- **历史**：schema v23 `backfill-output-tps` 幂等回填三源为空的行；v24 `clear-dsh-fake-ttft` 清掉 dsh 旧的假 ttft（等于 duration），等重建写入真值。
- **验证**：`npm test` 1023（1020 pass / 3 skip）；`verify:m27`（CodeBuddy）、`verify:m9`（小浣熊）、`verify:m11`（dsh）全绿。本机 dsh 重建 23255 条：ttft 1.89 万条、均值 3.65 s，ttft=duration 行 0、超 5000 t/s 行 0。

## 0.1.174 — 2026-12-02

Step Code 适配器：把 Step Code 的会话 JSONL 纳入账本，token 为服务端真实计数。

- **数据源**：`~/.stepcode/agent/sessions/<工作区目录>/<时间戳>_<会话>.jsonl`，首位是会话头（`id`/`cwd`），其后每条 `type:"message"` 的 assistant `message.usage` 是一次模型调用；只消费完整行，半行留到下轮，文件缩短/替换按轮转重扫（`src/adapters/stepcode.mjs`，`source=stepcode`）。
- **口径**：`input` **不含缓存**，实测 11/11 条满足 `totalTokens = input + output + cacheRead + cacheWrite`；入库折算 `input_tokens = input + cacheRead + cacheWrite`，缓存读写各留一列，`total = input + output` 与源 totalTokens 一致；`reasoning` 是 `output` 子集，不重复计；`cost` 全为 0 是未计价占位，`credits` 留空。
- **时序**：记录级 `timestamp` 是完成时间（消息内 `timestamp` 是请求开始时间）；没有时长与首字，`duration_ms`/`ttft_ms`/`output_tps` 留空、`timing_quality=unknown`。
- **维度**：会话头 `cwd` 提供工作区，`project_key` 由其派生；`session_id` 优先取头部 `id`，缺失回退文件名 `<时间戳>_<uuid>.jsonl`；`event_id` 优先 `responseId`（内嵌会话 id），缺失时用 `session:id`，避免跨会话短 id 冲突。
- **停止原因**：沿用共享词表（`toolUse → tool_use`、`stop → end_turn`）；`aborted/cancelled` 记 `cancelled`，`error/failed` 记 `error`。
- **验证**：`npm test` 1016（1013 pass / 3 skip）；新增 `verify:stepcode` 10 项——真实会话逐条对账、口径与子集不变量、只读 mtime、增量/半行/隐私/轮转。

## 0.1.173 — 2026-12-02

A17b 收口批：实时服务拆分完成。`server.mjs` 从 790 行降到 215 行，四块各自独立，门面只做组装。

- **A17b-1 SSE hub**：`sse-hub.mjs` 接管帧格式、客户端集合、1 MiB 写缓冲上限与 15s ping。这三样都是协议面不是调参，各自一条用例钉住。`server.mjs` 790 → 719。
- **A17b-2 HTTP router**：`http-router.mjs` 接管分派层——可信来源、token、方法、JSON 类型四道检查。九条用例里有两条是**记录已发布行为**而非背书：`/health?probe=1` 仍需 token（公开 URL 按原始字符串比对，改成解析后的 pathname 会顺带把 `/report?range=today` 也公开）；未知 `/api` 路径的 POST 回 405 而非 404。`server.mjs` 719 → 669。
- **A17b-3 配置写与生命周期**：`config-mutations.mjs` 把五处写 `config.json` 的 handler 收敛到一个 `commit(save, apply)`——先落盘、再改运行态，顺序不再由每个 handler 各自记得（D155）。`lifecycle.mjs` 接管 listen/close，`close()` 加了记忆化：信号关停与启动失败两条路径都会 await 它，第二次 `server.close()` 会报 `ERR_SERVER_NOT_RUNNING`，而收尾钩子会对已关闭的库再跑一次。`server.mjs` 669 → 642。
- **A17b-4 门面收口**：handler 按"读什么"分家——`handlers/read-api.mjs`（读 SQLite 的 GET /api/*）、`handlers/writes.mjs`（改状态）、`handlers/live.mjs`（读内存）、`handlers/recap-report.mjs`（纯聚合）。`server.mjs` 642 → 215。
- **计划与现实不符两处，按现实改**：① 计划写"collector/recap 的 start/stop/tick 移入 lifecycle"，但 `server.mjs` 从来没有这些——它们在 `cli.mjs` 的 `commandServe` 里，server 只拿注入的实例读 `status`；硬搬会把 CLI 的关停顺序拆到两个文件。② 总行数不是净减：642 → 794（五份文件），多出的 152 行全是模块头。这一步买的是"打开门面能一眼看完整个服务面"，按净减行数考核应当撤销。
- **架构守护**：`test/realtime-architecture.test.mjs` 四条——门面不得自行分派路由、不得查库、不得声明 `handle*`、handler 不得自带监听器或反向构造 server。把一段 handler 贴回门面，前三条同时变红。
- **验证**：`npm test` 991（989 pass / 2 skip）；`verify:m5` 7/7、`verify:m15` 8/8；新增用例逐条变异验证过（先 apply 后 save、漏 `off('listening')`、去掉 close 记忆化、把销毁流挪进关闭回调，各红一条）。

## 0.1.172 — 2026-12-02

A16 收口批：版本契约统一 + 架构守护。A16 四个任务全部完成，起点 882 测试，收口 963。

- **A16-7 版本契约统一**：`base.mjs` 新增 `needsParserUpgrade`，`nextUpgradeVersion` 增加 `floor` 参数。检测侧原先五种写法（`?? 0 < V`、`?? 1 < V`、`!== V`、`hasCursor && !== V`），同一个 cursor 在一个适配器里算过期、在另一个里算当前；写入侧三个源手写"升级没完成就保留旧版本"的三元。两侧现在各一个函数，`floor` 作为每源事实（0 = 旧 cursor 强制重扫，1 = 字段无迁移引入）。
- **两个源此前没有契约**：zcode 从不写 `parserVersion`，`normalizeZCode` 改了历史行会一直停在旧形状；qoder-credits 写死 `parserVersion: 1` 且从不读回，字段纯装饰。两者都补了真实版本与重建判定，`floor` 取 1 使"引入字段"本身不触发重扫。
- **A16-8 架构守护**：新增 `test/adapter-architecture.test.mjs` 五条规则——不得裸读会话日志（三处旁路元数据显式白名单，匹配标识符而非调用点，别名导入同样拦）、行 cursor 只能由 `readLineTail` 推导、snapshot 入守卫列表前必须复核过、`parserVersion` 比较必须走 `needsParserUpgrade`、只写不读版本字段视为违约。五条各自变异验证过会红。
- **行为变更（均在不存在的路径上）**：miaoshou 与 doubaowork 的版本比较从 `!==` 改为 `<`，降级不再触发重扫——用旧语法重写历史只会得到更差的数据。
- **验证**：`npm test` 963/963；契约矩阵与架构守护均以变异确认有牙。

## 0.1.171 — 2026-12-02

A16 批：文件适配器共享原语。抽出 `readLineTail`，6 个行读适配器改为调用它；统一 runner 按评估结论取消。

- **A16-6a `readLineTail`**：新增 `src/adapters/file-incremental/tail.mjs`。"快照 → 切整行 → 定锚 → 快照复核"四步原先在 codebuddy/workbuddy/minimax/codearts/doubaowork/raccoon 里逐字重复，只有两个参数不同（轮转是否置空 fallback 锚、offset 0 是否允许重算锚），收成两个选项。失败一律抛出，不做部分返回。
- **qoder 不纳入**：它的 cursor 来自解析器（`parsed.state.offset`）而非 `linePrefix`，没有"切整行"这一步；强行加 offset 覆盖会把 helper 变成"读 + 断言"，契约反而模糊。
- **失败路径收敛**：`bytesRead` 只计成功读出的尾；doubaowork 的 `badLines` 不再统计随后失败的文件；raccoon 两个 catch 对"无 prev"的处理统一为从头重读。
- **验收**：契约矩阵每换一个适配器跑一次，全程 61 pass / 2 skip；`npm test` 953/953。变异验证：去掉复核断言后矩阵仍全绿，说明矩阵只覆盖"读之前文件已被替换"，不覆盖"快照与定锚之间"的窗口，故补该窗口的定点用例——在定锚那次 open 里截短文件，去掉复核即变红。
- **净行数**：适配器层净减 47 行，低于评估时的 150–200 行估算；收益在顺序收敛而非行数。

## 0.1.170 — 2026-12-02

D38 修复批：配置锁库初始化竞态。并发写配置不再偶发 `attempt to write a readonly database`。

- **D38 根因**：`mutateConfig` 先 `CREATE TABLE IF NOT EXISTS config_lock` 再 `BEGIN IMMEDIATE`，建表自成一个写事务，不在随后那把锁的保护范围内。多个进程同时初始化锁库时，`busy_timeout` 只管 SQLITE_BUSY，管不到 SQLITE_READONLY，输掉竞争的一方于是直接抛错而不是排队。
- **修法**：`acquireLockDb` 先取锁、再建表，schema 落进已持有的事务；对 SQLITE_BUSY/LOCKED/READONLY 按主结果码（`errcode & 0xff`）做 5 次 20ms 有界重试，与 `writeAtomic` 的 EPERM 重试同一套路。硬失败（如 SQLITE_CANTOPEN）不重试，原样抛出。
- **测试**：`test/config-concurrency.test.mjs` 的退出监听改为在放行屏障之前挂载，SIGKILL 之后先查 `exitCode`/`signalCode` 再等待——两处都会漏事件，node:test 报成 "Promise resolution is still pending"。新增锁库不可打开时仍报错且不动配置的用例。
- **验证**：8 路并发压测 40 次 0 失败（修前同样压测 5/40 失败）；`npm test` 944/944 连跑两次。

## 0.1.169 — 2026-12-02

A17a 批：ingest 提交单元。purge、行、维度、cursor 收进同一个事务，提交后副作用改为可重试发布。

- **A17a-1 失败证据**：新增 `test/ingest-transaction.test.mjs`，用 SQLite trigger 固定“行已提交、cursor 未提交”的现状；维度失败、cursor 写失败、rebuild purge 三条边界各有断言。
- **A17a-2 `commitIngestBatch`**：新增 `src/store/ingest/commit.mjs`。rebuild / rotation purge 只实现一次；`insertEvents`、`upsertCreditEvents`、`upsertActivitySessions` 以 `transaction: false` 加入同一事务；维度与 cursor 在事务内落盘；`deriveDimensions` 由调用方注入，store 层不反向依赖报表层。
- **A17a-3 cursor 同事务**：`ingest.mjs` 不再单独调用 `saveSourceState`。失败路径回滚后用旧 cursor 记错误；适配器上报的降级（D39/D63）在事务内写入，`last_ok_at` 不因部分成功前进。
- **A17a-4 publish 分离**：新增 `src/store/ingest/publish.mjs`。`onCommit → ring → onEvent` 在提交后执行，失败按阶段记账（`onCommit`/`ring`/`onEvent`）并二次写已提交 cursor，不回退（D124）。
- **验证**：`npm test` 882/882；新增 11 条事务边界回归。既有 D25/D124/D39/D63 语义保持不变。

## 0.1.168 — 2026-12-01

审查收尾批：D167 前缀哈希检查点、S25–S28 风险收敛。

- **D167**：raccoon 前缀哈希改为检查点：≤1MiB 文件每次精确校验，大文件最多每 4MiB/5 分钟重算一次；head+anchor 仍每 tick 校验。DSH 沿用帧边界续扫。
- **S25**：SQLite 上游 retention 导致行数下降不再触发整源重建；只有文件身份、changeCounter 回退、schema cookie 变化或 watermark 回退才重建。
- **S26**：float 窗口的 preload 不再暴露 restart/stop serve、restore、CSV export、update 设置等高危 IPC；dashboard 保留既有能力。
- **S27**：模型过滤维度超过 2000 时明确报错，拒绝构造病态 OR 表达式。
- **S28**：账号 URL 秘密参数覆盖 cookie/session/session_id/code/auth/jwt 等。
- **验证**：`npm test` 871/871；S25 新增 retention 回归，S28 扩展参数回归；相关文件诊断 0。

## 0.1.167 — 2026-12-01

R20 发布隔离与工程卫生批：验证脚本可移植、恢复演练隔离、gate 扩面、依赖 critical 清零。

- **D168**：m10/m11/m13/m19/m26 的 CLI 入口改由 `scripts/script-paths.mjs` 解析，不再硬编码仓库根目录；m19 默认使用临时夹具，只有 `LENS_LIVE_VERIFY=1` 才读取个人库。
- **D169**：release gate 增加 m14/m16/m17/m19、restore-drill 与 dependencies；`--fast` 跳过 Electron UI。
- **D170**：restore-drill 先用 `VACUUM INTO` 把源库拷到临时目录，备份/恢复/安全快照全在临时目录完成，不再写真实 `~/.lens/backups`。
- **D171 / D172**：m21 注册退出清理，m18 启动 Electron 前删除继承的 `ELECTRON_RUN_AS_NODE`。
- **D173 / D174**：`.scratch/` 加入忽略；原子写在 rename 后尽力 fsync 父目录（Windows 不支持时显式降级）。
- **A18 / A21**：来源默认路径移入 `src/adapters/default-config.mjs`，config 不再导入具体适配器；gate 矩阵见 `scripts/gate.mjs`。
- **D167**：DSH 复盘从上次帧边界续扫，避免每次追加全量 splitFrames；raccoon 全前缀哈希仍需后续增量方案。
- **依赖**：新增 `cross-spawn@^7.1.2` override，critical 0；electron-builder 链仍有 6 个 moderate，审计门禁改为阻断 high/critical、记录 moderate。
- **验证**：`npm test` 870/870；`verify:restore-drill` ok；`verify:m19` 夹具模式全绿；`verify:dependencies` blocking=0。`verify:m18` M18-8 仍受本机运行实例单实例锁限制。

## 0.1.166 — 2026-12-01

R19 桌面可靠性与配置收敛批：导出唯一、网络有界、进程可回收、窗口可见性驱动轮询、端口/库参数持久化。

- **D127**：CSV 导出带毫秒并使用 `wx` 排他创建，同秒重复导出生成 `-1` 后缀而不是覆盖。
- **D156**：loopback 响应上限 8MiB，超限销毁连接；更新源响应上限 1MiB，先看 content-length 再读文本。
- **D157 / D158**：仪表盘刷新按 view+filters 去重并带代际号，旧筛选结果不能覆盖新视图；主进程广播 `window-visibility`，隐藏窗口不再轮询，重新显示立即刷新。
- **D159**：netstat/PowerShell/lsof 探测增加 2.5 秒上限；新 serve 健康失败时结束已 spawn 的子进程；restart 失败也返回 carriedFlags。
- **D160 / D161 / A22**：桌面设置持久化 `serveDb/serveConfig`，重启不再丢自定义库；端口默认跟随 `lens.config.realtime.port`，只有已保存的显式端口才覆盖；`portExplicit` 区分默认与用户选择。
- **验证**：`npm test` 870/870。新增 D156 响应上限与 D161 端口显式性回归。`verify:m18` M18-1–M18-7 通过，M18-8 因本机已有 Lens 实例占用 Electron 缓存/单实例锁而无法启动第二实例（electronOut 显示 cache 拒绝访问），保留为环境验证缺口。

## 0.1.165 — 2026-12-01

R18 服务、采集与安全生命周期批：启动/停机可终止、源级异常可观测、解压与查询有界、LLM/凭据边界收紧。

- **D130 / D154**：`listen()` 注册 error 事件并 reject（端口占用不再悬挂）；SSE `endAll()` 在优雅 end 后 destroy，停止读取的客户端不再阻塞 `server.close()`。
- **D132 / D133**：CodeBuddy 与 DSH 的读取/锚点/解码失败写入 `errors`，不再假健康；Qoder credits 在 `chat_sessions` 缺失或缺列时降级为无项目归属，ZCode 的 session 表必须含 join 所需列才启用归属。
- **D151**：MiniMax 空轮转把逻辑行号重置为 0。
- **D152 / D153 / A19**：zstd 帧数上限 100000、累计解出上限 256MiB，DSH 与复盘共用同一受控解码；超限按单文件错误隔离。
- **D155**：collector/interval/backup/mute 全部改为“先持久化、后改运行态”，写盘失败不再留下内存与磁盘分叉。
- **D162**：账号服务可选 `lockDir`，跨进程通过同一账号文件锁串行 refresh/revoke（含重试），旧写入不能覆盖新代际。
- **D163–D165**：脱敏覆盖 PEM 私钥、sk-/ghp_/AKIA 裸 token；远程 LLM 强制 HTTPS；响应流式读取限 2MiB，错误体先限长再脱敏。
- **D166**：复盘查询按 500 分块绑定 IN 参数；dayRows 50000、消息 20000、todo 500 上限，返回 `truncated` 标记。
- **验证**：`npm test` 868/868；`verify:m5` 6/6、`verify:m11` 14/14、`verify:m15` 8/8、`verify:qoder-credits` 8/8、`verify:accounts` 8/8。
- **未覆盖**：`verify:m19` 活库冻结缺口继续保留，待 R20 处理。

## 0.1.164 — 2026-12-01

R17 报表快照与计价边界批：读事务、limit/项目归属、备份竞争、价格结构与告警输入校验。

- **D139 / D140**：新增 `withReadSnapshot()`。`buildReport/buildQuery/buildDigest` 与积分分页导出全程共用一个读事务，summary、明细、积分和水印不再来自不同快照；嵌套报表加入外层事务。积分全量导出在同一事务内生成 exportMeta。
- **D125 / D126**：备份发布从 `existsSync + rename` 改为原子硬链接，同秒并发不再互相覆盖；恢复前安全快照使用独立 `SAFETY_BACKUP_PATTERN` 与 7 份保留策略。
- **D136 / D137 / D138**：grouped limit 统一走 `normalizeLimit`；来源估算率只用返回行计算；会话报表在 key 缺失时回退 project_path 并输出归一化键与标签。
- **D142–D146**：catalog 播种事务化；跨模型 alias 冲突拒绝；价格按时间戳而非字符串比较并校验 fetched-at；峰谷 windows/weekdays 结构校验；cache/reasoning 超出父集时钳制计费并返回 `invalidSubsets`。
- **D147 / D148 / D149 / D150**：告警阈值与日预算范围校验；周/月报表保留未开始活动到 `unknown` 桶；Nd 按本地日历日回退修复 DST 错位；CodeBuddy 空 credit 保持 null。
- **验证**：`npm test` 857/857；`verify:m7` 8/8、`verify:m10` 7/7、`verify:m14` 8/8、`verify:m16` 8/8、`verify:m17` 10/10。同步修正 m14/m16/m17 对 Markdown 下划线/连字符转义的过期断言。
- **未覆盖**：`verify:m19` 在活跃 collector 下仍出现导出后新增 source（12 vs 11）与 generated 漂移 1.3s；该脚本未冻结活库，属已知验证缺口，保留待 R20 隔离改造。

## 0.1.163 — 2026-12-01

R16 数据契约批：schema v22、四适配器升级重扫契约、提交后副作用隔离、恢复生命周期锁与报表/定价边界。

- **D120 / A16**：新增 `nextUpgradeVersion()`。WorkBuddy（parser+audit）、CodeBuddy、DSH、Miaoshou 在升级重扫遇到任一不可读文件时保留旧版本，下一轮继续重试；不再出现“版本已推进、旧行永远补不回”。
- **D121**：文件锁改为私有临时文件写完 PID 后用硬链接原子发布；空/坏 PID 锁按崩溃残留恢复，不再永久阻塞 ingest/restore。
- **D123**：serve 启动持有 `<db>.serve.lock` 至停机，restore 在同一锁内替换数据库；探测后的竞态窗口由锁裁决，失败方明确报 `serve_or_restore_active`。
- **D124 / A17**：事件提交后的 `onCommit`、ring/`onEvent`、维度写入改为可重试副作用；失败记入 run.error，但 cursor 照常保存。维度改从全部规范化事件推导，上一轮失败可由下一轮重复事件修复。
- **D128 / D129**：CodeArts `meta.json` 为 JSON null 时回退目录身份；Miaoshou 越界 `occurredAt` 计坏行而不是抛出整源异常。
- **D134 / D135**：项目过滤按 `(project_key, project_path)` 联合身份解析，不同路径的 NULL key 不再互相混入；积分合并移到 limit 截断之前，纯积分分组不再突破 limit 或打乱排序。
- **D141**：catalog、`upsertPriceRow` 与 schema v22 触发器三层拒绝负价；部分缺价（null）仍保留 D27 语义。迁移新增 `trg_model_price_nonnegative_insert/update`。
- **验证**：新增 12 条先红后绿回归（D120 四源、D121、D123、D124、D128、D129、D134、D135、D141）。`npm test` 848/848；`verify:m10` 7/7、`verify:m11` 14/14、`verify:m16` 8/8、`verify:m7` 8/8、`verify:m5` 6/6。`verify:m16` 同时修正了 Markdown 下划线转义后的过期断言。
- **未覆盖**：`verify:m26` 的真实 WorkBuddy 日志仍报 1 个 end-only message_id 超出当前 enqueue 窗口（活日志历史漂移，与本批代码路径无关），继续作为真实源审计缺口保留。

## 0.1.162 — 2026-12-01

修复 R15 四项 P0：备份命令的失败开放、导出覆盖备份，以及 CodeBuddy 轮转读取失败时的“只删不补”。

- **D117**：`backup --dry-run` 原先只在 `restore` 分支生效，普通备份会忽略它并真实执行 `VACUUM INTO` 与保留策略。现在无子命令时显式拒绝，提示 dry-run 仅属于 restore。
- **D118**：`backup` 内部的未知子命令原先会落到普通备份并退出 0。现在只接受无子命令或 `restore`，多余 positional 与拼错子命令都非零退出，且不创建备份目录。
- **D119**：CodeBuddy 在读取替换文件之前就登记 `rotatedFiles`，随后的读取/锚点/快照校验失败仍会让 ingest 先删除旧 usage/credit/activity。现在只有读取并通过快照校验后才登记；失败时保留旧 cursor，不授权删除。零字节替换没有内容可读，但空本身是成功结果，仍登记轮转以清理旧行。
- **D122**：导出保护原先不覆盖 `dataDir/backups` 与自定义备份目录。现在保护整个默认备份目录，并按备份/恢复快照命名模式拒绝任意位置的覆盖；快照字节保持不变。
- **验收**：五条回归先红后绿；新增 `D117`/`D118`/`D122` 于 `test/backup.test.mjs`、`D119` 两条于 `test/codebuddy.test.mjs`。`npm test` 836/836；`npm run verify:m10` 7/7 全绿。

## 0.1.161 — 2026-12-01

总览页把豆包活动粗估从筛选栏下方的一行小字提升为独立横带，不再藏在 11px 提示里。

- **问题**：0.1.160 重排总览后，“豆包粗估”只剩 `#filter-note` 里的 11px 灰字，且只报会话数与本次刷新增量（常为 +0），粗估 token 绝对量不可见，容易被当成该功能消失。
- **改法**：`renderOverview()` 在 `#ov-cards` 末尾增加占满整行的“豆包粗估”横带，读数取 `source.summary.activityReplayTokens`，副文写会话数、转录回放口径与非账单属性；无活动会话时显示 `— / 当前筛选下无活动会话`。六张核心读数卡片仍保持一行，`#filter-note` 原提示保留。
- **口径不变**：豆包活动粗估仍不进请求数、token、积分与账单，卡片明示“不计入请求 token 与积分”。
- **验收**：`npm test` 831/831（`test/dashboard.test.mjs` 新增卡片存在、读数与口径断言）；`npm run verify:ui` 82 项全绿。

## 0.1.160 — 2026-12-01

总览页按阅读顺序重排成三行两列，并把两块热力并到同一行。

- **布局**：第一行「今日分时总 token」+「模型调用量」，第二行「编辑器积分消耗」+「编辑器分布」，第三行「最近 7 天 × 时热力」+「日历热力 · 最近 6 个月」，「最近 12 条」仍独占末行。积分面板去掉下方明细表，单位写在条形标签里，不再重复一遍。
- **七天热力**：行标签只留周几——七天窗口里每个星期几恰好出现一次，日期是噪声；悬停提示与读数同步改成周几。
- **日历热力**：面板宽度低于 640px 时只画最近 3 个月（13 列），副标题注明“窄窗显示最近 3 个月”；窗口尺寸变化时按缓存的报表重画，不重新请求。宽度足够时仍是完整 6 个月。
- **验收**：`npm test` 831/831（新增一条布局契约）；`npm run verify:ui` 82 项全绿（UI-74 改为校验三行配对、周几行标签与日历可见列数）。

## 0.1.159 — 2026-12-01

总览页加载失败时不再一律提示“请确认 serve 已启动”。后台服务在跑、但跑的构建比页面旧时，接口回的是 400 `unknown_report_kind`，页面却按“进程没起”提示，把人引向错误的排查方向。

- **原因**：`api()` 抛出时丢掉了 HTTP 状态，只剩 `res.error` 文本，渲染层无从区分“端口没人监听”和“服务在跑但不认识这个报表”。
- **改法**：`api()` 把 `status` 挂到 Error 上；新增 `describeLoadFailure(err)` 按状态分派提示——400 且错误码为 `unknown_report_kind` 时提示“后台服务还是旧版本，不认识这个报表；请点「重启后台服务」”，其它 400 提示“请求被后台服务拒绝”，401/403 提示“凭据失效，请重启后台服务”，传输失败（status 0）才提示“请确认 serve 已启动”，其余带 HTTP 状态码。`refreshView()` 的 catch 改为走这个函数。
- **验收**：`npm test` 830/830（新增 `test/dashboard.test.mjs` 一条用例，直接执行 `describeLoadFailure` 断言五种分支文案与渲染层调用点）；`npm run gate:fast` 全过；`npm run verify:ui` 82 项全绿（顺带修掉 UI-65 的夹具竞态：库里有数据时自动刷新会在“强制渲染空库卡片”与“读取卡片”之间跑一次 `refreshView`，`hideGuide()` 把卡片抹掉；现在先停自动刷新再断言）。

## 0.1.158 — 2026-12-01

总览页从“两行 + 最近 12 条”改成三行两列：新增“编辑器积分消耗”与“日历热力 · 最近 6 个月”，原“周 × 时热力”改为固定最近 7 天。两个新面板都不随筛选条变动。

- **固定窗口**：新增 `src/report/fixed-window.mjs`。七天窗口是今天本地日往前推 6 天的 00:00 至此刻（168 格），日历窗口是今天所在月往前推 5 个月的 1 号 00:00 起（23–27 列，取决于今天在月中的位置）。窗口起始日之前的格子渲染成不可聚焦的占位格，不是“零用量的日子”。
- **报表层**：新增 `weekhours` 与 `calendar` 两个 kind（`src/report/kinds/weekhours.mjs`、`src/report/kinds/calendar.mjs`），注册进 `reportKinds` 冻结表后自动经 `/api/report?kind=` 暴露。两者只读 `config.timezone`，不读任何筛选 flag——切筛选时它们不动是设计意图。`buildReport()` 增加 `now` 注入点，测试可冻结时钟。
- **积分口径**：日历合并 `credit_event` 时沿用 hourly 的去重键 `(source, session_id, turn_id)`，避免与 `usage_event` 已计积分重复；单位经 `creditView()` 分列，多单位时不给合并总数。积分面板按“编辑器 × 单位”展开成行，多于一个单位时副标题写明“按积分单位分列 · 不折算金额”，条形与表格都可钻取到该编辑器的请求明细。
- **渲染层**：`renderHeatmapGrid` 抽成通用引擎 `paintHeatGrid()`，三块热力共用一套绘制、聚焦与读数口径，行标签、列数、标题与读数文案由调用方传入。选中态从单一 `state.rhythmSel` 改成按网格 id 分槽的 `state.heatSel[gridId]`；键盘契约保持一格 tab stop、方向键按行/列环绕、Home/End 到行首行尾，日历的占位格是 `span` 不是 `button`，方向键会跳过。日历固定按总 token 上色，不随“图表口径”切换。
- **验收**：`npm test` 829/829（新增 `test/views.test.mjs` 两条固定窗口用例）；`npm run verify:ui` 82 项全绿，新增 UI-74（日历单 tab stop、行标签为日期、副标题含固定窗口字样）与 UI-75（切到“今天”后积分面板跟着变，两块固定窗口文案不变）。

## 0.1.157 — 2026-12-01

修复吸附带进出模式的竞态：悬浮条与设置页两个入口连着切时，窗口会漏掉一次退出，或把用户刚拖到的位置重置掉。

- **根因**：`set-float-settings` 拿 `preDockRect` 的真假当“当前是否吸附”的替身，而 `enterDock()` / `leaveDock()` 自己又读写这个变量。两条入口（`desktop/renderer/renderer.js` 的 `btn-mode`、`desktop/renderer/dashboard.js` 的 `[data-floatmode]`）交错到达时，`settings.floatMode` 已经改成 `detailed` 而 `preDockRect` 仍非空，此后 `!preDockRect` 永不成立，窗口卡在“设置说没吸附、实际还留着吸附矩形”的状态；重复进入则会把 `preDockRect` 覆盖成吸附条自己的尺寸，退出后回不到原位。
- **修法**：新增 `desktop/dock-state.mjs`，把“目标模式 + 真实吸附态”收敛成一个动作（`resolveDockTransition({ floatMode, docked })` 返回 `enter` / `leave` / `none`）。主进程新增独立的 `docked` 状态位，`preDockRect` 退回它本来的含义——退出时要恢复的矩形。`enterDock()` / `leaveDock()` 各自幂等，重复同向请求是空操作；`leaveDock()` 先清状态再动窗口，窗口已销毁时也不会留下残留状态。
- **迟到的穿透**：退出吸附前渲染端会发一次 `mouseleave`，这条 IPC 常常晚一步到达，把刚退出的窗口重新设成穿透——UI-27 的偶发失败就是这么来的。`float-set-ignore` 现在只在“吸附中”或“用户确实保存了穿透偏好”时才允许打开穿透。
- **读回口径**：`float-pointer-state` 的 `docked` 改报窗口的真实状态，不再报 `settings.floatMode`。设置写入与窗口变形之间有时间差，验收脚本和设置页看到的是窗口此刻的样子。
- **渲染端**：模式切换后作废 `ignoreState` 本地缓存。`applyIgnore()` 靠这个缓存去重，留着旧值会让下一次“收回穿透”被吃掉，窗口真实穿透态与渲染端认知从此对不上。
- **验收**：`scripts/verify-ui.mjs` 新增 UI-27b，连点两次“详细”后比对窗口位置与宽度必须与吸附前一致（高度不参与——退出吸附本来就会按内容重新贴一次高度）。`test/dock-state.test.mjs` 覆盖状态收敛的四组组合、重复请求幂等，以及主进程确实接线。`npm test` 826/826，`npm run verify:ui` 80 项全绿。

## 0.1.156 — 2026-12-01

修复桌面主窗总览页右侧那条竖排的“数据截至”：页脚被当成了窗口右缘的一列，主区因此被挤窄。

- **根因**：`desktop/renderer/dashboard.html` 里 `#sidebar`、`#main`、`<footer id="data-through">` 是 `#app` 的三个平级子元素，而 `#app` 是 `display: flex` 的默认 row。页脚于是被排成最右一列，又因 `align-items: stretch` 拉满整列高度、内容贴顶，“数据截至 HH:MM:SS”就竖着排在窗口右缘。
- **修法**：新增 `#content` 包住 `#main` 与页脚，`#app` 变回“侧栏 | 内容列”两子元素；`#content` 自己是 `flex-direction: column`，页脚重新变回底部一行。`#main` 加 `min-height: 0`，让它在内容列里正常收缩滚动。
- **不变**：页脚仍常驻可见（UI-18 要求的“数据截至”不变），`id="data-through"` 与浮窗的 `id="float-data-through"` 一字未改；`#modal`、`#notices` 仍是 `position: fixed`，不受影响；浮窗域 `style.css` 的 `body.dock #app` 未动。
- **验收**：`scripts/verify-ui.mjs` 新增 UI-63b，用 `getBoundingClientRect` 断言页脚宽度不小于主区、高度小于 60px、顶部不高于主区底边；实测 footer {x:184,y:683,w:994,h:35}、main {x:184,y:0,w:994,h:683}。`test/ui-tickets.test.mjs` 新增结构守卫。`npm test` 822/822，`npm run verify:ui` 全绿。

## 0.1.155 — 2026-12-01

接入 WorkBuddy 每请求积分：同一份日志里早就记着每次调用的实扣积分，此前一直没读。

- **积分行来源**：日志除 `qua.end` 外还有 `[AcpUsagePublisher]  [AcpUsagePublisher] credit consumed source=stream sessionId=… requestId=… messageId=… credit=0.48` 一行一次调用。`messageId` 与 `qua.end` 的 `message_id` 完全相同，也就是 `usage_event.event_id`，可直接对齐到已入库的请求。
- **为什么另建 credit_event 而不写进 usage 行**：积分行稳定出现在 `qua.end` 之后（实测中位 13 行、最远 266 行），常常落在下一个 chunk，甚至下一个 tick。写成独立的 `credit_event`（`event_id=messageId`、`turn_id=null`、`credit_unit=workbuddy-credit`、`raw_ref=<relPath>:<lineNo>`）不需要跨 tick 回填，`INSERT OR IGNORE` 天然幂等，报表层已按 `credit_unit` 分列。
- **去重口径**：同一请求还有 `[CreditUsageSource]` 的 `modelUsage` / `rawUsage` 两行同值记录，直接忽略，只认 `credit consumed`（实测两者数值零冲突，`credit consumed` 每个 `messageId` 恰好一行）。`credit=undefined` 的 `SessionManager` 行不当作 0 积分入账，计入 `badLines`。
- **游标**：`PARSER_VERSION` 提到 3。旧游标（v2 或更早）读到后对该源全部文件重扫一次，此前被跳过但日志仍在的积分行一并补回；再跑一次 `bytesRead=0`、`rowsNew=0`，不形成重扫循环。
- **实测**：本机主库副本上补出 1006 条 WorkBuddy `credit_event`，合计 569.91 积分（2026-11-30 267 条 / 84.68；2026-12-01 739 条 / 485.23），其中 1005 条能 join 到 `usage_event`；`report credits --range 7d` 的 `credits_by_unit` 同时出现 `qoder-credit` 与 `workbuddy-credit`。`npm test` 822/822。
- **仍未接入**：`~/.workbuddy/workbuddy.db` 的 `session_usage.credit_json` 没有读。该表按轮次存积分快照，key 是 `conversation_request_id` 而非 `messageId`，且只覆盖近期会话；日志行信息更全，故本期不引入这条路径。

## 0.1.154 — 2026-12-01

修复 0.1.152 放宽日期前缀后“历史已丢弃行仍补不回来”的问题：解析器版本进入游标，语法放宽时自动重扫一次。

- **遗留缺口**：0.1.152/0.1.153 修好了单数字月日（`[2026/12/1 08:10:19.081]`）的解析，但游标里没有“解析器版本”概念。旧版本已经跳过的行，游标 offset 已推进到文件尾，新进程读到 unchanged 直接跳过，于是这些行永久缺失——本机 2026-12-01 的 WorkBuddy 用量在界面上一直是 0，而日志里当天有 521 条 `qua.end`（1.29 亿 tokens）。
- **修复**：workbuddy（含 workbuddy-intl）与 codebuddy 适配器新增 `PARSER_VERSION`，随游标持久化。读到旧版本（或无该字段）的游标时，对该源的全部文件做一次全量重扫：offset 归零、行号与 audit 重置，随后写回 `parserVersion: 2`。重扫不是 rebuild——已入库的行按 `event_id` 走 `INSERT OR IGNORE` 去重，只有旧解析器漏掉的行会被补进来，重复计数为 0。
- **触发条件写进注释**：只有当语法变更使解析器“接受旧版本拒绝的行”时才 bump 版本；纯增量字段变化不需要。
- **CodeBuddy 同步**：`codebuddy.mjs` 的 `rescan` 同样让 offset、行号基线、sibling 状态（requests/conversations/agentModels/steps/finishes）回到空，避免用旧状态解析整份文件。
- 验证：`npm test` 820/820；新增两条回归分别覆盖 WorkBuddy 与 CodeBuddy 的“旧游标 offset 已到文件尾 + 无 parserVersion → 重扫补回被丢弃行 → 再跑一次不重扫”。

## 0.1.153 — 2026-12-01

优化吸附带读数在窄窗口下的排版：数字不再折行，宽度不足时按优先级让位。

- **数字不折行**：数字与单位拆成两段，单位降为 62% 字号；`.th-value` 设 `white-space: nowrap`，吸附带拖窄时不再出现“3039.9”与“万”断成两行。
- **自适应宽度**：吸附带按 640 / 520 两档降级——先收走心电图，再收走“穿透中 · 悬停可操作”，入/出明细最后以省略号兜底；窗口拖宽后自动恢复。
- **明细简化**：读数副行改为 `入 X · 出 Y · N次`（原 `入 X / 出 Y · N 次请求`），为数字与心电图让出宽度。
- **主题兼容**：blueprint / sugar / forest 的纯色读数样式同步落到数字与单位两段，渐变主题不受拆分影响。
- 验证：`npm test` 全量通过，`npm run verify:ui` 真实 Electron 验收通过。

## 0.1.152 — 2026-12-01

修复 WorkBuddy（国内/国际）与 CodeBuddy 日志在每月 1–9 日采集不到数据的问题。

- **根因**：两款客户端的时间前缀月/日不补零（`[2026/12/1 08:10:19.081]`），适配器却要求月、日各两位。行本身解析成功，但时间戳为 null，入库层按 `missing ts_utc` 丢弃；游标已经推进，被丢的行不会重试。
- **修复**：workbuddy/codebuddy 解析器把月、日放宽为 `\d{1,2}`，小时/分/秒仍按两位匹配；各新增一条回归，覆盖单数字日前缀解析出正确 UTC。
- **补采**：本机 2026-12-01 已被丢弃的 94 条 WorkBuddy 事件（23,330,632 tokens）已通过回退当日文件游标重读补入。CodeBuddy 采集器显示的“不可用”是源目录没有任何日志文件（CodeBuddy IDE 自 11-27 后未再写日志），不是解析缺陷。
- **状态文案**：WorkBuddy/CodeBuddy 的 `discover` 现在区分“路径不存在”（仍为不可用）与“目录存在但没有日志文件”（新增 `empty` 状态，界面显示“未检测到日志”），并计入 `summary.empty`，不再让空目录冒充采集故障。
- 验证：`npm test` 818/818。

## 0.1.151 — 2026-11-30

修复推送前全量 gate 暴露的默认配置回归，并加固 Electron 验收脚本的隔离与确定性。

- **默认 source 可解析**（A13 回归）：删除 `defaultConfig` 与 `lens.config.example.json` 中未实现的 `codex` 源。此前未知 source 抛错会让真实 collector 每轮失败，导致 WorkBuddy/豆包追加事件与 SSE 全部停更；现在默认配置只包含已注册适配器。
- **回归证据**：qoder 默认配置测试改为断言所有默认 source 均可解析；M20 真实 Electron 验收恢复全绿，包括部分失败、停滞源、SSE、豆包增量、悬浮框与恢复流程。
- **验收脚本加固**：M20/M21 使用独立 Electron `--user-data-dir` 并清除宿主 `ELECTRON_RUN_AS_NODE`；M20 停滞夹具先写旧水位再阻止覆盖，M21 等待更新开关关闭真正落盘后再断言网络策略。
- 验证：`npm test` 815/815；`npm run verify:m20` 全绿；`npm run verify:m21` 8/8。

## 0.1.150 — 2026-11-30

完成 D83/S01/S02/S03 四卡对账：S02 确认早先已修并补强回归，D83、S01、S03 三处真实缺口在本版修复。

- **DST 日界**（D83）：本地日起点改为固定 wall-clock 基准上最多两轮 offset 校正，并用 `localDayKey` 确认候选瞬间属于目标日；date-only 上界改为“下一日本地起点减 1ms”。圣地亚哥回拨日不再落到前一天，纽约春日窗口为 23 小时、秋日 25 小时；圣地亚哥被跳过的本地午夜仍报 `RangeInputError`，上海口径不变。
- **报表页防嵌入**（S01）：CSP 增加 `frame-ancestors 'none'`，响应增加 `X-Frame-Options: DENY`；真实 Electron/CDP 帧树验证 iframe 未挂载 `/report`，原有 DNS 重绑定 403 证据保持通过。
- **请求体对账**（S02）：实现自 0.1.146 起已由 HTTP/MCP 共用按字节计长的 `readBody`；本版把多字节回归拆到 UTF-8 字符内部，并新增 65KB 中文载荷 413 断言。
- **请求异常边界**（S03）：HTTP 回调改为 async + 顶层 try/catch，异步路由拒绝也进入统一错误出口；畸形 URL 返回 400 `invalid_url`，未授权仍先返回 401，处理器异常返回 500 `internal_error` 且不回显内部消息。
- 验证：`npm test` 815/815；D83/S01/S02/S03 定向回归与真实浏览器帧树验收通过。

## 0.1.149 — 2026-11-30

完成全库审查 S09：凭据 stale 列表不再能写出解析器无法读取的元数据，已超长的历史 active 元数据也保留读取、刷新与撤销能力。

- **共享上限**：新增 `MAX_STALE_GENERATIONS = MAX_CHUNKS * 2`，解析与写入共用；写入前为新 pending generation 预留位置，达到上限时以 `credential_stale_limit` 拒绝，且不写 pending、chunks 或 active meta。
- **边界校正**：删除持续失败时，前 92 次 `set()` 成功，第 93 次被拒绝；原验收写“第 92 次”漏算了 pending 中额外保存的新 generation。拒绝后旧 active 仍可读取，meta 的 stale 保持 91 且 pending 不存在。
- **旧坏 meta 恢复**：正常解析失败后，仅对“结构合法但 stale 超长”的 active meta 启用恢复解析；`get()` 仍只读 active generation，`set()`/`delete()` 先按 meta 中已验证的 generation 精确删除 stale chunks，成功后再刷新或写 tombstone。无需枚举 Credential Manager 前缀，也不会静默丢掉损坏条目。
- **失败保持安全**：stale 清理失败时刷新返回 `credential_stale_limit`、撤销返回 `credential_store_error`，active 密钥仍可读；非法 generation、chunks、哈希或 JSON 仍失败关闭，全程不记录明文 secret。
- 验证：`npm test` 812/812；新增 5 条 S09 回归覆盖上限边界、超长读取/刷新/撤销、清理失败保留 active 与损坏条目拒绝。

## 0.1.148 — 2026-11-30

完成全库审查 S12：把账号外键从运行时默认行为改成显式、可验证的连接契约，并补存量孤儿清理迁移。

- **旧成因校正**：Node 22/24 官方文档中的 `DatabaseSync` `enableForeignKeyConstraints` 默认为 `true`，本机实测也为 1；原审查“SQLite 默认关闭所以项目未开”的结论不适用于项目支持的 Node 版本。风险仍在于项目未显式控制迁移期开关、未验证最终状态，且历史库可能残留孤儿。
- **v21 孤儿清理**：新增 `cleanup-account-orphans`，只删除 `account_sync_state` / `account_audit` 中找不到父账号的行，返回两类删除计数；迁移在单事务内执行，失败整体回滚，已发布迁移不改。
- **连接级外键契约**：`openDatabase` 先以 `enableForeignKeyConstraints:false` 打开并完成迁移，提交后再执行 `PRAGMA foreign_keys = ON`，读回不为 1 时以 `database_foreign_keys_unavailable` 失败；只读连接同样显式开启。
- **迁移报告**：`runMigrations` 返回 `{from,to,applied}`，v21 的 `removedOrphans` 可直接用于验收记录，不污染 JSON 输出或新增审计表。
- 验证：`npm test` 807/807；真实库只读 `VACUUM INTO` 副本从 v19 升到 v21，孤儿删除数 0/0、外键违规 0、账号删除级联通过，源库 mtime 不变；合成旧库验证每类孤儿各删 1 条、合法子行保留与失败回滚。

## 0.1.147 — 2026-11-30

完成全库审查排期 R14 的 21 张 P3 卡，收敛代码卫生、报表契约、转义边界与跨块适配器状态能力；无新增依赖。

- **代码卫生**（D96/D97/D116/A08/A12/A13）：PRAGMA 瞬时失败保留上次失效基线；校准写入尊重外层事务；schema v20 为复盘待办增加 SHA-256 `todo_key` 唯一索引，正常查询走索引且兼容历史空键；DSH 不再跨适配器 import；备份/恢复校验真实表名；适配器重复 id 与未知 source 明确报错。
- **报表与实时契约**（D107/D108/D110/D111/D112/D113）：matrix 严格遵守 limit；reconcile 的 estimatedModels 套用同一时间过滤；导出补齐 filters；未定价峰谷金额返回 null；热换间隔保留 active/idle 原 cadence；未来时间戳的停滞年龄钳到 0。
- **转义与校验**（D109/S13/S22/S23）：Markdown 表格单元格统一转义竖线、HTML 与控制字符；账号状态机拒绝原型链动作；本机报表页由 table 统一转义，仅显式 raw 富文本绕过；妙手错误文本先截断 4000 字符再脱敏，最终不超过 300。
- **状态机与文档**（D114/D115/S20/S21）：子代理只认句首角色声明；连续 undo 在写状态与审计前拒绝；README 明示 Windows chmod 不设置 NTFS ACL；未知账号撤销回归固定为 404 `account_not_found`。
- **跨块能力**（A09）：六个 chunked 适配器改用统一 JSON 游标边界，`resolveAdapters` 运行时断言 `parseState`/`serializeState`，游标输入输出均做对象校验与 JSON 往返。
- 验证：`npm test` 804/804；`npm run gate:fast` 的代码、文档与临时夹具检查通过，唯一未通过项是 M27 真实 CodeBuddy 日志 reconciliation——本机日志日期目录当前为空，源返回 `source unavailable`；M27 临时夹具 6 项全过。

## 0.1.146 — 2026-11-29

完成全库审查排期 R13 的 11 张架构卡，按六次抽取分别提交；本版只做结构与边界收敛，不改报表、采集与 API 的可观察行为。

- **适配器公共层**（A03）：新增 `adapters/util.mjs`、`walk.mjs`、`line-source.mjs`，统一数值转换、通用递归发现、完整行切块/offset/anchor；SQLite identity 与 rebuild 判定并入 `sqlite-source.mjs`，四源 `projectKeyFromPath` 收敛到 `report/project-key.mjs`，DSH 不再跨 import raccoon。
- **文件状态统一**（A04）：DSH 接入 `inspectFile/readFileSnapshot/assertFileSnapshot`，游标新增 identity/head/anchor/anchorOffset；anchor 落在最后一个好帧边界，torn frame 原位补全不会误判轮转。豆包工作改用统一 `isReplacement` 并补提交前快照校验。
- **报表分桶去重**（A02）：新增 `report/buckets.mjs`，cost/matrix/billing 的 8 条 UTC day/hour/minute SQL 共用表达式，别名、CAST、MIN 与 GROUP BY 序号保持不变。
- **报表引擎拆分**（A01）：14 个 `report/kinds/*.mjs` 覆盖 18 类报表，`engine.mjs` 只保留过滤上下文、查询、维度、导出与注册表分发；单报表可独立构建，未知 kind 继续返回 400 `unknown_report_kind`。
- **服务端路由与错误**（A05/A06/A07）：新增可枚举 `server/routes` 注册表与通用 `HttpError`；HTTP 与 MCP 共用按字节计长的 `readBody`，JSON 语法错统一 400，超大请求统一 413，错误分类不再依赖消息前缀。
- **CLI 与原子写**（A10/A11）：命令帮助与分发统一由注册表生成；配置与桌面设置共用 `writeAtomic`（唯一 tmp、mode 0600、fsync、rename、EPERM 重试），配置的 SQLite 跨进程锁保留在外层。
- **事件插入与跨进程互斥**（A14/A15）：直接消费 `INSERT ... RETURNING id` 的返回行，仍按 500 条批量回读以取得 AFTER TRIGGER 改写后的真实值；通用文件互斥 helper 同时服务 restore 与 ingest，CLI/serve 的采集外层增加 `${dbPath}.ingest.lock`，忙锁通过 `run.error` 重试。
- 验证：`npm test` 790/790；18 类报表固定夹具 JSON 与改造前逐字节一致；`npm run gate:fast` 全绿。`src/` 总行数 18,673 → 18,519，平均文件长度 212 → 165 行，最大文件 1,314 → 1,269 行；文件数 88 → 112，是按模块拆分的结果。

## 0.1.145 — 2026-11-29

修复全库审查排期 R12 的 15 张安全与桌面卡：统一错误出口、收紧请求入口、补齐凭据崩溃恢复、限制 LLM 外发，并把桌面 IPC、导航与设置写入变成默认安全路径。

- **错误响应只给稳定码**（S04/S05）：JSON 语法错从 500 改为 400 `invalid_json`；服务端 500 统一 `internal_error`，MCP 统一 `internal_error`，内部 message 只进服务端日志。报表非法范围、未知 kind、TODO 冲突等保留 400/404/409，但不再回传内部描述。
- **MCP 与 HTTP 同尺**（S06/S07）：MCP 直接复用 `trustedLoopbackSource`，拒绝 `Origin:null`、错协议、错端口、恶意 Host 与 cross-site；九个 API POST 统一经过 `requireJson`，非 `application/json` 返回 415 `invalid_content_type`。
- **凭据进程与崩溃恢复**（S08/S10）：PowerShell 只从 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 启动；写入前先落独立 `:pending` 标记，chunk 完成后才写 active meta，失败清理新代与 pending，删除会回收崩溃遗留的新代，旧 active 凭据在刷新失败时仍可读。
- **脱敏成为纵深防御**（S11）：`redactAccountText` 改为敏感词包含匹配，覆盖 `secret_key`、`private_key`、`x-api-token`、`session_token`；account service 的错误 cause 在创建时脱敏，对外仍只给白名单 code。
- **LLM 外发边界与真实文档**（S14）：默认只允许 `127.0.0.1`/`localhost`/`::1`；远程端点必须 `recap.allowRemote=true` 或 `--allow-remote-llm`，CLI 与 Markdown 标注真实目的地。请求禁止重定向，system/prompt 外发前统一脱敏。
- **recap Markdown 全量转义**（S15）：项目、来源、模型、标题、文件、待办、技能、LLM 目的地与错误文本统一过 `mdEscape`；模型正文仍保留 Markdown。
- **桌面默认安全**（S16/S17/S18）：31 个 renderer IPC 通道统一经 `guard(handler)` 与 `trustedSender`；增加单实例锁与第二实例聚焦；双窗在加载前安装 `setWindowOpenHandler(deny)` 和仅允许自家入口的 `will-navigate`。
- **设置原子写与退出 flush**（S19）：同目录唯一 tmp、`mode 0o600`、fsync 后 rename，失败保留旧文件并清理 tmp；主进程 150ms 尾部防抖，退出前强制 flush。
- **备份与恢复边界**（D76/D79）：备份删除逐项尝试，成功项继续，失败聚合 `backup_prune_failed`；恢复快照按 realpath 限定在 backupsDir 内，拒绝 `..`、外部绝对路径、同前缀兄弟目录与目录联接逃逸。
- 验证：`npm test` 774/774；新增 server/MCP/recap/restore/credential/redact/backup/desktop 安全回归；`npm run gate:fast` 全绿。

## 0.1.144 — 2026-11-29

修复全库审查排期 R11 的最后两张卡：错误率把未知状态当失败，以及日预算告警的时区与并发去重不一致。

- **未知状态不再污染错误率**（D74）：错误率只统计 `error`、`interrupt`、`cancelled`、`manualStop`、`content_filter` 这些已知失败状态；`unknown` 与未识别状态仍保留在窗口分母中，但不算失败。Qoder / ZCode 未记录状态的请求不再制造恒 100% 的错误率。
- **告警日界跟随配置时区**（D81）：`insertAlert()` 新增 `timezone` 选项，未显式传 `ts_local_day` 时按配置时区计算；采集器把 `config.timezone` 传入存储层。
- **日预算最终去重改成单语句**（D81）：`daily_budget` 插入改为一条带 `WHERE NOT EXISTS` 的 `INSERT ... RETURNING id`，把“查重 + 插入”合成原子语句；重复时返回 null，采集器不再发送重复通知。评估阶段的 `alertExistsToday()` 仍用于提前跳过，但不再充当并发安全边界。
- 验证：`npm test` 760/760；`test/alerts.test.mjs` 新增 2 条回归（成功/失败/无状态三类口径、非默认时区日界与同日重复插入）；`npm run gate:fast` 全绿。

## 0.1.143 — 2026-11-29

修复全库审查排期 R10 的剩余 11 卡：报表的币种、top-N、排序、项目键、会话键与积分口径，CLI 的 limit 和退出码，以及复盘 TODO 的规则与身份。

- **零金额不再污染币种**（D89）：`addAmount()` 在归零时删除币种桶，`currencySet()` 同时过滤零值；成本行只在金额非零时把币种加入集合。此前“CNY 正数 + USD 零价”会把单币种合计变成 null。
- **top-N 只在合并后截一次**（D90）：session 与通用报表不再先对 usage/activity 各自 `LIMIT`，而是取全部分组、合并排序后再 `slice`；活动聚合新增 `limit=null` 的无截断模式。
- **limit 边界统一钳制**（D91/D99）：新增 `normalizeLimit()`，报表、活动、成本、矩阵和告警存储共用；CLI `alerts --limit` 改走 `numberFlag`。`-1` 钳到 1，`NaN` 回退默认值，不再直达 SQLite 或 `Array.slice`。
- **跨币种不混算排序**（D92）：新增 `compareAmountRows()`，只有同币种且都有单币种金额时才按金额排序，否则按 token 排序；成本与矩阵共用，删除“取各币种最大金额再比较”的量纲混算。
- **项目键不再误合并**（D93）：归一化后的完整路径键按盘符前缀保护，不再被当作另一个更长键的短名后缀合并；普通短名仍可在唯一命中时合并。
- **会话元信息键无歧义**（D94）：session 报表的元信息 Map 与查找键从 `source:session_id` 改为 `JSON.stringify([source, session_id])`，冒号不再能制造碰撞。
- **同轮次积分只计一次**（D95）：小时报先收集 `credit_event` 的轮次键，usage 侧命中同一轮次时不再重复加积分；token 与请求数仍照常累计。
- **shutdown 优雅收口**（D100）：serve 关闭加 `shuttingDown` once 守卫，停止备份、采集、复盘与 MCP，关闭服务器并清理认证文件后设 `process.exitCode`，移除强制 `process.exit(0)`。
- **LLM 失败不再伪装成功**（D101）：`recap --llm` 润色失败仍输出骨架与错误详情，但摘要 `ok=false` 且进程退出码为 1。
- **TODO 规则与完整身份**（D75）：规则改为显式标记或“延期词 + 动作词”，不再把“下次会议”当待办；schema v19 新增 `text_hash`，以完整原文 SHA-256 去重，展示引文仍保持 60 字。迁移重建 `recap_todo`，保留旧行 id，并同步改写 `recap_todo_state` / `recap_todo_audit` 的旧键，已有确认状态与审计不丢失。
- 验证：`npm test` 758/758；新增 `test/r10-reports.test.mjs` 8 条、`test/r10-cli.test.mjs` 3 条、`test/r10-recap.test.mjs` 2 条与 schema v19 迁移回归 1 条；`npm run gate:fast` 全绿。

## 0.1.142 — 2026-11-29

修复全库审查排期 R9 的剩余 14 卡：采集侧的时间、游标与快照判定，存储侧的触发器回读、迁移与连接释放，以及配置路径和实时序号的一致性。

- **活跃文件不再被快照守卫卡死**（D84）：`assertFileSnapshot()` 只拒绝替换、截断和同大小改写，纯追加不会让已读前缀失效；小于 256 字节的文件也不再因为头摘要随追加变化而误判轮转。`readFileSnapshot()` 允许读取期间追加，但文件缩小或头窗口被替换仍明确失败。
- **中间状态按活跃请求保护**（D85）：CodeBuddy 的请求、会话、模型与步骤地图在达到上限时保留仍被未完成步骤引用的键，其余按最近使用顺序淘汰；跨 tick 的模型归属与时长不再因为地图截断降级。
- **时间与游标口径补齐**（D82/D86/D88）：CodeArts 无时区时间按配置时区解释；豆包工作只要还有未消费尾行，即使文件大小和 mtime 不变也会重读；MiniMax 与 Qoder CN 积分统一归一秒、毫秒、微秒时间戳，越界值仍记坏行。
- **根层跳过名单生效**（D87）：Qoder 扫描对根目录同样应用 `node_modules`、`.git`、`canvases`、`memory` 跳过规则。
- **插入结果真实且消除 N+1**（D77/D106）：`INSERT ... RETURNING id` 收集本批主键，再每 500 条一次回读完整行。审查建议的 `RETURNING *` 实测不包含 `AFTER TRIGGER` 的后续改写，因此本版保留分批回读，确保 `credits_excluded` 等触发器结果与库内一致，同时把逐行 `SELECT *` 降为批量查询。
- **恢复真正执行待迁移**（D78）：旧快照替换目标库后先运行迁移，再校验业务表计数；返回 `migratedFrom`，迁移可能改变历史数值，因此校验不再要求迁移前后的聚合金额逐值相同。
- **schema 校验覆盖全部现役表**（D80）：必检表清单补齐积分、活动、账号、复盘与待办工作流表；版本号已到最新但缺表时直接报 `database_schema_invalid`，不再静默跳过。
- **ingest 异常也关连接**（D98）：CLI 采集路径改为 `try/finally`，任一来源抛出异常时仍释放数据库连接。
- **配置路径钉定且报错带路径**（D103/D104）：CLI 在分发命令前解析一次配置文件路径，后续读与写共用该路径；损坏配置统一报 `invalid config JSON: <path>`，不再裸抛 `SyntaxError`。
- **实时序号可识别截断并跨重启续接**（D105）：ring buffer 新增 `truncated`、`firstSeq` 与 `hasGapSince()`，快照和健康端点同步暴露；serve 启动时以库内最大事件 id 初始化序号，重启后不再从 1 重放。
- 验证：`npm test` 744/744；新增 `test/r9-adapters.test.mjs` 7 条与 `test/r9-storage.test.mjs` 5 条，另补 Qoder CN 秒/微秒回归 1 条；`npm run gate:fast` 全绿。

## 0.1.141 — 2026-11-29

修复全库审查排期 R8 的最后五卡：SSE 广播对慢客户端与已断连接没有任何保护，实时缓存不认日期，采集面板的全表聚合被每秒版本号打穿，复盘游标版本失配时计数翻倍，无完整记录的文件每 30 秒被整份重读重解。

- **慢客户端不再撑爆写缓冲**（D68）：`src/realtime/server.mjs` 把裸 `Set` 换成 `createClientSet()`，注册 `error`/`close` 监听，写入前跳过 `destroyed`/`writableEnded`，`writableLength` 超过 `MAX_CLIENT_BUFFER_BYTES`（1MB）即剔除并销毁该连接。三条广播与 15 秒心跳共用同一出口，心跳顺带清理死连接。此前一个半死的 socket 会永远留在集合里，`res.write` 也没有任何 error 监听。
- **相对窗口按本地日换键**（D69）：实时结果缓存的 key 只有 pathname 与查询串，`range=today` 的 since 却是取值时刻的本地零点，跨午夜且无写入时会一直返回前一天的窗口。新增 `clock` 注入项与 `dayScopedUrl()`/`relativeWindow()`，`/api/report`、`/api/recap`、`/api/query`、`/api/credits` 四处在无显式 `since`/`until` 且 `range` 为 `today`/`Nd` 时把 `_day` 并入 key。显式时间窗不受影响，仍按数据版本失效。
- **面板数字按 TTL 而不是按版本刷新**（D70）：`src/realtime/collectors.mjs` 新增 `SOURCE_STATS_TTL_MS`（5000）与 `createCollectorStatsCache()`，把 `buildSourceStats` 与另外两处每请求全表聚合（`source_state` 全表、`activity_session` 分组）收进 5 秒 TTL。活跃采集期每次提交都会 bump dataVersion，按版本缓存的命中率实际为零，等于每个 `/api/collectors` 请求扫三遍全表。
- **不可用游标清行而不累加**（D71）：`src/recap/store.mjs` 的 `collectRecap` 此前丢掉了 `loadCursor` 返回的 `needsReset`。版本匹配但文件表不可用的游标无法迁移，于是 `prev` 为空、`reset` 为真，而 `clearSession` 只在 `rebuild` 时执行，`applyRows` 就在旧行上继续累加，每轮翻一倍。新增 `resetRecapRows()` 把三张表的删除与游标重写放进同一事务，`rescan` 与 `needsReset` 两条路径共用。
- **无完整记录的文件也推进游标**（D72）：`src/recap/expanded-store.mjs` 的 `if (!text) continue;` 让没有完整记录的文件既不写游标也不记快照指纹，`unchanged` 判定于是永不匹配，dsh 的会话文件（每次读都要整份解压解码）每 30 秒被重读一遍。现在空文本走一条只落游标、不动事实的路径（`filesIdle` 计数），`unchanged` 改按快照 `size` 而不是读取偏移比较。
- 验证：`npm test` 732/732；新增 `test/live-cache.test.mjs` 3 条（D68 死连接与积压连接、D69 跨午夜换键且显式窗口不受影响、D70 TTL 内零重扫与到期追平）、`test/recap-store.test.mjs` 1 条（D71 重置后计数不翻倍且第二次为纯跳过）、`test/recap-expanded.test.mjs` 1 条（D72 半行文件第一轮 idle、第二轮跳过、补全后从原位移继续读）。
- 行为变更：`/api/collectors` 的数字最多滞后 `SOURCE_STATS_TTL_MS`（5 秒）。这是把「每请求三次全表聚合」换成「每 5 秒一次」的代价，面板本来就是状态视图而非账本。

## 0.1.140 — 2026-11-29

修复全库审查排期 R8 的第十卡：快照的活跃会话窗口只在有人拉 `/snapshot` 时才裁剪，只轮询 `/api/report` 的会话会把进程生命周期内每一条事件都留在内存里。

- **窗口在写入路径也裁剪**：`src/realtime/snapshot-state.mjs` 抽出 `pruneWindow()`，读路径与写路径共用同一条 `ts_utc >= now - ACTIVE_WINDOW_MS` 判定；`apply()` 在 push 后每 `WINDOW_PRUNE_EVERY`（64）次触发一次裁剪，`snapshot()` 仍每次裁剪并把计数器归零。选摊还而不是环形结构，因为窗口的边界是时间不是条数：环形只能丢最旧，回答不了“这条还在活跃窗口内吗”，而 `activeSessions` 必须严格按 5 分钟切。
- **实测 24 小时**：每秒 10 条、共 864000 条事件、每小时一次快照读取，`global.gc()` 后取样。窗口峰值 3041 行（理论上界 3000 + 64 = 3064），RSS 从 48.0MB 升到 114.8MB 后逐小时持平，heapUsed 全程稳定在 4.6MB；关掉写路径裁剪的对照组 heapUsed 从 4.2MB 线性涨到 112.1MB、RSS 从 115.8MB 涨到 241.2MB，即修复前每天约 +108MB 的无界增长。
- **可观测面**：`ACTIVE_WINDOW_MS` 与 `WINDOW_PRUNE_EVERY` 改为具名导出，状态对象多一个 `windowSize()`（只供回归观测，生产路径不读）。
- 验证：`npm test` 727/727（新增 `test/live-cache.test.mjs` 3 条：只 apply 不 snapshot 时窗口有上界且读一次即收拢到活跃行、86400 条 24 小时长跑窗口有上界且 totals 仍全量计数、写路径裁剪与 SQL 重算的 `activeSessions` 逐字段一致）。

## 0.1.139 — 2026-11-29

修复全库审查排期 R8 的第九卡：CLI 解析器只看 `--` 前缀判断 flag 是否带值，于是布尔 flag 会把后面的位置参数当成自己的值，`--json=false` 也仍是真值；同时任何拼错的参数都被静默忽略。这一版把“每个命令有哪些 flag、哪些是布尔”变成显式声明，解析器按声明消费。

- **布尔 flag 不再吞位置参数**：`report --json cost` 原先把 `cost` 当成 `--json` 的值，位置参数为空，报表类型退回默认的 `source`。现在布尔 flag 只从 `=` 形式取值（`--json=false` 才是关闭），后面的 token 一律进 positional，`cost` 回到报表类型的位置。
- **解析规则搬到 `src/cli-args.mjs`**：`COMMAND_FLAGS` 是一张 Map，15 个命令各自声明接受的 flag 集合；`BOOLEAN_FLAGS`（12 个）同时服务 `=` 与空格两种形式，全仓只有这一份真值判断，不再出现“解析器一套、命令自己再判一套”。`cli.mjs` 里原有的 `BOOLEAN_FLAGS`、`coerceFlagValue`、`parseArgs` 三份定义与手写的 `COMMANDS` 字面量一并删除——命令列表现在只有 `COMMAND_FLAGS` 一处来源。
- **未知参数报错而不是静默无效**：`--dryrun` 这类拼错过去直接退出 0、什么都没做；现在抛 `CliUsageError`，只打印一行消息（不打印 stack）、退出码 1，近名拼错还会提示 `did you mean --dry-run?`。未知命令仍走原来的 `unknown command: x` 文案，不会被误报成 flag 错误。
- **取值 flag 缺值也报错**：`--limit --json` 原先让 `limit` 变成字符串 `"--json"` 并吞掉后面的 flag，现在直接报 `--limit expects a value`。
- **删掉一处手工兜底**：`backup restore` 原来自己检查 `apply`/`dry-run` 是不是布尔，现在解析阶段就保证只可能是真布尔，那段可以删。`--apply=yes` 的报错文案变成 `--apply expects true or false, got "yes"`，仍命中既有断言。
- 验证：`npm test` 724/724（新增 `test/cli-flags.test.mjs` 17 条，含逐命令表格化断言与全 flag 往返）；`npm run gate:fast` 全绿；另用一次性脚本扫过 test/scripts/desktop/src 里 35 处字面量 CLI 调用，只有测试自己构造的两个负例被拦，没有真实调用点被误杀。
- 行为变更：布尔 flag 的空格形式（`--apply true`）现在把 `true` 留在位置参数里——吞掉下一个 token 正是本版要消灭的行为。全仓无此写法，需要时写 `--apply=true`。

## 0.1.138 — 2026-11-29

修复全库审查排期 R8 的第六至八卡：ZCode 的查询依赖 `session` 表却只校验 `model_usage`，假日日历只覆盖 2026 年却对任何年份都照常判峰谷，以及日历里没有调休补班日导致长假前的周六被按低谷计价。

- **ZCode 缺表降级而不是每 tick 失败**：`src/adapters/zcode.mjs` 的 `discover` 现在同时检查 `session` 表并把结论作为 `hasSession` 传下去，`readIncremental` 不信任 discover 的快照、读前按活 schema 重新选 SQL（有表走 `LEFT JOIN`，无表走 `NULL AS project_id`），所以 discover 与 read 之间删表也不会炸。缺表时源仍 available，但 `errors` 里带一条 `session table missing: project attribution is unavailable`，行照常入账、`project_key` 为 null，`last_error` 可读，恢复后项目归属自动回来。
- **日历说不清的日期不再猜峰谷**：`src/pricing/cost.mjs` 的 `canSplit` 增加 `holiday.covered` 条件——时区不在日历内、或年份尚未发布节假日安排时，该笔按平价计，`peakContext` 同时透出 `calendarCovered`、`isHoliday`、`isMakeupWorkday`。原先 `covered: false` 只是记在一个汇总布尔里，金额照样按“猜的档位”算出，报表却看不出哪一行是猜的。
- **行级标记而不只是汇总位**：`src/report/cost.mjs`、`matrix.mjs`、`billing.mjs` 各加 `peak_calendar_covered`（null 表示该行没有峰谷价目、问题不适用）与 `summary.peakCalendarUncoveredRows`；matrix 与 billing 用 `peak_rule_groups` / `calendar_uncovered_groups` 计数而非布尔，两个项目 cell 合并后仍能回答“这一格猜没猜过”。CLI 三种报表加“峰谷日历”列与统一的 `calendarNote()` 汇总句，桌面端 cost / matrix / billing 三页同口径。
- **调休补班日进日历**：`pricing/holidays.json` 升到 `version 2026.11.29` + `schema 2`，按国办发明电〔2025〕7号原文补入 2026 年六个调休上班日（`2026-01-04`、`02-14`、`02-28`、`05-09`、`09-20`、`10-10`），`source` 从转载页换成 gov.cn 原文。`src/pricing/holidays.mjs` 加载时校验每条调休（格式、年份是否在覆盖范围、与法定假日冲突则假日优先），并导出 `HOLIDAY_CALENDAR_SCHEMA` 与 `HOLIDAY_CALENDAR_WARNINGS`——旧日历文件仍可加载，schema 不匹配给 warning 而不是崩。
- **`periodFor` 接受调休信号**：`src/pricing/peak.mjs` 的 `periodFor(rule, dow, hour, { makeupWorkday })` 让调休压过 weekday 列表。少了这一层，调休上班的周六会被判成低谷，价格直接对半。
- 验证：`npm test` 707/707；`npm run gate:fast` 全绿；`test/pricing.test.mjs` 新增六条回归（时区不可描述、年份未覆盖、行级标记区分覆盖与猜测、调休周六按高峰计价、`periodFor` 第四参、日历自带 schema 与调休声明），`test/zcode.test.mjs` 新增两条（缺表仍读出行、`ingestSource` 降级后恢复）。

## 0.1.137 — 2026-11-29

修复全库审查排期 R8 的第五卡：妙手（miaoshou）在一条完成事件只带单侧 token 时把整条记录丢掉，已经消耗的那一侧随之归零；同时 minimax 与 zcode 对同一情形各自处理成第三种口径，三家源的 token 总量无法互相校验。

- **单侧 usage 保留而不是丢弃**：`src/adapters/miaoshou.mjs` 的守卫从“任一侧缺失即记坏行”改为“两侧都缺才记坏行”，缺失的一侧记 0，事件本身照常入库。丢整条等于把真实发生过的 input 消耗抹成零，而记账的本意是宁可标低可信度也不要凭空消失。
- **用 `token_quality = mixed` 表达部分实测**：三家适配器都在 raw 上带一个 `incomplete` 标记，normalize 时据此写 `mixed`（`CONTEXT.md` 里 recorded / estimated / mixed 三个合法值之一，此前没有任何适配器使用）。没有新增枚举值，也不需要改 schema。
- **三家口径对齐**：`src/adapters/minimax.mjs` 原先只对 input 缺失记 0、output 缺失仍丢整条，现在同样是双侧判定；`src/adapters/zcode.mjs` 原先单侧写 null，而 null 与“该源根本没有这一列”不可区分，现在写 0 + `mixed`，`total_tokens` 回退成 `computed_total_tokens ?? input + output`，`output_tps` 仍只在真实 output 存在时计算。
- **报表口径能区分**：`src/report/engine.mjs` 的 `buildExportMeta` 新增 `incompleteRatio`（`mixed / total`），`src/cli.mjs` 的 CSV 与 Markdown 水位注释同步输出 `incompleteRatio=`。它与 `estimatedRatio` 分开统计——mixed 不是估算，不能抬高估算率，但也不能混进干净实测。
- 验证：`npm test` 700/700；`npm run gate:fast` 全绿；新增 `test/token-quality-partial.test.mjs` 九条回归（三家各一条单侧用例、一条三家一致性用例、两侧都缺仍记坏行、完整行仍是 recorded、导出水位能分开 mixed 与 estimated），并同步更新 `test/miaoshou.test.mjs` 与 `test/cli.test.mjs` 的既有断言。

## 0.1.136 — 2026-11-29

修复全库审查排期 R8 的第四卡：Qoder 会话文件轮转时只清 `usage_event` 与 `activity_session`，`credit_event` 留在库里，上游已经消失的轮次继续计费。

- **轮转分支补清积分行**：`src/store/ingest.mjs` 的轮转分支新增对 `deleteCreditsByRawRefPrefix(db, adapter.creditSource ?? adapter.id, relPath + ':')` 的调用，与 `usage_event`、`activity_session` 在同一事务里按文件前缀删除。删除是**无条件**的——本轮没有产出积分行也必须清掉上一份文件写下的行，否则“本轮没数据”会被当成“本轮不用清”。
- **新增导出**：`src/store/credits.mjs` 增加 `deleteCreditsByRawRefPrefix(db, source, prefix)`，与 `deleteEventsByRawRefPrefix` 一致地用 `instr(raw_ref, ?) = 1` 做前缀匹配（按 code point 比较，非 BMP 路径不会被 UTF-16 长度截断）。
- **轮转分支补积分回写**：原分支只在事务提交后 `upsertCreditEvents`，而 rebuild 分支是在事务内做的；现在轮转分支也在事务内 upsert，积分插入失败会连同清理一起回滚，不会留下“积分删了但新行没进来”的空账。
- 验证：`npm test` 691/691；`npm run gate:fast` 全绿；新增 `test/ingest-rotation-credits.test.mjs` 四条回归（轮转后消失轮次的积分行被清、未轮转文件的积分行保留、插入失败时清理一并回滚、rebuild 分支的按文件范围清理行为不变）。

## 0.1.135 — 2026-11-29

修复全库审查排期 R8 的第三组两卡：Qoder 校准把每条样本都存进 cursor 导致无界增长，以及三个上游 SQLite 源在编辑器持写锁时直接采集失败。

- **校准样本改为有界窗口（cursor 不再无界增长）**：`src/qoder/calibration.mjs` 新增 `SAMPLE_WINDOW = 500`、`pushPair()` 与 `cloneSums()`。因子与样本数本来就来自 O(1) 的累计和，只有喂偏差统计的原始对需要留存，因此每次 push 后立刻裁掉窗口外的样本；旧版留下的超大 cursor 在下一轮自动收敛，不需要用户重建。实测真实库里 `qoder` 的 cursor 已达 340177 字节而样本只有 69 对，完全按记录数线性增长。
- **旧 cursor 不再被下一轮改写**：`src/adapters/qoder.mjs` 的 `{ ...prevSums }` 只复制顶层，bucket 仍是同一对象引用，`accumulateRecords` 原地修改会连带改写调用方手里的"上一份已提交状态"，重试路径因此会看到被重复计入的样本。改为 `cloneSums(prevSums)` 逐 model 深拷贝 bucket 与两个样本数组。
- **三个上游 SQLite 源统一等待写锁**：新增 `src/adapters/sqlite-source.mjs`，`SOURCE_BUSY_TIMEOUT_MS = 5000` 一处定义，`openReadOnlySource()` 统一完成只读打开、`PRAGMA busy_timeout` 设置与读回校验，并主动查一次 `sqlite_master` 提前取读锁——实测 `DatabaseSync` 构造与 pragma 读回都不取锁，只有真正触碰数据库的语句才会，所以"等编辑器"和"报出是哪个源超时"必须收敛在 open 这一处。`zcode`、`qoder-credits`、`miaoshou` 三处 `openSource` 全部改走它，miaoshou 原本单独设的 2000ms 并入统一常量。
- **超时错误说得清是哪个源**：`describeBusyFailure()` 只包装 `SQLITE_BUSY`（`errcode === 5`），消息形如 `zcode is locked by another process: waited 5000ms for the write transaction to finish (SQLITE_BUSY)`，并带 `code: "sqlite_source_busy"` 与 `source` / `busyTimeoutMs` 字段，从 `source_state.last_error` 就能直接看出是等待超时而非 schema 不兼容。
- 验证：`npm test` 687/687；`npm run gate:fast` 全绿；新增 8 条回归——`test/qoder-calibration-window.test.mjs` 四条（窗口满后 cursor 停止增长、因子仍覆盖全量样本、上一轮 cursor 不被改写、超大旧 cursor 被裁剪而非触发重建），`test/sqlite-source.test.mjs` 四条（两个源都等得住编辑器写锁、超时错误带源名与超时值、三源共用同一常量且只读连接仍只读）。实测未设 `busy_timeout` 时持锁下 29ms 即 `database is locked`，设 3000ms 后等到持锁者提交才成功读取。

## 0.1.134 — 2026-11-28

修复全库审查排期 R8 的第二组两卡：并发下先读后写的批量 upsert 会被 `SQLITE_BUSY_SNAPSHOT` 整批打回，以及 activity 第二个唯一索引让行静默消失。

- **先读后写的批量操作改用 `BEGIN IMMEDIATE`**：`src/store/credits.mjs` 与 `src/store/activity.mjs` 的批量 upsert 都是"先按主键查旧行、再决定插入还是更新"，此前用 deferred `BEGIN`。WAL 下读快照一旦建立，其他进程提交后本次写立即返回 `SQLITE_BUSY_SNAPSHOT`——这个返回码不会询问 busy handler，`busy_timeout=5000` 完全失效，整批 ROLLBACK，采集轮次直接失败。改为提前取写锁后，同样的争用会在 `busy_timeout` 内等待，然后读到最新数据继续。
- **`activity_session` 的第二个唯一索引不再吞行**：该表除 `PRIMARY KEY(source, session_id, agent_id)` 外还有 `UNIQUE(source, raw_ref)`，`INSERT OR IGNORE` 对两种冲突都返回 `changes === 0`，旧代码一律 `continue`，行既没进表也没进任何计数器。现在插入被忽略时按 `raw_ref` 回查：同一源文件换了 `(session_id, agent_id)`（会话重命名、切换 agent）就把行搬到新主键并计 `updated`；查不到冲突来源则记入 `bad`，不再无声丢弃。
- 验证：`npm test` 679/679；`npm run gate:fast` 全绿；新增 3 条回归（`test/db-busy.test.mjs` 两条"有读再写"的并发用例，`test/activity.test.mjs` 一条 `raw_ref` 冲突搬行用例）。两条并发用例做过反向验证——把 `BEGIN IMMEDIATE` 改回 `BEGIN` 后都在约 170ms 内抛 `database is locked`，而非等满 `busy_timeout`。

## 0.1.133 — 2026-11-28

修复全库审查排期 R8 的首组三卡：Qoder 采集的畸形行静默丢弃、兜底事件 ID 随行偏移错位、校准因子每变必全量重建；新增 schema v18 承载原始 token 估算值。

- **畸形行不再静默消失**：`parseSessionChunk` 现在按文件累计 `badLines`（JSON 语法错与 `processEntry` 内异常都计数），并在返回值里同时给出本轮增量与累计值；适配器按 `skippedNoEnd` 的既有算法换算成增量，`run.rowsBad` 与 `coverage` 都能看到真实数字。此前这两处 `catch` 直接 `continue`，行已被计入 `consumed`、offset 前进、永不重试，坏行彻底消失。
- **兜底 event_id 与行位置解耦**：`entry.uuid` 缺失时不再用 `${sessionId}:${offset}:${records.length}`，改为该行内容的 `sha256(sessionId + 行文本)` 前 32 位十六进制；compact 边界记录的兜底 ID 同样改掉。上游在会话文件中插入或删除一行，已有记录的 ID 不再整体错位，`INSERT OR IGNORE` 重新生效，不会重复计费。
- **校准因子变化只重算金额（O(n²) → O(delta)）**：`rebuild` 判定去掉 `factorsChanged`，只保留 `pendingRebuild` / 真实轮转 / `parserVersion` 升级三种；因子变化改为返回待重定价的模型列表，由 ingest 调 `recalibrateEvents()` 用一条 UPDATE 就地重算。实测 1 万条历史：全量重放 131.8ms / 3015560B，增量 1.6ms / 291B。
- **schema v18 `usage-token-estimates`**：`usage_event` 新增 `tokens_in_est` / `tokens_out_est` 两列与 `idx_event_source_model` 索引，把原始估算值留在库里——没有它就无法在不重读文件的前提下重定价。升级自动迁移，旧行两列为 NULL 时保持原金额不变。
- 验证：`npm test` 676/676；`npm run gate:fast` 全绿；`test/qoder.test.mjs` 40/40，新增 4 条 D56 回归（100 次追加只解析一次、因子变化重定价与全量重建结果一致、轮转与 parser 升级仍重建、1 万条 O(delta)）与 1 条 schema v18 回归。

## 0.1.132 — 2026-11-28

修复全库审查排期 R7 的八个 P0：采集器静默失效与无界读取、SQLite 版本号误判、备份节流失效、CLI 布尔与数值 flag 未校验。

- **采集不再被单行数据打死**：新增 `toIsoFromMs`（±275760 年 `Date` 上限）替换 MiniMax / Qoder 积分 / ZCode / Raccoon / DSH 里的裸 `new Date(x).toISOString()`；越界时间戳计入 `badLines` 并继续读后续行，游标正常前进，不再整源永久停摆。
- **类型硬判改为记账**：DSH 与 Raccoon 的 `turn` / `step` 由 `Number.isFinite` 硬判改为 `toInt`，字符串数字正常入库；确实读不出的、且属于 step 级记录的行才记 `badLines`（`turn/start`、`turn/end` 这类天然无 step 的记录不计）。
- **无界读取加硬上限**：`readFileSnapshot` 改为 4MB 分块读取并设 256MB 上限，超限抛 `file_too_large`；DSH 把超限文件记入 `result.errors` 而不是抛出，`source_state.last_error` 可见、游标保留，避免整进程 OOM 或整源停摆。
- **轮转判定带文件身份**：CodeBuddy 接入 `file-state` 的 dev:ino:birthtime 身份、256B 头部摘要与边界锚点，等长同路径替换、以及"头部不变但更长"的替换都判为轮转，普通追加不再误判为重建。
- **备份节流恢复生效**：`backup.intervalHours` 非法（`"24h"`、`0`、`-1`、`Infinity` 等）回落 24 小时并降级为 warning，不再因 `Math.max(1, NaN)` 变成每 60 秒一次全库 `VACUUM INTO`；`status()` 的 warning 只读当前配置，改好配置后不会黏住旧告警。
- **CLI 布尔 flag 归一（行为变更）**：`backup restore --apply=true` 现在真正执行恢复——此前 `parseArgs` 把 `=true` 留成字符串，`flags.apply === true` 恒假，恢复被静默降级为 dry-run；`--apply=false` 明确等价 dry-run 并打印说明；`--apply=yes` 等非布尔值报错退出。`--dry-run` 与 `--apply` 的互斥检查现在在归一之后执行。
- **CLI 数值 flag 校验**：新增 `numberFlag` / `numberFromConfig`。`--interval` / `--idle-interval` 非法值回落 1000 / 5000 并打印提示，不再产生 1ms 定时器；`--buffer` 非法值回落 500，不再造出永不淘汰的环形缓冲；越界值钳制到共享边界（100ms–1h、1–100000）。`--port` 越界直接报错，不再静默绑到 operator 没要求的端口。
- **SQLite 源版本号误判**：schema cookie 改读数据库头 offset 40（原读的 96 是写入器版本号 `SQLITE_VERSION_NUMBER`），上游 SQLite 升级不再被当成 schema 变更而清空重灌；真实 schema 变更仍会触发重建。
- 验证：`npm test` 671/671；`npm run gate:fast` 全绿；新增 `test/sqlite-state.test.mjs` 与 `test/cli-number-flags.test.mjs`，八个缺陷各有独立回归用例。

## 0.1.131 — 2026-11-27

修复总览与悬浮框请求 token 不一致，并整理积分合计卡片布局。

- 总览 token、来源分布与日趋势排除豆包活动粗估；活动信息保留在筛选说明中，明确不计入请求 token 与积分。
- 积分合计与环比按同一时间窗口读取独立轮次积分；仅在同一积分单位下比较，主数字与单位分层显示。
- 发布门禁：Qoder V01 验收读取当前 schema 常量，实时采集测试改为条件等待，dsh 真实日志先冻结快照再对账，避免升级、高负载与活日志竞态假红。
- 验证：`npm test` 617/617；`verify:m27` 11/11；`verify:m20` 全通过；完整 gate 全绿；真实 Electron 窗口总览与悬浮框读数一致，积分卡无溢出。

## 0.1.130 — 2026-11-27

完成可靠性收尾 Ticket 01–03：桌面恢复向导、妙手真实库验收与对应真窗回归。

- **恢复预览**：采集器页可列出 Lens 快照并只读检查完整性、schema、关键计数与 serve 状态；预览不写库、不停服务、不创建恢复锁。
- **恢复执行**：新增可信 IPC 的停机、显式确认、安全快照、恢复复核、失败回滚与重启入口；预览一次性凭证绑定快照与目标库，停机后保留自定义 `--db/--config`；serve 在线、写锁、并发恢复、坏档与未来 schema 均明确拒绝。
- **进程安全**：`stopServe` 只结束真实 Lens CLI 入口的 `serve` 进程，与重启共用按端口互斥；外国进程占用端口时拒绝操作。
- **妙手验收**：`verify:miaoshou` 13/13，真实源 1 个数据库、146 条请求、146/146 口径复算一致、mtime 不变；冻结真实源二次采集 0 新增；真实中心库已有 146 条妙手记录。
- **验证**：`npm test` 616/616；`verify:m20` 新增恢复预览、预览错配、在线拒绝、并发拒绝、停机恢复、安全快照、回滚与自定义库重启真窗验收。Ticket 04 完整 gate 仍被 CodeBuddy 真实日志为空阻塞。

## 0.1.129 — 2026-11-27

完善 M47 待办使用闭环：复盘页支持按状态、来源、项目筛选，并新增今日清单。

- **待办筛选**：`/api/recap` 支持 `status` / `source` / `project` 参数，返回当前筛选与完整维度选项；旧数据只有待办、没有会话聚合时仍可按来源和项目筛选。
- **今日清单**：默认展示今天新增且仍可处理的候选/已确认事项；选择其他状态时同步按该状态筛选，完成或忽略后自动移出，不虚构到期日。
- **桌面交互**：新增状态/来源/项目筛选器与独立今日清单，复用原确认、完成、忽略、撤销和审计操作；缓存键纳入本地日期，午夜后不会继续返回昨日清单。
- **验证**：`npm test` 609/609；API 覆盖组合筛选、四态、非法状态与今日清单边界；浏览器验证筛选器、今日清单操作和审计联动。

## 0.1.128 — 2026-11-27

完成 M47 跨源复盘与待办闭环：DSH 与小浣熊会话进入复盘，待办支持确认、完成、忽略与撤销，桌面和项目档案共用同一聚合口径。

- **复盘扩源**：新增 dsh / raccoon 只读采集器，复用 zstd 多帧解码、完整行/帧游标、边界锚点与轮转重建；只存消息数、工具数、改动文件与 ≤60 字待办引文，不落会话正文。
- **分源口径**：`/api/recap`、CLI 与项目档案返回 `bySource`；非 Qoder 会话显示结构计数，不关联或加总 token，Qoder 既有用量关联保持不变。
- **待办状态机**：schema v17 新增 `recap_todo_state` 与 `recap_todo_audit`；候选 → 确认 → 完成 / 忽略，支持恢复候选与撤销，期望版本 CAS 防止并发覆盖，审计记录操作人和时间。
- **桌面闭环**：复盘页新增来源列、分源表、状态标签、确认/完成/忽略/撤销操作与审计明细；项目档案展示同一待办状态，不另起查询口径。
- **验证**：新增 `verify:m47`；真实只读探针覆盖 31 个小浣熊会话与 80 个 dsh 文件，近 30 天还原 103 个会话、340 条真人消息、22,269 次工具调用与 4,218 次编辑调用，正文不入库；`npm test` 608/608，发布门禁通过。

## 0.1.127 — 2026-11-27

完成 M46 项目级跨域档案核心交付，按精确项目键汇总用量与复盘；记忆域明确显示源未接入，不恢复旧记忆中心。

- **项目对账**：新增 `lens project audit`，输出仅用量、仅复盘、双侧同键三类计数与键清单；两域键不同不会自动合并，用量侧沿用既有归一化与唯一短名合并规则。
- **档案 API**：新增 `/api/projects` 目录、audit 与单项目档案接口；用量、成本、最近会话与复盘待办使用同一本地日窗口，缺失域返回 `no_data`，记忆返回 `unavailable`。
- **桌面视图**：新增一级“项目档案”页，展示用量成本、最近会话、记忆源状态、复盘摘要与待办候选；用量项目行与复盘项目行均可进入档案，原请求下钻保留。
- **验证**：`npm test` 602/602；`npm run gate` 全绿（203.9 秒，含 Electron 真窗冒烟）；`verify:m21` 8/8、`verify:m46` 5/5，包含 3 个真实项目的档案与域页面同快照对账；M20 22/22 覆盖 11 个一级视图与项目档案真窗渲染。

## 0.1.126 — 2026-11-27

完成 M44 首启风险卡与源停滞可见性，补上数据保护“看得见”的最后一块。

- **首启风险卡**：采集器页展示“备份未开启 / 已开启等待快照 / 已开启”和“源日志窗口有限”两张卡；列出各启用源最早已入库时间，一键开启备份会持久化配置并立即触发快照。
- **源停滞**：按源类型使用 3 / 7 天阈值，仅标记启用且曾成功采集的来源；`/health.sourceStale` 与采集器视图同源，停滞来源显示黄色状态轨与“停滞 Nd”标签。
- **数据风险接口**：`/api/collectors` 返回 `risks` 与 `summary.stale`，`/health` 返回 `sourceStale` / `dataRisk`；风险摘要缓存 5 秒，备份操作后立即失效。
- **验证**：`npm test` 593/593；`npm run gate` 全绿（204.2 秒，含 Electron 真窗冒烟）；`verify:m21` 8/8、`verify:m44` 9/9、`verify:m20` 21/21，真窗验证风险卡、一键入口与停滞标识，无横向溢出或控制台错误。

## 0.1.125 — 2026-11-27

完成“可信数据与可恢复发布”维护批次，不新增账号额度、签到或网关能力。

- **备份与恢复**：快照先写临时文件、独立完整性校验、fsync 后原子发布，失败不残留；新增 `backup restore --from <file>`，默认 dry-run，`--apply` 拒绝在线 serve / 写锁并自动保留恢复前安全快照。
- **迁移与开库**：迁移改为 `BEGIN IMMEDIATE` 整批串行，失败全量回滚；开库校验必需表、未来 schema 与 `quick_check`，双进程首次迁移不再竞态。
- **采集可观测**：resident collector 将逐源 `run.error` 汇总进 `lastError`，部分失败不再被顶层健康状态隐藏；重建/轮转事务与源快照保护保持不变。
- **发布门禁**：新增 `npm run gate` / `gate:fast` / `release`，串联单测、真实源回归、M10/M44 恢复验收、M20 渲染冒烟、Qoder 积分回归与文档一致性；build-info 增加 schema，版本/配置/MCP 工具面漂移会直接红。
- **验证**：`npm test` 588/588；`npm run gate` 全绿（196.1 秒，含 Electron 真窗冒烟），`gate:fast` 通过；`verify:m21` 8/8；`verify:m44` 6/6、`verify:m45` 13/13；真实快照恢复到临时库耗时 1,273 ms，逐表计数、独立 SQL 复算与关键聚合一致，记录见 `docs/restore-drill.md`。

## 0.1.124 — 2026-11-27

完成 M52 账号、凭据与审计安全基座；只建立本地授权与安全管理能力，不接入额度、签到或网关转发。

- **数据模型**：schema v16 新增 `credit_account`、`account_sync_state`、`account_audit`；账号使用随机 ID 与主体哈希，凭据只保存操作系统保管器引用，不进入 SQLite、备份、日志或导出。
- **凭据保管**：Windows Credential Manager 适配支持 16 KiB 内密钥分片、代际切换、完整性校验和删除墓碑；刷新写入失败保留旧凭据，撤销后不可读取，残留分片保留清理指针供重试。
- **授权一致性**：授权状态机覆盖 pending / authorized / expired / revoked；同账号操作串行化，状态更新使用期望状态 CAS，状态与审计同事务，失败时按当前状态补偿凭据。
- **请求与脱敏**：官方 HTTP 客户端仅允许代码配置的 HTTPS 域名、同源重定向、GET / POST 和白名单 Header；默认发送 Lens UA，10 秒超时覆盖响应正文，请求 / 响应上限 64 KiB，错误只保留短码。
- **管理入口**：新增 `lens accounts list|revoke`、脱敏 CSV、`GET /api/accounts` 与显式确认撤销；CSV 不导出凭据引用、主体哈希或内部错误详情。
- **验证**：`npm test` 576/576；`verify:accounts` 非打包 8/8、打包 9/9，打包项由 Electron 内置 Node 实际执行；V01、积分 8/8、Desktop 16/16、M8 9/9、M20 19/19 全通过；真实库已备份并迁移至 v16，完整性 ok。

## 0.1.123 — 2026-11-27

完成 M49 V01 积分去重裁决：Qoder transcript 请求积分与新版轮次实扣确实存在重叠，改为轮次实扣优先、请求积分仅补缺。

- **稳定映射**：Qoder transcript 用户入口 UUID 写入 `usage_event.turn_id`，压缩边界请求同样归属当前轮次；parserVersion 升 v4，历史文件下次采集自动重建。
- **数据库优先级**：schema v14–v15 新增 `turn_id` / `credits_excluded`、索引与触发器；重叠请求积分从有效 `credits` 移至 `credits_excluded`，轮次实扣增删改时自动排除或恢复，原始值不丢失。
- **真实对账**：319 个轮次中 314 个匹配 transcript 根节点；轮次会话内 35 笔请求积分全部可映射，其中 6 笔与轮次实扣重叠，共 20.108594 积分被排除；其余 36,610 笔来自无轮次实扣的历史会话。Qoder 合计由 28480.469926 修正为 28460.361332，匿名化证据见 `docs/audit-2026-11-27-qoder-v01.json`。
- **验证**：新增 `npm run verify:qoder-v01`，覆盖 3 个会话、30 个轮次样本与全量重叠复算；`npm test` 544/544、`verify:qoder-credits` 8/8、`verify:qoder-desktop` 18/18、`verify:m8` 9/9、`verify:m20` 19/19；真实库已备份、迁移并重建。

## 0.1.122 — 2026-11-27

新增 Qoder CN 最小端到端积分流水骨架，只记录本地轮次实扣，不接入账号余额、签到或网关转发。

- **统一流水**：新增 `src/credits/ledger.mjs`，仅查询 `credit_event`，保留轮次、会话、项目、模型、单位与 0 积分记录；不混入 `usage_event.credits`，不增加请求数或 token。
- **查询与导出**：新增 `/api/credits` 与 `lens report credits`，支持时间、来源、模型、项目、会话、积分单位筛选和稳定键集分页；CLI 自动读取全部分页，CSV 带筛选、数据截止时间和口径水印。
- **桌面视图**：新增一级“积分”页、本期/今日消费卡、流水表、单位/会话筛选、加载更多和当前筛选全量导出；请求级 `stop-reason` 过滤不会误带积分。
- **安全与回归**：CSV 中和公式前缀，动态字段 HTML 转义，分页响应带竞态保护；Electron 真窗验证积分页与既有十视图回归。
- **验证**：`npm test` 537/537；`verify:qoder-credits` 8/8、`verify:m8` 9/9、`verify:m15` 8/8、`verify:m20` 19/19。

## 0.1.121 — 2026-11-26

新增豆包工作“转录粗估”独立活动统计，不把无法验证的会话轨迹伪装成请求级用量。

- **独立数据域**：schema v13 新增 `activity_session`，按会话/代理保存消息量、可见输出 token 与上下文回放 token；不写 `usage_event` / `credit_event`，不增加请求数、积分、成本或账单。
- **明确口径**：token 使用 ASCII/4 + CJK/1.6 的可见转录全量回放估算，按会话创建日归属，标记 `estimated` / `uncalibrated` / 非账单；不模拟系统提示、工具定义、隐藏上下文或上游截断。
- **采集器**：新增默认关闭的 `doubaowork` 适配器，支持历史回扫、追加增量、半行重试、轮转/同大小替换、parserVersion 重建；源只读，游标与中心库不存正文。
- **报表与界面**：不新增单独菜单；豆包活动粗估并入现有总览、来源、会话、时间与角色报表，请求数保持 0、token 标估算·非账单。总览显示“本次刷新新增消息/粗估 token”，活动写入通过 `dataVersion` 触发刷新；采集器卡片显示会话代理与回放估值。
- **边界修复**：同一会话统一使用主代理 `Created` 作为创建日；豆包隐式默认目录纳入导出保护；发现错误时重建保持 pending；活动导出水印复用会话/代理筛选。
- **验证**：`npm test` 521/521；`verify:doubaowork` 212 个真实轨迹文件独立复算通过；`verify:m8` 9/9、`verify:m15` 8/8、`verify:m20` 18/18，Electron 合并报表与刷新增量零异常。

## 0.1.120 — 2026-11-26

主客户端与悬浮框新增星糖、苔光森语主题，主题总数扩展为六套。

- **星糖观测站**：奶油底、草莓信号、薄荷状态与柔和投影，覆盖主界面、图表、设置页和悬浮框。
- **苔光森语**：深林绿、苔藓信号、蕨叶色阶与萤火暖光，覆盖主界面、图表、设置页和悬浮框。
- **独立选择**：主界面 `theme` 与悬浮框 `floatTheme` 继续分开保存；设置页悬浮框主题扩展为六选项，即时广播并持久化。
- **竞态修复**：设置页初次异步重绘不再覆盖用户最新选择的悬浮框主题，选中态与 `aria-pressed` 保持同步。
- **验证**：`npm test` 507/507；`verify:m20` 15/15；真实 Electron 双窗逐套验证六主题、图表变量、设置按钮、白名单拒绝与主题独立性，控制台零错误。

## 0.1.119 — 2026-11-26

悬浮框接入四套主题，并与主界面主题彻底解耦。

- **独立主题**：设置页新增“悬浮框主题”，可选深空、深海、熔岩、蓝图；选择只写入 `floatTheme`，不影响主界面 `localStorage.lens-theme`。
- **即时应用**：主进程校验主题白名单并持久化，通过现有 `float-settings-changed` 广播到已打开的悬浮框，无需重启。
- **视觉适配**：悬浮框面板、光谱、交互色、状态色、心电图、采集器卡片和玻璃模式均跟随主题；蓝图使用浅色工程仪器样式并关闭大面积辉光。
- **回归**：覆盖默认值、持久化、白名单拒绝、设置页四选项与两套主题互不串用；真实 Electron 双窗验证主界面熔岩／悬浮框深海、主界面深海／悬浮框蓝图均保持独立。
- **验证**：`npm test` 507/507；`verify:m20` 15/15；四主题真窗截图与控制台零错误。

## 0.1.118 — 2026-11-26

修复 0.1.117 复审发现的审计迁移、保留策略、错误脱敏与部分失败汇总问题。

- **D42 迁移修正**：schema v12 将历史无指纹错误置为 inactive，新增 `rows_updated` 与 `state_transition`；万条旧错误迁移和同源首次写入回归通过。
- **D43 审计保留**：每次提交后每源最多 200 条；活动错误优先，meaningful/state_transition 优先于 duplicate-only，超限按同级时间汰旧。
- **D44 错误脱敏**：统一脱敏失败库文件名与原因，覆盖带空格/标点引号值、Bearer、URL 凭据；内部使用原始游标键，脱敏不改变坏库恢复身份。
- **D45 展示闭环**：悬浮框汇总与管理页异常卡计入 partial，M20 使用真实部分失败源验证汇总、单卡完整度与最近错误。
- **验证**：`npm test` 506/506；`verify:miaoshou` 12/12、M8 9/9、M15 8/8、M20 15/15 全部通过。

## 0.1.117 — 2026-11-26

修复妙手部分库失败可见性，并将采集错误审计改为有界聚合。

- **D39 多库可观测**：妙手在 discover/probe/read 三阶段收集脱敏失败库、阶段与原因；健康库继续入库，失败库游标不推进；coverage 输出 `outcome=complete/partial/unavailable/empty`，部分成功不更新 `last_ok_at`，全败显示不可用，空闲恢复也记录转换。
- **D39 展示**：collectors API、桌面管理卡、悬浮框和独立报表页显示“部分失败”、库扫描完整度与最近错误。
- **D40 错误聚合**：schema v11 为 `ingest_run` 增加错误指纹、次数、活动标记和删除行数；同指纹零活动错误只更新末次时间与次数，错误变化、恢复、复发保留转换，新增/更新/坏行/删除绕过聚合。
- **D40 硬上限**：每源最多保留 200 条审计，超出汰旧；`keep` 即使传更大值也被钳制。清理只动 `ingest_run`，重复执行幂等。
- **回归**：覆盖坏库发现/探测/读取、全败与空闲恢复、错误指纹归一化、重复聚合、数据变更 bypass、201 行硬上限及 usage/credit/source_state 不受清理影响。
- **验证**：`npm test` 490/490；`verify:miaoshou` 12/12、`verify:m8`、`verify:m15`、`verify:m20` 全部通过。M15 空闲 CPU 0.78%、活跃 CPU 0.55%；M20 十八个视图与 Electron 悬浮框无异常。

## 0.1.116 — 2026-11-26

修复回环鉴权、范围输入、配置并发与 IPC 编码路径边界。

- **D35 回环鉴权**：所有非静态路由统一校验 Host / Origin / Sec-Fetch-Site；`/events`、`/snapshot`、`/mcp` 与 `/api/*` 要求每 boot 随机 Bearer token 或 `/report` 下发的 HttpOnly Cookie。token 写入本机受限 `serve-auth.json`，桌面主进程动态读取，MCP 提供 `lens mcp` stdio 代理；token 不进 URL、health、日志或导出。
- **D36 范围输入**：Nd 限安全整数 `1..3650` 且禁前导零；非法日期、反向区间、非法时区与 DST 空档统一抛 `RangeInputError`，CLI 退出 1、API 返回 400。
- **D38 配置并发**：四个保存函数统一走 SQLite `BEGIN IMMEDIATE` 跨进程写锁，锁内重读合并、唯一临时文件原子发布；进程崩溃由 SQLite 释放锁，损坏 JSON 保留且拒绝覆盖。
- **D41 IPC 路径**：桥接层有界解码并规范化 pathname，拒绝编码点段、编码斜杠/反斜杠、双重编码与坏编码，再执行白名单并转发同一规范路径。
- **回归**：覆盖无 token/恶意来源/DNS rebinding 浏览器请求、token 轮换、MCP stdio 代理、配置双进程并发与锁主崩溃、范围极值/DST、GET/POST 编码绕过矩阵。
- **验证**：`npm test` 481/481；`verify:m5`、`verify:m6`、`verify:m8`、`verify:m15`、`verify:m18`、`verify:m20` 全部通过。M15 空闲 CPU 0.63%、活跃 CPU 0.35%；M20 十八个视图与 Electron 悬浮框无异常。

## 0.1.115 — 2026-11-26

修复复盘会话串号、文件替换漏读和跨进程重复计数。

- **D32 会话身份**：复盘文件以 `qoder:<relPath>` 作为稳定唯一 ID，对外同时保留显示用 basename；不同目录同名会话独立计数，usage 只在全局无歧义时关联。
- **D32 轮转迁移**：文件身份、头摘要、边界锚点、mtime/ctime 和完整旧前缀 SHA-256 共同识别等长、增大及仅改中段的替换；正常 append 仍只解析新增行。旧 v1 游标自动迁移，唯一缺失文件保留历史，碰撞数据保留并标记 `legacyAmbiguous` 后排除统计，迁移报告列出碰撞与缺失文件；显式 `--rescan` 仍全量重建。
- **D31 并发复盘**：每文件提交使用 `BEGIN IMMEDIATE`，事务内重读游标并做 CAS；竞争方回滚后按最新 offset 重试，只发布本文件游标变化，不再整对象覆盖。
- **回归**：覆盖同名会话、等长/增大/中段替换、半行追加、旧游标迁移、碰撞保留、缺失文件、窗口外 usage 歧义，以及双连接和双进程并发采集。
- **验证**：`npm test` 463/463；`verify:m3`、`verify:m8`、`verify:m15`、`verify:m20` 全部通过。M15 空闲 CPU 0%、活跃 CPU 0.17%；M20 十八个视图与 Electron 悬浮框无异常。

## 0.1.114 — 2026-11-25

修复缓存读定价、积分单位、峰谷规则和账单时间窗口的口径问题。

- **D27 缓存读**：cacheRead 无独立价时回落 input 价，不再按 0 元计费；成本、矩阵和账单共用同一公式与定价覆盖率。
- **D28 积分单位**：成本、项目矩阵、账单和普通来源报表按 `credit_unit` 分桶；多单位时标量合计为 `null`，API、CLI 与桌面 UI 显示“单位＋数值”，纯积分行继续保留 0 请求/0 token。
- **D29 峰谷规则**：按每条 `peakRule.timezone` 计算星期和小时，引入可评审的 2026 年节假日日历；国庆等已发布假日归 offpeak，未覆盖年份/其他时区显式标注，不再静默声称完整。
- **D30 账单窗口**：billing 忽略 `range/since/until`，保留 source/model/project/status 筛选；API 返回 `range=all`，CLI/UI 与账单契约一致。
- **回归**：覆盖缓存读回落与覆盖率、多单位积分与纯积分行、规则时区/节假日/未覆盖年度、账单时间筛选忽略与维度筛选保留。
- **验证**：`npm test` 451/451；`verify:m7`、`verify:m8`、`verify:m15`、`verify:m16`、`verify:m17`、`verify:m19`、`verify:m20` 全部通过。M15 空闲 CPU 0%、活跃 CPU 0.55%；M20 十八个视图与 Electron 悬浮框无异常。

## 0.1.113 — 2026-11-25

修复日志轮转、备份保留、SQLite 来源重建和导出路径的数据安全边界。

- **D25/D34 轮转与替换**：WorkBuddy、MiniMax、浣熊、Qoder、码道共用文件身份、SHA-256 头摘要、4KB 旧 offset 边界锚点和一致快照读取；只有成功读取才提交轮转，删除与重插同事务，并在提交前复核快照；读失败或提交前变化保留旧数据与游标，旧游标一次性补齐锚点。
- **D26 备份保留值**：worker、CLI 和 prune 共用非负安全整数解析；非法值在写库前拒绝并暴露错误，不再触发 `slice(NaN)` 删光快照；合法 0 仍表示删除全部 Lens 快照。
- **D33 SQLite 来源身份**：ZCode 与 Qoder 积分按读取时文件身份、header、行数和最大时间识别换库；积分重建与 usage 清理同事务，失败整体回滚，正常 append 保持增量。
- **D37 导出保护**：report/digest/recap 拒绝导出到活跃数据库及 WAL/SHM、配置、采集文件和目录，处理 Windows 大小写、相对路径、链接与硬链接别名；同目录临时文件原子替换，失败保留旧导出。
- **回归**：覆盖四类轮转读失败、插入回滚、等长/增大替换、原样恢复、提交前快照变化、积分换库与回滚、非法备份值、数据库别名与原子导出。
- **验证**：`npm test` 434/434；`verify:m0`、`verify:m1`、`verify:m2`、`verify:m3`、`verify:m9`、`verify:m10`、`verify:m15`、`verify:m19`、`verify:m28`、`verify:codearts`、`verify:qoder-credits`、`verify:m39` 全部通过。M2 真实源 9588 条零不一致，M3 可回放 36675 条零不一致，M9 4145 条零不一致，M28 抽样 400 条零不一致；M15 空闲 CPU 0%、活跃 CPU 0.71%。

## 0.1.112 — 2026-11-25

修复浣熊会话重建误删历史与常驻采集器异常后永久停摆的问题。

- **D23 重建完整性**：任一浣熊文件轮转或解析版本过期时，先判定整源重建，再从头重读所有文件；读失败文件排除出清理集合并删除旧游标，下轮全量补读，未变会话不再被误删。新增 `lens ingest --source raccoon --rebuild` 受控回填入口。
- **D24 采集韧性**：采集 tick 增加重入守卫、异常边界与 `finally` 调度，告警、回调或保留清理抛错后仍复位状态并安排下一轮；重复 start 不并发，stop 等在途 tick 结束后关库；状态接口新增最近一次采集错误。
- **输入守门**：`errorRateWindow` 与 `errorRateMinSample` 在 CLI 和规则计算前统一校验为正安全整数，非法配置不再进入 SQLite `LIMIT`。
- **回归**：覆盖重建全量重读、读失败保留与恢复、受控回填、adapter 与告警回调/计算/写入/清理异常恢复、重复 start 与在途 stop，以及小数和不安全窗口拒绝。
- **验证**：`npm test` 405/405；`verify:m0`、`verify:m5`、`verify:m9`、`verify:m15`、`verify:m18` 全部通过。M9 真实源 4145 条请求 token 零不一致；M15 空闲 CPU 0.78%、活跃 CPU 0.18%。

## 0.1.111 — 2026-11-25

新增美团妙手（Miaoshou）编辑器的请求级用量采集。

- **数据源**：新增独立源 `miaoshou`，只读 `%APPDATA%\catpaw-moon\conversation-appserver-v3\conversation-*.db`；从 `chat_messages.payload` 的模型开始/完成事件提取用量，从会话与工作区目录表补全维度，不读标题或正文。
- **用量口径**：`model_usage.input_tokens` 不含缓存，入库折叠 cache read/write；实测 67/67 条满足“未缓存输入 + 缓存读写 + 输出 = 当前上下文 token”。开始/完成事件同消息成对，请求时长标 exact，TTFT 留空。
- **增量与重建**：按数据库维护 `updated_at_ms` 水位和 1 秒重叠，唯一事件键去重；新库独立回扫旧历史，文件身份、SQLite header、行数与最大更新时间联合识别同路径重建，并按库清理旧 `raw_ref`。
- **接入与验证**：补默认配置、来源标签、示例配置、README/口径文档、10 项单测与 `npm run verify:miaoshou`；覆盖真实源逐条对账、token 公式、增量更新、多库、重建、幂等、只读与隐私。

## 0.1.110 — 2026-11-25

修复快速切换视图时总览统计图被压成竖线的问题。

- **根因**：视图切换与异步取数重叠时，ECharts 可能在 `display:none` 容器中初始化，内部宽度停在默认 100px；页面显示后 CSS 把画布拉满，横向条形因此被横向压缩。
- **修复**：视图显示、图表刷新与窗口尺寸变化时，统一按容器实际像素显式重建 ECharts 尺寸；隐藏容器不执行零尺寸重建。
- **回归验证**：M20 新增隐藏初始化后显示的真实 Electron 断言，宽度必须从 100px 恢复为容器宽度；175% 缩放下实测恢复为 436/437px，全部视图无运行异常。

## 0.1.109 — 2026-11-25

修复复盘页只读旧数据、不再跟随最新会话采集的问题。

- **常驻采集**：`serve` 启动 15 秒后自动增量采集 Qoder CN 会话，此后默认每 30 秒执行一次；保留 `node src/cli.mjs recap` 手动采集与 `--rescan` 重建能力。
- **缓存与可观测性**：每轮采集完成后刷新 `/api/recap` 的版本缓存；`/health.recapCollector` 暴露运行次数、最近统计与错误，关闭 Qoder 源时自动跳过。
- **回归验证**：新增常驻采集、禁用源与真实 `serve` API 联动测试，覆盖首次入库、追加消息自动可见和健康状态；相关复盘、CLI、界面与服务回归全部通过。

## 0.1.108 — 2026-11-25

总览页“今日实时”替换为“模型调用量”统计图。

- **统计图**：按当前筛选展示请求数 Top 8 模型的横向条形图，点击条形可下钻该模型请求；保留现有主题、图表动效与空态。
- **口径联动**：跟随总览“请求数 / 总 token”切换，同步更新模型排序、Top 8、条形数值、数字格式与副标题。
- **验收稳定性**：M3 活日志验收改为核对当前仍可回放的快照子集，过期快照单列而不误判；M13 改为先冻结 Qoder 源快照再验收，避免活写入造成只读/幂等假红；Windows 临时目录清理失败只告警，不掩盖验收结果。
- **验证**：`npm test` 381/381，全部 29 个 `verify:*` 脚本通过；dashboard 契约 23/23，真实 Electron `verify:m20` 11/11，新增图表渲染、旧面板移除与口径切换断言，18 个视图无运行异常。

## 0.1.107 — 2026-11-24

接入 Qoder CN 0.5.12+ 本地轮次实扣积分，补上新版转录不再携带 `usage` 后的真实 Credits 来源。

- **只读数据源**：新增 `qoder-credits` 适配器，读取 `%APPDATA%/com.qodercn.app.stable/main.sqlite` 的 `chat_session_messages.turn_credits`；按 `session + turn` 去重，增量游标带 1 秒重叠以捕获同毫秒更新，不读 `payload_json`，不写 Qoder 数据库。
- **独立口径**：schema v10 新增 `credit_event`，轮次积分不伪装成模型请求，不增加请求数、不伪造 token；0 积分轮次照常保留。成本、来源、项目矩阵、账单、趋势与周报合并真实积分，仍不折算成金额；纯积分维度保留为 0 请求行，`--stop-reason` 保持请求级过滤，不查询积分表不存在的列。
- **配置与验收**：默认启用，可用 `sources.qoder-credits.dbPath` 覆盖路径；新增 `npm run verify:qoder-credits`，核对真实数据库轮次、积分、0 值、幂等、报表合并、隐私列与源文件只读。

## 0.1.106 — 2026-11-24

新增华为码道（CodeArts）编辑器的请求级用量采集。

- **数据源**：新增独立源 `codearts`，只读 `~/.codearts/kernel/sessions/**/history.jsonl`，从同目录 `meta.json` 获取会话与工作区；默认启用，可在配置或采集器页面关闭。
- **用量口径**：Assistant 记录的 `token_usage` 是服务端真实计数；`prompt_tokens` 已含 `cached_tokens`，`reasoning_tokens` 是输出子集，`total_tokens` 统一复算为 input + output。真实会话 6 条请求与会话汇总逐项一致。
- **时序与维度**：只有完成时间戳，首字与时长留空并标 `timing_quality=unknown`；保留实际 `model_ref.model_id` / `provider_id`、会话、工作区、代理名和结束原因，不采集正文。游标保存文件身份、头锚点与完整旧前缀哈希，同路径替换即使新文件大于旧偏移也会从零重扫。
- **接入与验证**：补来源标签、示例配置、README/口径文档、11 项单测与 `npm run verify:codearts` 独立验收；覆盖真实源逐条对账、meta 汇总、增量、半行重试、轮转清理、幂等、只读与隐私。

## 0.1.105 — 2026-11-24

新增实际模型身份解析与渠道定价，成本、账单、项目矩阵和模型筛选共用同一口径。

- **模型身份**：`modelMappings` 支持按 `source` / `provider` / `raw` / `display` 精确映射到稳定 `model`，保留原始采集名；兼容旧 `modelAliases`。映射只做大小写不敏感的精确匹配，不剥离前缀、不模糊挂价。
- **渠道价目**：`model_price` 升至 schema v9，价目身份加入 `source` / `provider` / `is_manual`；`price set` 新增 `--source` / `--provider`，手工价优先于自动价目，目录刷新不能覆盖手工价。v8 旧价目全部保留，只有精确匹配内置目录快照的行视为自动价，其余旧价保守视为手工价。
- **报表口径**：同一实际模型跨编辑器合并为一行，各渠道独立取价；部分渠道无价时单列未定价请求与 token。金额按币种与 official / assumed 分别累计，跨币种不提供单一合计；真实积分仍不折算，cache / reasoning 子集不重复计费。
- **配置与命令**：设置页新增“模型与定价”区，可新增、修改、删除模型映射与手工渠道价，保存后立即生效；`lens.config.json` 仍可配置 `modelMappings`。手工价示例 `lens price set qwen/qwen-max --source raccoon --provider "Qoder CN" --currency CNY --input 2 --output 8 --version manual-2026-11-24`。定价单位固定为 `1M tokens`，避免静默错价；新增写接口校验 Host/Origin 与 JSON Content-Type，拒绝跨源网页提交。`price list` 同时报告币种与单位集合，不再假定全部是元/百万 token。
- **外观与动效**：左上角透镜移除中央 M，提供“棱镜扫描 / 双轨环绕 / 光圈呼吸”三套 SVG + CSS 动画；左下角新增“主题”按钮，弹窗集中四套配色与三套动画，选择写入 `localStorage` 并在刷新后保留。保留 `prefers-reduced-motion` 静态回退，弹窗支持点击外部与 Escape 关闭。
- **验证**：新增身份优先级、旧价迁移、手工价保护、部分渠道定价、跨币种、配置 API 与跨源写接口回归；外观契约覆盖四主题、三动画、无中央字母、持久化与减弱动态兼容。`npm test` 364/364，`verify:m6` 通过，`verify:m16` 9/9，`verify:m17` 10/10，`verify:m20` 9/9。真实 Electron 验证设置页映射/定价增删改与持久化、主题弹窗位置、动画切换和刷新后记忆，页面无横向溢出、无运行异常。本轮不增加自动抓价。

## 0.1.104 — 2026-11-24

推送闸门修复 DSH 步骤覆盖账，并清理验收脚本的过期口径与夹具隔离。

- **DSH 覆盖账**：显式记录步骤是否出现 `step/start`，不再用 `startedAt` 是否存在代替；无时间戳的 start 也计入缺失 usage，孤立 `step/end` 不再计入总步数。跨帧续接保留 `started`，游标升至 v6 触发历史重算，请求与 token 口径不变。
- **验收口径**：M3 活源允许两次 ingest 间合法新增，只验不重复回放，零新增幂等由冻结夹具 M3-B3 验证；M8 下钻行数按既有 10,000 行上限断言；M11 活源只验覆盖账内部平衡，并用冻结夹具精确验证 start 无 usage 必登记；M12 允许源自定义停止原因透传并按实际时长列覆盖；M14、M19 在冻结快照上验确定性与导出对账，M19 同时解析自定义状态行；Qoder Desktop 重复 UUID 基线改为首条胜出，与数据库一致。
- **夹具隔离**：M15、M18、M21 从适配器注册表动态关闭非目标来源，避免真实日志扫描拖垮受控采集；M18 等待渲染器与告警视图就绪；M21 等待 About 快照落地，并按夹具数据库的实际 schema 断言。
- **回归**：新增无时间戳 start、跨帧续接、孤立 end 与 About 快照信封单测；`npm test` 343/343，全部 27 个 `verify:*` 脚本通过。

## 0.1.103 — 2026-11-24

总览“请求数 / 总 token”统计口径改为独立整行。

- **位置修正**：切换器从趋势面板内部移到 token 卡片下方、趋势图与编辑器分布上方，和图表标题分开；继续联动主趋势、编辑器分布与周×时热力图。
- **验证**：dashboard 契约 20/20；真实 Electron 核对独立行位于卡片与面板之间、宽度覆盖内容区，切换无异常。

## 0.1.102 — 2026-11-24

总览合并每日/分时趋势，并在腾出的空间增加周 × 时热力图。

- **主趋势合并**：删除独立“每日 token”与“今日分时”两个面板，时间筛选为今天时主图展示 24 小时分时，其他范围展示每日；“请求数 / 总 token”切换移到图上独立一行，并同时驱动主趋势、编辑器分布与热力图。
- **热力图补位**：总览第二行左侧改为 7×24 周时热力图，沿用颜色开平方缩放、峰值、活跃时段与格子读数；总览网格使用更紧凑的列宽，常见桌面宽度下不横向滚动。
- **交互**：今日分时柱支持按小时下钻；热力图格子可点击查看请求与 token；今日实时与最近请求保留。
- **验证**：目标 dashboard 契约 20/20；真实 Electron 验证今天/近 7 天切换、总 token 联动、168 格热力图与格子读数，无异常；`npm test` 与 `verify:m20` 结果见当日记忆日志。

## 0.1.101 — 2026-11-24

总览英雄区的 Token Trend 在“今天”筛选下改为分时用量曲线。

- **今日分时**：时间筛选为“今天”时，额外拉取带当前编辑器、模型、项目、状态与口径条件的 `hourly` 报表，完整绘制 24 个小时桶；标签改为“Token Trend · 分时用量”，副标题显示“24 小时”。下方“今日分时”仍保持独立的今日全量语义。
- **其他范围**：昨天、本周、本月、全部与自定义继续使用每日总量曲线，最多展示最近 14 天，标签保持“Token Trend · 每日总量”。
- **验证**：`test/dashboard.test.mjs` 新增切换契约，目标回归 20/20；`npm test` 341/341；真实 Electron 验证今天为 24 桶（23 段）、近 7 天为 7 桶（6 段），切换无渲染异常；`verify:m20` 10/10（同步已过期的 9 视图断言）。

## 0.1.100 — 2026-11-24

移除记忆中心（C 档彻底删除），保留用量 MCP。

- **删除范围**：`src/memory/` 16 个模块（约 3,979 行）、桌面记忆页 3 文件（1,272 行）、10 个记忆测试 + M42 gate、10 个 verify/probe/kom-import 脚本、记忆计划/评估/接入矩阵文档、`dsh-bundle` 本地 bundle；`sqlite-vec` 依赖与 asarUnpack 同步移除。
- **用量 MCP 抽离**：`src/mcp/usage.mjs`（377 行）只提供 `usage_report` / `usage_query` 两个只读工具，URL 仍为 `http://127.0.0.1:8787/mcp`；完整保留 D18–D22 会话语义（空闲只标记、60 分钟真清理、close 只一次、404 `data.reset/retryable/nextAction`）与 `/health.mcp` 观测口。
- **服务与桌面**：serve 不再建记忆库、嵌入 worker、采集 worker、记忆 API 或智能体配置服务；定时备份只备份 `lens.db`；桌面壳单域（只用「用量分析」），删除 `body[data-domain="memory"]` 主题块与记忆页。
- **编辑器清理**：六个编辑器的记忆规则块与 SessionStart hook 全部移除；MCP server key 由 `lens-memory` 改名 `lens-usage`（URL 不变）；dsh 的 `@local/lens-memory-bundle` 已卸载。原配置备份在 `~/.lens/backups/editor-configs/`。
- **数据**：删除前已归档到 `lens 仓库外的归档目录（2026-11-24-memory-removal）`（SQLite 快照、JSON 全量导出、`memories.md`、原文 patch 与编辑器配置备份），随后删除 `~/.lens/memory.db`。
- **验证**：`npm test` 340/340；`verify:m38` 10/10、`verify:m39` 5/5；`node --check` 三入口通过。

## 0.1.99 — 2026-11-23

修 D22：重启 `lens serve` 后，编辑器拿旧 session id 一直报 `Session terminated`——现在这件事可查、可引导、可自愈确认。

- **问题（真实现场）**：用户重启服务让 D18–D21 生效后，第一句反馈是「我明明重启了，怎么还是报错」。查证结论：重启**确实生效**（`0.1.98` / 新 pid / 新 `startedAt`），失败另有原因——**会话表只在 serve 进程内存里**，一重启全部失效；客户端手里的旧 id 发 `tools/call` 得到 `404 session not found`，官方 SDK 把它表现为 `Session terminated`。SDK 只在显式 `terminateSession()` 里清 id，**收到 404 不会清**，所以客户端不会自己恢复。
- **和 D18 不是一回事**：D18 是「会话还在 Map 里、被 prune 误删」（已修，只标记不删）；D22 是「会话根本不在表里了（进程换过了）」。同一句报错，两条路径。
- **为什么以前查不出来**：失败的调用**完全不进 `memory_mcp_call`**——审计只包在工具 handler 内层，被 404 挡在工具分发之前。旧文档据此记成「根本没到服务端」，其实到了、只是没留痕。
- **修法（三处，只补可观测与可引导，不改协议行为）**：
  1. **404/400 自带语义**：错误体加 `data.reset` / `retryable` / `nextAction`（`reinitialize` / `initialize`），并明说常见成因是「服务重启，你手里的 session 已经没了」。
  2. **被拒也留痕**：补一行审计，`tool` 记真实意图（`memory_list` / `memory_update` …）、`ok=0`、`detail.staleSessionId` 记旧 id 前 8 位。
  3. **页面会说话**：`/health.memory.mcpSessionResets` 报本进程观测值（`observed` / `rejectedByClient` / `lastRejectedAt`）；状态页按「观测到拒绝 + 当前无 live 会话」提示「各编辑器需重连」，重启弹窗与完成文案同步写清。
- **一个必须处理的副作用**：占位客户端名（`unknown-session` / `no-session`）会进审计，但**必须排除出名册**，否则页面会冒出一个根本不存在的「编辑器」。`recentMcpClients` 已加过滤，审计行本身照留。
- **验证**：`test/mcp-session-d18.test.mjs` 新增 D22 两条（错误码不变、`reset` 语义、审计恰好一行且带旧 id 前缀、观测口计数、旧 id 重新 `initialize` 返回 `200`；以及占位名进不了名册）。**反向验证有效**：撤回三处补丁后十条断言当场转红，恢复后全绿。线上端到端（临时 serve 跑新代码）：旧 id → `404` 带 `reset`/`nextAction`；`observed` 随拒绝次数上涨；`mcpRecent` 不含占位名；旧 id 重新 `initialize` `200`。`server-guards` 5/5。
- **注意**：需重启一次 `lens serve` 本版才上线；**下次重启后仍会清空会话**——这是内存态设计的必然结果，本版不持久化会话（代价远高于「重连一次」），只保证这件事一眼能看懂。
- **顺带修掉的流程坑**：本轮编辑把三个源文件整体写成了 CRLF（diff 一度显示 1388 行噪音）。已统一转回 LF，最终 diff 只剩 151 行实质改动。

## 0.1.98 — 2026-11-23

修 D21：Claude Code 的钩子命令根本跑不起来——现在改成能跑、能产出 Claude Code 认的输出。

- **问题**：`~/.claude/settings.json` 里的 SessionStart 命令是 `lens memory recall --project "$PWD" "本项目约定与历史决策" || true`。三重失效：① `lens` 不在 PATH（实测 `command not found`）；② 缺 `--hook` / `--hook-format` / `--hook-marker`，即便跑起来也只输出纯文本，Claude Code 读不到 `hookSpecificOutput.additionalContext`；③ 尾部 `|| true` 让失败完全静默。**表现就是"配置看起来写好了、其实从不生效"**。
- **根因**：`editorDefaultHook()` 只给 zcode / dsh / codebuddy 三个 format 配了专属命令构造函数，claude 的 `claude-hooks` 没有分支，落到了 `DEFAULT_HOOK_COMMAND`（一条只写命令名、不带钩子参数的模板）。
- **修法**：新增 `buildClaudeHookCommand(launcher)`，与 dsh 同语义（`--hook --hook-format=claude --project "$PWD" --hook-marker ...`），走**本机 CLI 入口**而非裸 `lens`，去掉 bash 专属的 `|| true`；`editorDefaultHook` 补 `claude-hooks` 分支。本机配置已重写（备份 `~/.lens/backups/editor-configs/claude-settings.json.20261123-213604.bak`）。
- **顺带补上验收缺口**：`verify:m42` 的 A2c.2 原来只查命令里有没有 marker 字样——坏命令的 marker 恰好出现在**命令名**位置（`lens memory recall`），所以照样绿灯。现要求必须同时具备 `--hook`、`--hook-marker`，非 zcode 还必须有 `--hook-format=claude`。反向验证（撤掉 claude 分支）该组立即报 `claude(applied;缺 --hook/--hook-marker/--hook-format=claude)`。
- **验证**：新命令实测产出 `{continue:true, hookSpecificOutput:{hookEventName:'SessionStart', additionalContext}}`，注入 4125 字节；`test/memory-agents.test.mjs` 新增 D21 用例（含反向必红）；zcode / dsh / codebuddy 三处回归全过；`verify:m42` 30/30。
- **注意**：需重启 Claude Code 才生效。钩子格仍记"代码就绪待重启"——命令已能跑，但还没有真实会话消费它的证据。

## 0.1.97 — 2026-11-23

服务状态页把「运行版本」单独成卡，并加一致性提示：版本不一致时标黄告诉你要重启。

- **独立版本卡**：原来版本号挤在「已运行」卡片的 12px 灰字副标题里，和 PID 一行（`已运行 · PID 26252 · v0.1.96`），基本看不见。现在拆成独立卡片，大字显示 `v0.1.96`；uptime 副标题只留 PID。
- **一致性提示（本版重点）**：serve 的版本是**进程启动时**读进 `package.json` 的，改完代码不重启它不会变——这正是这次 D18 修复踩过的坑（改完了、以为生效了、其实还在跑 0.1.91 旧进程）。现在卡片副标题会写：
  - 一致 → `运行版本 · 与磁盘一致（0.1.96）`
  - 不一致 → 卡片标黄 + `运行版本 · 磁盘已 X → 需重启服务`
- **比对口径（这里差点报假警）**：磁盘版本必须取 `package.json`，不能取 `desktop/build-info.json`——后者是打包那一刻烘进去的，dev 检出里常年滞后（本机停在 0.1.84，而 package.json 已 0.1.96）。为此 `getAppInfo` 新增 `sourceVersion` 字段专供比对，`version` 的既有语义（关于页的发布标识）不变。
- **验收**：真实 Electron 离屏加载页面读 DOM，一致场景 6/6（版本卡可见、文案写"一致"、uptime 不重复版本号、无横向溢出、无控制台错误）、不一致场景 5/5（显示运行版本、写明磁盘版本、提示需重启、卡片带 warn 类）。源码断言与 `getAppInfo` 单测同步补入 `test/memory-page.test.mjs`、`test/m21.test.mjs`。`verify:m42` 30/30 不回退。
- **注意**：渲染层改动，重启桌面端（或刷新窗口）即生效，不需要重启 serve。

## 0.1.96 — 2026-11-23

修 D18–D20：MCP 会话不再「空闲 10 分钟即删」。本版把名册整洁与会话存活拆成两件事，客户端零改动。

- **D18（高）**：`pruneStaleSessions()` 拆成两个函数——GET 路径只调 `markStaleSessions()`（置 `stale` 标记，**不删**），真清理交给 `reapExpiredSessions()`；POST/DELETE 命中会话时先清 `stale` 再刷 `lastSeenAt`，所以「在名册里消失」的会话只要在真清理窗口（默认 6 倍阈值 = 60 分钟）内回来，**同一个 session id 照样能用**。这正是此前的故障点：闲置 10 分钟后工具全部 `Session terminated`。
- **D19（中）**：`sessionCount` / `sessionList` 改为纯只读，不再触发任何删除——「看一眼健康面板」不再等于「主动清理会话」。读数语义同时写清：这两个是「名册内（未超阈）」会话数，`sessionTotal()` 才是 Map 实际大小，避免页面读数漂移。
- **D20（低）**：`reapExpiredSessions()` 是唯一真清理入口，close 前判 `closed`、close 后兜底摘 Map；`transport.onclose` 里置 `closed` 并摘 Map，作为关闭的唯一真相。`closeAllMcpSessions` 从**空实现**（`void handler`）改为真关每条 transport。cli 接 `reapIntervalMs: 5 分钟` + `unref`，清理只在定时器里发生，GET 不触发。
- **验收** `test/mcp-session-d18.test.mjs` 5 条：① 超阈后同一 session id 仍 200 且审计落行；② 连读 health 20 次后会话数与 id 集合不变、两会话仍可用；③ 真清理只 close 一次、二次 reap 不重复（spy 包的是**服务端** transport）；④ DELETE 仍能清理且未知会话保持 `-32601`（与 POST 的 `-32000` 不混同）；⑤ `closeAllMcpSessions` 关闭全部存活 transport。
- **验证**：上述 5 条逐条全绿；`verify:m42` 30/30 不回退（A3.3/A3.4 活跃会话 online、历史调用 configured 保持）；新代码起的临时 serve 端到端 200。
- **注意**：需重启 `lens serve` 才生效；旧进程（0.1.91）仍会按老逻辑清理会话。

## 0.1.95 — 2026-11-23

缺陷登记（仅文档）：把修 M42 期间真实撞上的 MCP 长会话故障查清并落档为 D18–D20（`docs/12-mcp-session-defects.md`）。本版不动代码。

- **故障现象**：接力棒三次 `memory_update` 全部返回 `Session terminated`，库内 `updated_at` 停在 10:53:16Z，`memory_mcp_call` 从 id 53 直接跳到 54——失败的调用**根本没到服务端**。
- **根因（三处叠加）**：`src/memory/mcp.mjs:461-466` 的 `pruneStaleSessions()` 对空闲超 10 分钟的会话执行 `sessions.delete(id)`（真删，不是标记）；它被挂在 `sessionCount` / `sessionList`（`:534`/`:542`），也就是**每次 `/health` 都跑一遍**；未知 session 的 `tools/call` 直接 `404 session not found`（`:523`），客户端没有重建路径。
- **实测（E-D18，真实服务）**：`initialize` → 会话内 `memory_list` 200；`GET /health` 后同会话再调仍 200（**未超阈不误杀**，prune 的阈值判断本身是准的）；伪造未知 session 调 `tools/call` → `404 session not found`。另核实 `sessions` 只有三处删除路径（`onsessionclosed`、`transport.onclose`、`prune`），而 prune **不调 `transport.close()`**，故在途会话对象悬挂（D20，仅结构判定，未做内存压测）。
- **登记**：D18（高，0.5 人日）/ D19（中，0.25）/ D20（低，0.25），合计 1 人日 / 含缓冲 1.16；建议方案 A「只标记不删、请求侧自动续期」——名册整洁与会话存活解耦，改动只在本文件，对六个编辑器零要求。`docs/06` 总表已补编号续接指针，`docs/11` 已补缺陷指针并写明「修完前不要用 `probe:hook` / `verify:m42` 做长时段交叉验证」。
- **验证**：本版无代码改动，`npm test` 461/461 沿用上一版基线；`verify:m42` 30/30 不回退。

## 0.1.94 — 2026-11-23

M42 第三格落地：CodeBuddy 的会话钩子转“真机通过”。这一格最难证——钩子在 genie 扩展里执行，日志和执行结果分居两处，必须两侧对上才算数。

- **执行侧**：`AppData/Roaming/CodeBuddy CN/logs/20261123T200635/.../腾讯云代码助手.log` 显示 2026-11-23 20:07:21.869Z 新会话 `b23846fab70d4424b0a74741a13850ec` 启动时 `HookExecutor` 执行了**当前正确形态**的 lens 钩子（`--hook-format=claude --project-env CODEBUDDY_PROJECT_DIR`，此前 15:20 那次还是旧形态 `${CODEBUDDY_PROJECT_DIR}`），80ms 后报 `SessionStart hook provided additional context`，随即 `[[HookMiddleware]] Stored hook contexts on request for later injection`。
- **内容侧**：该会话的 user 消息里，注入块位于 `<system_reminder>` 内、`<user_query>新会话</user_query>` **之前**（真正的开场注入位置），**4118 字节**；`probe:hook compare codebuddy` 把它与当前 CLI 输出逐字比对 → **EQUAL**。同一 reminder 里还并入了 superpowers 插件的注入，探针按 `<EXTREMELY_IMPORTANT>` 边界切开，不会把别人的内容算成 lens 的。
- **新增 `probe:hook codebuddy`**：一侧读 `[HookExecutor]` 日志证明“执行了”，一侧读会话消息证明“内容进了请求”；两段必须同时成立（`verify:m42` A5.6 断言）。会话目录层级是 7 层，深度上限从 6 提到 9，否则会静默漏掉全部对话。
- **`verify:m42` 增至 30 项**：A5 组把 CodeBuddy 纳入“声明与证据一致”检查；A5.2 当场指出“证据齐了但矩阵未更新”，避免又一次漏记。
- **矩阵更新**：真机通过 12 / 代码就绪待重启 4 / 不适用 2 / 空格 0；未通过清单缩到 4 条（Claude Code ×2、Codex CLI · MCP、Qoder · MCP）。
- **验证**：`npm run verify:m42` 30/30；npm test 461/461。

## 0.1.93 — 2026-11-23

M42 真机侧落两格：ZCode 与 DSH 的会话钩子从“代码就绪待重启”转“真机通过”，并新增可复跑的注入取证命令——真机证据从此不靠翻日志，靠一条命令。

- **ZCode 钩子（真机通过）**：会话 `sess_c70b6d07-…`（2026-11-23T11:17:09Z，用户原话「读取本项目约定」）的模型请求第 3 条消息即 `SessionStart hook additional context:`，载荷 4123 字节；去掉 ZCode 补的 `#N` 编号后，与当前 `node src/cli.mjs memory recall --hook` 输出 **4118 字节逐字相同**。同机另两次会话（09:39:56Z / 09:40:32Z）为 4310 字节，差异来自当时接力棒内容不同，不是格式漂移。
- **DSH 钩子（真机通过）**：`probe:hook dsh` 在 14 个含 `hooks-claude-code` 的会话中检出 **4 条 lens 注入、kom 为 0**；其中 `--D-workspace-lens--/session-428c36e5-…` 第 4 行（`agent/inbox/spliced`, seq 3, target=next-step，mtime 2026-11-23T10:53:27Z，晚于 P4 收掉 kom）载荷 **4264 字节 / 2425 字符**，与 `lens-hooks-claude-code` 的 SessionStart 输出同形。
- **新增 `probe:hook`** `scripts/hook-inject-probe.mjs`：`zcode` 从 `~/.zcode/cli/rollout/model-io-sess_*.jsonl` 反证注入（ZCode 只对插件来源的钩子写 `hook.run.*` 日志，配置来源不落执行行）；`dsh` 从会话事件流按内容区分 lens/kom；`compare zcode` 把最近一次注入与当前 CLI 输出做逐字比对（实测 EQUAL）。只读、不联网、不调模型。
- **`verify:m42` 增至 29 项**，新增 A5 组“声明与证据一致”：A5.1 标“真机通过”的钩子格必须在本机拿得出注入记录（伪标当场红，已用 Claude Code 反向自测）；A5.2 有证据却没标通过时提示矩阵落后；A5.3/A5.4 校验注入非空且是 recall 的分条形态；A5.5 校验 DSH 能分开 lens 与 kom 两代记录。
- **`test/m42-gate.test.mjs` 增至 5 条**：新增“伪标真机通过必须红”，并把原有的汇总漂移、清单落后两条断言改成从表格实算后再注入——不再硬编码 9/10 这类会随矩阵更新失效的数字。
- **矩阵更新**：真机通过 11 / 代码就绪待重启 5 / 不适用 2 / 空格 0；未通过清单缩到 5 条（Claude Code ×2、Codex CLI · MCP、Qoder · MCP、CodeBuddy · 钩子）。
- **验证**：`npm run verify:m42` 29/29；npm test 461/461。

## 0.1.92 — 2026-11-23

M42 真实接入验收链（自动化侧）：把"编辑器接入"从自述变成可断言的数据——六编辑器 × 三件套矩阵落表、`verify:m42` 读表判缺格、健康度三态离线断言，并修正一处被误认为已验收的接入格。

- **矩阵权威表** `docs/editor-onboarding-matrix.md`：六编辑器（ZCode / Claude Code / Codex CLI / Qoder / CodeBuddy / DSH）× 三件套（MCP / 规则 / 钩子）共 18 格，每格三态（真机通过 / 代码就绪待重启 / 不适用）。当前实算 真机通过 9 / 代码就绪待重启 7 / 不适用 2 / 空格 0；汇总行由脚本实算比对，手填数字会被判红。
- **`verify:m42`**（`npm run verify:m42`，24 项）：A1 矩阵完整性（空格、非法态、"不适用"须与注册表一致、汇总对账、证据列非空）；A2 代码侧链路（六编辑器×三目标逐个 apply → 落盘路径与注册表真身一致 → 重复 apply 幂等且字节不变 → remove 只摘自己块、外来 servers/规则/钩子保留）；A3 健康度三态（无配置 / 有配置无会话 / 活跃会话；历史调用只算 configured，不算在线）；A1.9 未通过清单必须逐条覆盖表里所有待验证格，清单落后于表也会红。
- **门禁自身双向验证** `test/m42-gate.test.mjs`（4 条）：挖空一个格必须红、手改汇总计数必须红、删掉一条未通过清单必须红、正表必须全绿——门禁自己也要有红/绿证据。
- **纠偏（重要）**：DSH 钩子此前被视为"已验证"，实为 kom 时期的历史记录。`~/.dsh/sessions` 现存 71 条 `hooks-claude-code` 注入中 lens 为 0 条，故该格据实标"代码就绪待重启"；同理 ZCode / Claude Code / CodeBuddy 的钩子格均无 lens 注入记录，一律未标通过。真机侧 3 批 × 5 分钟的用户动作清单见矩阵 §三/§四。
- **真机证据口径**：通过格必须能回原文——`memory_mcp_call` client=`zcode` 行 1–21、`Copilot`（CodeBuddy）行 26–40、`dsh-mcp-client` 行 22–25；dsh 规则注入 989 字节取自会话 `session-2665b7e4-…` 第 10 行 `source.kind = agent-instructions`。
- **验证**：`npm run verify:m42` 24/24；npm test 460/460（原 456 + verify 回归 0 + 新增门禁自测 4）。
- **注意**：本版只做验收与断言，不改接入实现。真机侧未补齐前，M42 记"部分通过"，按 `docs/11` 连排纪律不拦阶段 B 起跑。

## 0.1.91 — 2026-11-23

CodeBuddy 桌面端接入修正：MCP、规则、钩子三件套全部对到真身位置；钩子改走 `settings.json` 直写（与 kom 同一通道），智能体页点"应用"即完成，无需插件市场。

- **真身路径**：CodeBuddy 桌面端（genie 扩展）MCP 读 `AppData/Roaming/CodeBuddy CN/connectors/mcp.json`（`~/.codebuddy/mcp.json` 是 CLI 的，桌面端不读）；项目规则读 `~/.codebuddy/rules/RULE.mdc`（旧口径 `AGENTS.md` 桌面端不读）。两处均为 2026-11-23 真机实证。
- **名册归因**：CodeBuddy 的 MCP initialize 自报 `clientInfo.name = "Copilot"`，注册表 clients 增加 `copilot`；名册行显示编辑器名（`label`）而不是自报串。
- **钩子直写 settings.json**：`~/.codebuddy/settings.json` 顶层 `hooks.SessionStart` 就是生效通道（kom 的 SessionStart/SessionEnd 钩子在此，开场注入实证）；genie 扩展源码优先解析 `hookSpecificOutput.additionalContext`（日志实证"SessionStart hook provided additional context"）。应用 = 追加 `matcher: startup` 组（与 kom 样张同形），移除 = 只摘带 `lens memory recall` 标记的组，kom 等用户钩子原样保留。
- **项目目录走环境变量**：genie 把项目根注入为环境变量 `CODEBUDDY_PROJECT_DIR`（源码实证），且命令里 `${...}` 在 Windows cmd 下不展开——recall 新增 `--project-env <NAME>` 由 CLI 直读环境变量，跨 shell 可靠；变量缺失时退回全局检索。
- **曾评估的插件市场方案已放弃**：CodeBuddy 的本地市场登记要经插件面板、字段形态无公开样张，自动化风险高于直写配置；仓库内不再保留插件市场目录。
- **验证**：npm test 456/456，覆盖 CodeBuddy apply/幂等/remove 与外来钩子保留、`--project-env` 端到端。
- **注意**：需重启 serve（加载新逻辑）并重启 CodeBuddy（钩子在启动时读）后生效；若此前在插件面板装过 `lens-memory-hook@lens-marketplace` 实验插件，请卸载，避免双注入。

## 0.1.90 — 2026-11-23

dsh 钩子接入修复与一键安装：SessionStart 钩子的两条根因（CLI 不认 `--hook-format=claude` 等号形式；dsh 只读沙箱里 recall 写库即崩）一并修掉；钩子改走 dsh 官方 content-only bundle 通道，记忆中心"应用"按钮一键完成安装。

- **只读 recall**：`searchHybrid` 新增 `touch` 开关（默认 true），`buildRecallContext` 透传；CLI `memory recall --hook` 传 `touch:false`——自动开场注入不再更新访问热度，更关键的是不再写库。根因实测：dsh 在只读沙箱执行钩子，`touchRows` 触发 `attempt to write a readonly database`，recall 崩溃、注入静默失败（探针日志同样因工作区外只读而"消失"，曾误判为钩子未触发）。
- **等号参数**：`parseArgs` 支持 `--key=value`（与空格形式同口径）。此前 `--hook-format=claude` 被当成布尔 flag，钩子输出退化为 zcode 形态，dsh 桥读不到 `hookSpecificOutput.additionalContext`。
- **官方 bundle 通道** `src/memory/dsh-bundle.mjs`：content-only bundle（manifest 声明 `dsh.bundle.patch`，patch insert 钩子桥行）经 `dsh plugin --profile desktop add` 安装——与 dsh 插件页同一 pnpm link 路径；安装位置探测覆盖非系统盘（本机装在 D 盘）；dsh CLI 缺失时返回插件页手动安装指引。
- **智能体页**：dsh 的"钩子"目标改为 bundle 交付——应用 = 写钩子文件 + 刷新 bundle + 自动安装，结果提示"重启 DeepSeek Harness 生效"；移除 = bundle patch 置空（合法禁用层）。profile 的 `cordis.patch.yml` 不再写钩子行（只留 MCP client 行），两处配置不再各管一半。
- **bundle 源入库** `dsh-bundle/`：manifest 与中英文案随仓库走；`cordis.patch.yml` 为机器生成（应用时写入本机 configPath），gitignore 不追踪。
- **验证**：headless 沙箱内 recall 无错误、会话出现 `hooks-claude-code` 注入（869 字节、位于用户消息之前）；一键应用端到端 ok/installed/enabled 全真；npm test 454/454。
- **注意**：需重启 serve（加载新 agents 逻辑）并重启 DeepSeek Harness（加载 bundle 与只读 recall）后生效。

## 0.1.89 — 2026-11-22

桌面端多主题与侧栏收口：用量/记忆两域共用一套主题 token，四套配色可切换并持久化；同时恢复品牌旋转环、统一底部工具区。

- **主题架构**：`shell.css` 新增 `--interactive` / `--accent` / 光谱 / 温度 / 表面等 token；`body[data-theme]` + `body[data-domain]` 两层覆盖。四套主题：深空（默认）、深海、熔岩、蓝图（亮色）。侧栏主题切换器写入 `localStorage.lens-theme`，`window.lensTheme` 暴露 get/set，并派发 `lens:theme` 事件。
- **用量页**：CSS 中硬编码青/紫/琥珀/绿改为主题变量；ECharts 在主题切换时重读 CSS 变量并重绘 `CHART_THEME`；SVG 光谱渐变改用 `--spec-a..d`；蓝图亮色单独校准筛选条、卡片与 hero 阴影。
- **记忆页**：背景改为星图 + 主题光晕；搜索、按钮、面板、统计卡走本域交互色；温度条改用 `--temp-*`；蓝图亮色覆盖；维护页原生白底信任级下拉收口到主题样式。
- **品牌与侧栏**：恢复品牌环旋转（16s 线性，环动 M 静，渐变随主题/域换色；`prefers-reduced-motion` 下停转）；底部工具按钮统一为“图标 + 左对齐文字”，记忆页“设置”从主导航移到底部工具区，与用量页一致；880 窄窗工具按钮收成图标。
- **验证**：Electron 离屏加载真实两页，四主题 1440、蓝图 1100/880，覆盖设置/智能体/调用分析/服务状态/维护视图；无横向溢出、无控制台错误，主题持久化通过；npm test 453/453。静态视觉稿落档 `docs/ui-preview/tech-ui-preview.html`（四主题可切换）。
- **注意**：本次只改渲染层与测试断言，不动采集、报表与记忆数据逻辑；服务状态仍在记忆页主导航。

## 0.1.88 — 2026-11-22

账单视图（成本菜单下新增）：月度/年度账单 + 本月成本预测。口径与成本视图完全一致（逐请求按价目表估、真实积分单列、未定价 token 不参与金额合计、模型别名同一套折叠），只是按本地自然月折叠。

- **账单引擎** `src/report/billing.mjs`：GROUP BY 本地月 × 模型 × 来源 × 星期 × 小时（成本引擎同款形态加月列），峰谷价逐桶精确；输出 `months` / `years` / `projection`。月份行含 partial 标记（进行中）、官方价/假设价拆分、已定价 token 占比。
- **预测 = 两个解释性节奏**，不做拟合模型：按当月节奏 = 当月至今日均 × 当月天数；按上月节奏 = 上月同期日均 × 当月天数（同期对比，上月同期单独一次分组查询，day ≤ 当日）。两档并排给出区间而不是伪精确；环比报日均差。真实库实测：本月至今 ¥28,814，预测区间 ¥39,291（当月节奏）～ ¥3,789（上月节奏）——环比 +937% 的月份，两档分开才不撒谎。
- **接入面**：`lens report billing`（CLI，md 导出含预测块 + 月/年两张表）；MCP usage_report kind=billing（REPORT_KINDS 17 种）；桌面"成本"菜单下新增"账单"导航项（预测卡片 + 月度账单 + 年度账单三面板）。账单窗口不受顶部时间筛选影响（月份本身就是窗口），来源/模型/项目筛选生效；`_day` 参数让预测按日换缓存键（无 ingest 也不会展示过期预测）。
- **测试**：新增 4 组（月/年分桶 + 口径拆分 / 预测数学 + 同期环比 / 别名折叠进定价 / 空库边界）；侧栏守卫测试 8 → 9 视图（账单是新的问题视图，不是按报表种类膨胀）；npm test 453/453。
- **注意**：桌面端重启 serve 后生效；预测口径 = 估算金额（未定价 token 不参与），上月同期无数据时该档显示 —。

## 0.1.87 — 2026-11-22

模型别名映射（成本口径收敛）：各编辑器对同一模型上报的字符串五花八门（渠道前缀、后缀、内部路由名），未定价变体在成本视图里一字一行还各自标"未定价"。新增配置驱动的查询期折叠，原始数据不动。

- **映射层** `src/report/model-alias.mjs`：`lens.config.json` 新增 `modelAliases` 块（键 = 原始串，大小写不敏感匹配 model_display/model_raw；值 = 规范显示名）。映射语义 = "同模型同价"断言：变体映射到已定价规范名 → 继承其价目行并入已定价桶（raw 命中价目时仍以 raw 硬证据优先）；映射到无价目名 → 折叠成一行诚实"未定价"。库内 model_raw/model_display 永不改动（只读采集纪律）。
- **成本视图**（cost.mjs）：分组身份先过别名再定价/落桶——`trae-cn/deepseek-v4.1-flash-max` 等变体不再各占一行；summary.note 追加"模型别名 N 条生效"让口径随行。**模型过滤器**（engine.mjs buildFilters）：与项目过滤器同款 drill-down 契约——选规范名命中全部被折叠的原始拼写（`model_display IN (...) OR model_raw IN (...)`）。
- **实机配置**（~/.lens/lens.config.json）：trae-cn 变体（版本号明示 v4.1-flash）→ `DeepSeek-V4-Flash`（并入已定价桶，估算 +¥38.6/全量口径）；astudio/xdeepseek-flash-in（版本不明，不擅自挂价）→ `DeepSeek（渠道变体）`；sn-qwen4-max(-p) → `Qwen-Max（渠道变体）`。全库口径未定价模型 19 → 17、成本行 28 → 26；真实积分不变（映射不动积分）。Auto / qmodel_latest_preview / lmodel / hy4flash-free / Qwen3.7-Max / sn-sensenova-\* 连家族都无法从字符串断言，保持原样——用户确认后加一行配置即可。
- **范围边界**（落地修订）：v1 只折叠成本视图（用户的痛面）；分布/接口视图按设计展示逐源原始拼写（那是它存在的意义），总览 top 模型维持原样。价目表自带 aliases_json 机制不变（`lens price set --aliases`），两套是互补层级：价目别名管"谁能挂价"，配置映射管"显示与桶怎么折"。
- **测试**：新增 4 组（helper 归一化与反向展开 / 已定价继承 + 未定价折叠 + 只读断言 / 过滤器展开与空映射精确回退 / 默认配置零行为变化）；npm test 449/449。
- **注意**：serve 启动时读配置——改 modelAliases 需重启 serve（桌面"重启后台服务"按钮）生效；CLI/单次命令即改即生效。

## 0.1.86 — 2026-11-22

M41 检索评估基线（09 卡第三阶段收官，轨 1）：给检索质量一个可复算的基线，"要不要做重排迭代"由数据拍板。只读评估纪律：不改排序与配置。

- **标注集基准器** `src/memory/eval-bench.mjs`：与 feedbackReport（用户回评驱动，M34）互补——吃"查询 × 期望命中"标注集，跑真实检索管线（混合 + 纯关键词两路），输出 R@k / MRR / 分形态命中与通道分布；命中判定 = 期望标题精确匹配（NFC + trim）。CLI `lens memory eval --bench <file> --topk N --json`。
- **基线数字**（标注集 34 条落档 `docs/memory-eval-set-2026-11-22.json`，四形态：两字词 8 / 词中断 10 / 标识符子串 8 / 同义转述 8；库内活跃 525 条，快照 2026-11-22）：全量 R@8 **91.2%**、MRR **0.651**（混合路）；两字词 100%（LIKE 兜底实证有效）、同义转述 100%（bge-m3 语义腿立功）、词中断 70%（最弱形态，3 例未命中留观）；纯关键词路 R@8 64.7%——向量腿贡献 +26pp。**判定：达建议线（≥80% / ≥0.55），重排迭代不立项**；报告落档 `docs/memory-eval-baseline-2026-11-22.md`（含未命中明细与复跑命令）。
- **万级 p95 复测**（M31 门槛）：合成 10,000 条随机 1024 维向量，sqlite-vec + stub embedding 全链——p50=4ms / p95=4-5ms，门槛满足（承诺 <100ms）。
- **测试**：新增 3 组（聚合数学 / runBench 管线路径与只读纪律 / CLI --bench 端到端）；npm test 445/445；verify:m34 不回退。机制由单测覆盖，不单设 verify:m41——基线数字由报告内命令独立复跑（落地修订）。
- **注意**：bench 只读（searchHybrid 仅 touch access_count）；标注集生成脚本在 `.box-agent-scratch/m41-baseline.mjs`（临时目录万级合成不入真实库）。

## 0.1.85 — 2026-11-22

M40 安装版免系统 Node（09 卡第三阶段，轨 2）：把 M21 落地时的分发硬伤收掉——装了 Lens 不再要求 PATH 里有 Node ≥22.15，"双击安装即全功能"补成真命题。

- **serve 托管换内置 runtime**：桌面"重启后台服务"默认 `ELECTRON_RUN_AS_NODE=1` + Electron 自带二进制拉起 serve（nodeBinary=process.execPath），`LENS_NODE` 显式指定系统 node 时优先；spawn env 并入 `LENS_RUNTIME_EXE` 供子面使用。verify:m40 A 组实证：剥离 PATH 的环境下内置 runtime 真起 serve 且 /health ok。
- **hook 命令三级回退**（agents.mjs）：① 系统 node 在 PATH → `node "<entry>"`（现网零迁移）→ ② 缺失但 serve 由内置 runtime 拉起 → 写 `~/.lens/bin/lens-node.cmd|.sh` 垫片（内容 = ELECTRON_RUN_AS_NODE=1 + 内置 exe；cmd/PowerShell/POSIX shell 通吃），hook 命令指向垫片 → ③ 全局 lens bin（shebang 仍需 node，已知边界）。垫片真实执行一条 CLI 端到端实证（B3）。
- **关于页**：运行环境行新增 serve 托管形态标注（内置 runtime / 系统 node（LENS_NODE））；README 环境要求同步更新。
- **测试**：npm test 442/442（agents 现网形态零变化——系统 node 在场走第一级）；verify:m6/m20/m21 不回退；verify:m40 6 项全绿。
- **注意**：桌面端重启后生效；已生成的 hook 命令不变（系统 node 在场时形态与历史一致），只有系统 node 缺失的新环境才写垫片。

## 0.1.84 — 2026-11-22

M39 备份自动化（09 卡第三阶段，轨 2）：`~/.lens/` 双库唯一真相源的定时快照进 serve，默认关、配置热生效，消除"库被删掉历史全丢"的最大运维风险。

- **worker** `src/store/backup-worker.mjs`：serve 内置 60s 心跳，每次心跳**重读配置文件**——`backup.enabled / intervalHours / keep` 改完免重启生效；开启后启动 10s 补跑一轮（增量快照幂等），此后按间隔对 lens.db 与 memory.db 双库各出一份 VACUUM INTO 快照（integrity_check 逐份校验）。
- **backup.mjs 泛化**：runBackup/listBackups/pruneBackups 支持 memory 前缀（`memory-*.db` 与 `lens-*.db` 同目录同纪律）；保留策略只删自家前缀文件，备份目录里的无关文件绝不触碰；顺带补 L-3 同款 busy_timeout=5000（独立备份连接此前裸奔，serve 并发写时 VACUUM INTO 会 SQLITE_BUSY）。
- **状态面**：/health 新增 backup 块（enabled/intervalHours/keep/lastRunAt/lastSnapshots/lastError/totalRuns）；记忆中心"服务状态"页新增"定时备份"面板，未开启时显示开启方法（lens.config.json 的 backup 块），开启后显示节奏、保留数、最近快照与大小。
- **测试**：新增 4 组单测（默认关零 IO / 双库快照+保留裁剪+无关文件保全 / 同秒 -N 序号不覆盖 / 持写事务下快照等锁成功——D11 口径）；`verify:m39` 5 项 serve 集成断言全绿（默认关 /health + 零备份目录、开启补跑双库 integrity ok、保留裁到 keep、无关文件幸存）；npm test 442/442；verify:m5/m10/m37/m38 不回退。
- **注意**：serve 需重启到 0.1.84 生效；开启开关即 `"backup": { "enabled": true, "intervalHours": 24, "keep": 7 }`，沿用"默认关、显式开启"纪律；不做远程备份（数据不出本机护栏）。

## 0.1.83 — 2026-11-22

M38 用量 MCP 工具面 + A-6 适配器契约收尾（09 卡第三阶段，轨 2）：编辑器里的 agent 现在能反查用量——两域在 /mcp 合流；两轮审计唯一未闭环项 A-6 关账。

- **usage_report / usage_query 工具**（挂同一 /mcp，只读）：与 `/api/report`、`/api/query`、CLI `report`/`query` 同引擎同参同值（buildReport/buildQuery 直调，无独立口径）；工具描述写触发场景（"某项目/模型/时间段烧了多少 token/钱"）；总工具面 serve 态 = 记忆 9 + 用量 2 = 11（不触发折叠）；usageDb 未接的纯记忆部署保持 9。`with_dimensions` 把维度清单并入 usage_report（决策 7：不独立工具）。入参 snake_case → CLI kebab-case 旗标单一映射（A-3 教训的用量侧对位）。
- **审计**：usage 调用逐条落 memory_mcp_call（沿用 0.1.75 口径——入参记录、出参 kind+行数+前 5 行样本，调用分析页可见）。
- **A-6 收尾（audit-2026-11-21 A2，两轮审计唯一遗留）**：`defineAdapter` 强制 chunked 声明——每个适配器注册时必须显式回答"一条完整请求能否跨多次读取"，漏答启动即报错（workbuddy-intl 在实现中被当场拦截，机制自证）；dsh/raccoon/codebuddy/workbuddy×2 = true（parseState/游标续接族），zcode/minimax/qoder×2/fixture = false（行原子）。raccoon/dsh 测试对 assertCrossChunkContinuity 的引用进 verify:m38 静态检查。
- **测试**：memory-mcp 单测 +2（工具面两形态、三方同值含审计断言；node:sqlite null 原型行 JSON 归一后比对）；`verify:m38` 11 项全绿（声明强制/契约接线/CLI-引擎-MCP 三方对齐/审计）；npm test 438/438；verify:m0–m1–m9–m11–m27–m28（chunked 声明触碰全部适配器）与 m30–m34、m37 全部全绿。verify:m32/m34 A1 收回"纯记忆面"职责边界（serve 态 11 工具由 m38 D1 守护）。
- **注意**：serve 需重启到 0.1.83 生效（新工具面在 /mcp initialize 时下发）；各编辑器的 MCP 会话需重连才能看到新工具。

## 0.1.82 — 2026-11-22

M37 记忆自动沉淀（会话原料采集，09 卡第三阶段首个里程碑）：编辑器会话日志自动抽取记忆候选，人工放行后入知识层——记忆中心从"手工图书馆"补上"自动生长"一环。

- **探针先决（09 卡落地修订）**：首批源 dsh（7d 6015 请求，`user/message.source.kind` 干净分离真人输入）+ raccoon（3228，同族结构）；启发式抽取实测 ≈0 产量（40 会话全扫，标记行 0 真实命中、决策词过滤 0 候选）——kom LESSON 模式的前提（人工维护日志）在编辑器会话中不存在，触发卡面预留的 LLM 路径启用。
- **采集器** `src/memory/collect.mjs`：只读增量（游标=行号，持久化 `memory_collect_state` schema v4；多帧 zstd 整解码+行流拼接，日级节奏下开销可忽略）；torn 尾行不消费；读失败隔离（D15 教训）；双腿抽取——标记行（LESSON:/教训：/决策：/约定：/NOTE: 行首）即时落候选，用户消息批量过本地 Ollama（复用 recap 的 /api/generate 客户端）判"持久事实"以**模型重述句**落候选（原文不落库：进 prompt 的只有用户单条消息，全库含审计/状态/FTS 扫描断言原话不存在）。LLM 失败/禁用→跳过并消费游标不滞留；单轮消息配额 20；标记行候选哈希去重、拒绝过的同文不复活。
- **候选隔离**：`status=candidate`（status 列无 CHECK 无需物理迁移）；store 去重面扩展到 active+candidate（重复采集/手写撞车不再开新行）；默认检索/recall/列表全部排除，`includeCandidates` 显式可见；embedding_status=deferred——未放行不做无用向量计算，放行置回 pending 交 worker。
- **放行闭环**：`releaseCandidates`（trust 逐批可选默认 reported，放行撞同文活跃条目时候选归档不撞唯一索引，逐条审计）；维护页新增"待放行候选"视图（列表/展开/批量放行/拒绝二次确认/立即采集）；API `/api/memory/candidates*` 与 `/api/memory/collect*`；总览新增"待放行候选"卡；serve worker 默认每日一轮（60s 心跳门控，不与用量 tick 共节奏），CLI `lens memory collect` 手动跑。
- **验收网补课**：verify:m30 A2/A3（schema 版本硬编码 1，0.1.69 起已 stale）、verify:m33 D3/E1（五视图断言，0.1.77 共享壳后 stale）修正到当前口径——至此 m30–m34+m37 六个脚本全部全绿。
- **测试**：新增 5 组单测（隔离/游标/LLM 隐私/放行闭环与不复活/注入拒收）+ `verify:m37` 15 项；npm test 437/437，verify:m30–m34、m37 全绿；真机首跑：76 会话文件、40 条真实消息过本地 Ollama 7 轮零错误，0 候选（模型如实拒绝把问句当事实——探针预测的诚实产量）。
- **注意**：serve 需重启到 0.1.82 生效（worker 与候选 API 是 serve 进程行为）；首次真实产量取决于日常会话里"拍板型发言"的密度，候选队列宁滥勿缺由人工把关。

## 0.1.81 — 2026-11-22

接力棒保鲜提示：开场注入在接力棒停更超过阈值时追加一行续写提醒，防"收尾续写"纪律断链后无人察觉（0.1.80 之前正是"写侧断链 + 读侧注入缺失"叠加才长期未被发现）。

- **机制**：`buildRecallContext`（hook / CLI recall / MCP memory_context 共用）对 scope 内置顶接力棒（kind=relay）独立查询停更时长——超过 `retrieval.relayStaleDays`（默认 1 天）即注入尾部追加一行：`（提醒：接力棒已 N 天未更新（上次更新 本地时间）；本场收尾若有进展，请用 memory_update 续写接力棒）`。多条在 scope 内时点名"最旧一条"并报条数。
- **设计口径**：提示独立于置顶并集的 LIMIT 查询——relay 被挤出注入时提醒反而更要紧；提示是尾行不是条目（不计 items，token 计入 used）；刚续写过（阈值内）零打扰；MCP memory_search 纯相关性语义不受影响。阈值可配（`lens.config.json` → `memory.retrieval.relayStaleDays`），设大即关。
- **测试**：新增回归（固定老时间戳触发提示且点名续写动作 / 提示不计入 items / 阈值放宽即关 / 收尾续写后提示消失，全组钟面无关）；npm test 432/432；verify:m32 18/18、verify:m34 23/23 不回退。
- **注意**：serve 需重启到 0.1.81 生效；本机接力棒刚续写故实机注入暂无提示，属预期。

## 0.1.80 — 2026-11-22

开场注入保底接力棒：修"置顶恒最前"在融合池外失效的结构缺陷——hook 会话开场看不到接力棒，接力棒约定断链。顺带把 verify:m32/m34 五项存量陈旧断言修到当前口径。

- **根因**：searchHybrid 的"置顶恒最前"只作用于 RRF 融合池内部（向量 Top-K + FTS Top-K 的并集）——置顶条目若对查询既无关键词命中、向量相似度也不足（接力棒正文是"焦点/下一步"流水，对 hook 标准查询"本项目约定与历史决策"常属此类），根本进不了池子。0.1.69 验收"relay 排名第一"依赖当时 158 条的小库；529 条竞争下 relay 静默掉出，开场注入只剩 4 条 kom 旧条目（用户报告"接力棒一直没更新"的读侧根因，实测 825/1500 tokens 预算远未用满即排除，非预算截断）。
- **修复（recall 层并集保底）**：`buildRecallContext` 在检索结果之外，把 scope 内（本项目 + 全局）置顶活跃条目并集补回、恒排最前（上限 4 条，updated_at 倒序；已命中检索的置顶行沿用原得分，并集补回的行 via=pinned / score=null）；返回值新增 `pinned` 计数可观测。MCP memory_search 的纯相关性语义不变——保底只落在"开场注入"语义层（recall CLI / memory_context），空查询冷启动也不再静默空注入。
- **verify 陈旧断言修复（5 项，stash 对拍确认改动前即红，与本次无关）**：verify:m32 A1 七工具 → 九工具（M34 加 context/feedback）；verify:m32 C2 与 verify:m34 E1 按 0.1.75 审计口径改写（入参记录是拍板行为，隐私边界收敛到"检索类 output 不重复条目正文"）；verify:m34 A6/A7 适配 {input, output} detail 形态。M34 与 0.1.75 落地时 verify 脚本没跟上，验收网自那时起静默失守。
- **测试**：新增回归（置顶 relay 零关键词命中仍进注入且排最前 / 他项目 relay 不越界 / 空查询只剩保底）；npm test 431/431；verify:m32 18/18、verify:m34 23/23。
- **注意**：serve 需重启到 0.1.80 生效（recall 是 serve/CLI 进程行为）；接力棒本体已手工续写（数据操作）。写侧纪律另记：收尾续写接力棒依赖每场会话自觉执行 AGENTS.md 约定，0.1.76–0.1.79 各场均未执行。

## 0.1.79 — 2026-11-22

记忆中心页时间显示修正：库里时间戳是 UTC ISO，页面此前 raw slice 把 UTC 当本地时间上屏（截图里"04:51:30"实际是本地 12:51）。

- **fmtTime 换本机时区**：结果卡、详情留痕、总览最近写入、维护审计/拦截日志、调用明细、服务状态连接时间等全部 13 处展示点一并修正（`new Date` → 本机墙钟）；无效时间戳原样回退。
- **测试**：npm test 430/430——页面测试补两条断言（fmtTime 必须走本地换算、raw UTC 切片清零）。
- **注意**：纯渲染层改动，桌面端重开即生效；库内存储口径不变（仍 UTC ISO），仅展示换算。

## 0.1.78 — 2026-11-22

服务状态页两个真实反馈修复：编辑器名册不再漏掉空闲的常驻编辑器；失败的向量不再永久滞留。

- **编辑器名册合并"最近活跃"**：`已连接编辑器`原先只列 live MCP 会话——JSON 响应模式下会话 10 分钟空闲即被剪枝，挂着没调工具的常驻编辑器（如空闲的 zcode）会显示成"当前没有活跃的 MCP 会话"。现 /health 新增 `mcpRecent`（近 24h 调用审计回读，client 即 initialize clientInfo 落库值），页面把 live（在线/空闲 X，绿）与最近活跃（灰，"Xm前 · 近24h N 次调用"）合并成一张名册；两段都空才显示空态（文案指向"智能体"页）。
- **向量失败自愈**：embed worker 原先只重试 pending 行，failed（3 次尝试用尽）永久滞留——kom 迁移当晚 03:18 的一条接力棒（#528 novel-store）因本地嵌入服务瞬时不可达被永久判死，停滞至今。现 worker 在无 pending 工作时每 10 分钟把 failed 行拉回 pending（每档最多 8 行限流，端点持续不可用时不死循环打服务）；missing_api_key / dimension_mismatch 重试快速失败、代价可忽略。
- **失败可定位**：健康汇总与总览"嵌入健康"面板不再只报个数——点名前 3 条失败条目（#id 标题），服务状态页"记忆库健康"行直接列出并注明自愈机制，无需翻库排查。
- **测试**：npm test 430/430——新增 worker 自愈回归（不可达打挂 → 端点恢复 → 自动重排队 → 补成 ready）；页面断言名册合并与失败点名。
- **注意**：worker 自愈与名册合并都是 serve 进程行为，需重启到 0.1.78 生效；重启后首轮 tick 即会把 #528 拉回重嵌（本地 Ollama 当前在线），无需手工处理。

## 0.1.77 — 2026-11-22

桌面端两域 UI 壳统一与双配色：用量分析与记忆中心共用一个侧边栏壳，按域切换配色；消灭白色滑块。

- **共享壳（公共区域）**：新增 `shell.css` + `shell.js`——设计系统 token、侧边栏骨架（品牌 + 域切换 + 菜单项 + 脚注样式）、窄窗折叠、深色滚动条收口一处；两页 HTML 只保留各自的菜单项与脚注内容，品牌与域切换由 shell.js 统一注入（单一品牌标：渐变 M + 按域副标题）。页面 CSS 不再各自维护一份几乎相同的侧栏与 :root（重复约 120 行）。品牌字体（Space Grotesk / JetBrains Mono，本地内置）挪进 shell.css——此前只在 dashboard.css 声明，记忆中心页从未真正吃到品牌字体。
- **两种配色风格**：`body[data-domain]` 是唯一域开关——用量分析=琥珀（观测仪面盘，域 tab 高亮 + accent 高光；nav 激活态保留其青色身份色），记忆中心=紫罗兰（藏书目录，域 tab / nav 激活 / 主按钮全线紫色）。换域即换色，token 只在 shell.css 定一次。
- **深色滚动条**：全局 `::-webkit-scrollbar` 深色滑块 + Firefox `scrollbar-color` 回退——调用明细出入参等所有滚动容器不再出现系统白色滑块（用户截图指出的白滑块即此）。另补 `:focus-visible` 键盘焦点圈（按域 accent）。
- **测试**：npm test 429/429——域切换断言迁移到 shell（壳持有两条域链接），新增 shell 契约测试（双域 accent 声明、深色滚动条规则、两页 data-domain/接壳标记、页面 css 不再重复定义 :root/#sidebar/#domain-switch）；真机浏览器双页截图核验（壳注入、双配色、滚动条形态）。
- **注意**：桌面端重开即生效（渲染层文件随包加载，无需重启 serve）。

## 0.1.76 — 2026-11-22

第二轮审计（docs/audit-2026-11-22/，含独立复审）全项修复：1 个 serve 存活性缺陷、1 个检索正确性缺陷、6 个 MCP/API 工具面缺陷（含复审新增 M-6）、若干保真/事务/资源项。npm test 428/428。

- **P0 存活性（H-1）**：`/api/memory/*` 挂载处包错误边界——原先裸挂，单个坏请求的 promise 拒绝按 Node 默认行为终止常驻 serve（用量监控 + MCP + SSE 一起下线）；`lens serve` 进程加装 `unhandledRejection`/`uncaughtException` 兜底（记录后继续跑；只装在 serve 命令，其他 CLI 子命令保持快速失败）。
- **P0 检索正确性（H-2）**：updateMemory 在内容实际变更（title/body/tags，与 embedInputFor 输入一致）时把 embedding_status 置回 pending、清空向量并重置尝试次数——原先编辑后旧向量永久参与向量召回与近重去重，直到更换 embedding 模型才重嵌。pin/unpin 等元数据编辑不动向量。
- **P1 MCP/API 工具面（M-1/M-2/M-6/M-3/M-4/M-5）**：MCP 参数边界立 `mapMcpArgs` 单一映射（A-3）——memory_list 的 `project_key` 过滤静默失效、memory_save 的 `pin`/`project_key`/`session_id` 三处静默丢一并修掉（M-6 为复审新增：MCP 存的记忆全部无项目归属进全局池）；feedbackReport 兼容 0.1.75 对象形态 detail（原只认旧数组形态，0.1.75 后 precision@k/MRR 恒 null，测试夹具同步补新形态）；updateMemory 的 projectKey 与 save 侧同走 memoryProjectKey 归一（原样入库会让条目从项目视图消失）；buildRecallContext 的 limit 并入 filters（原放 options 被 searchHybrid 静默忽略，潜伏雷）。
- **P2 索引生命周期与事务（A-2/L-1/L-2）**：向量索引维护挪到写侧——embed worker 批次 ready 后增量插索引（vecIndexAppendBatch），读路径 ensureVecIndex 只兜底：结构失配（模型/维度变更、索引表缺失）立即重建，仅 count 失配受 30 秒节流（原先背填期间每次搜索触发一次全量重建，且 DROP/CREATE 裸在事务外）；重建整体入事务；searchHybrid 对 ensureVecIndex 异常降级 cosine 兜底而不是报错。importMemory 整体事务 + 保真（archived 状态与 created/updated 时间戳原样带回，归档导入不参与冲突标记）；runInTransaction 支持嵌套（SQLite 不允许 BEGIN 嵌套，原先组合调用即炸）；resolveConflict 的 supersede 多语句入事务。
- **P3 边界与口径（L-3/L-4/A-5/A-6/A-7/A-8）**：`/api/memory/search` 的 limit 封顶 100、backupMemory 连接补 busy_timeout=5000（node:sqlite 默认 0）；applyConfig 的 target 白名单校验（原 truthy 检查放行 `target:'id'` 后炸 TypeError，H-1 同根）；memory_mcp_call 保留策略落地（30 天 + 窗外最新 1 万行双保险，审计写路径按天节流清理，A-5 前瞻项）；适配器跨块契约协议化——parseState 续接契约文档进 base.mjs + 通用 `assertCrossChunkContinuity` 断言接线 raccoon/dsh 测试（游标 JSON 往返模拟持久化）；桌面端 restartServe 从旧进程命令行回读 `--db/--config/--memory-db` 原样带上（原只带 --port，手工起参的 serve 重启后数据"消失"）；调用分析 byDay 改报告时区本地日期（原 UTC 截断，与用量域对账差一天）、短词场景 FTS 超取加倍、MCP 无 embedding 回退路径并入 store.searchMemory（access touch 与混合路径对齐）。
- **测试**：新增 15 个回归——H-1 挂载守卫（真 server 打坏请求断言进程存活）、H-2 向量失效/pin 不动向量、MCP 边界 snake_case round-trip、report 对象形态、update 归一与 null 清空、recall limit、vec 写侧增量免重建/节流/表缺失立即重建、导入保真（状态+时间戳+不污染冲突）、事务嵌套与整体回滚、A-7 携带参数三形态、A-6 两个适配器跨块对账；审计复现脚本 9 项中 7 项转 OK，余 2 项（B2/B3）是脚本直调 store 层的旧框架——修复按 A-3 落在 MCP 边界，产品路径由 MCP round-trip 回归覆盖。
- **注意**：serve 需重启到 0.1.76 生效（挂载守卫、worker 增量索引、保留策略均为 serve 进程行为）；H-2 只对修复后的新编辑生效，历史陈旧向量由节流重建/模型变更时追平。

## 0.1.75 — 2026-11-22

调用分析补逐条明细：时间/编辑器/工具/耗时/状态 + 可展开的出入参。

- **口径变化（库主拍板）**：放开 M34“query text never lands”的审计约束——记忆库本身就在本机存同类内容，调用审计面不再例外。**入参**全量记录（长文本 4KB 截断），**出参**只记条目 id/标题/总分（正文按 id 回库取，不重复占库），失败调用记错误消息；单条 detail 序列化超 16KB 整体降级为截断标记。query_hash 保留（跨调用对账不变）。
- **API**：`/api/memory/calls` 的 recent 扩到 100 条并带解析后的 detail（0.1.75 前的旧行是纯 id 数组，包装成 `{legacyIds}` 单一路径渲染；坏 JSON 归 null）。
- **页面**：调用分析“最近调用”升级为明细表（时间/编辑器/工具/耗时/结果数/状态/出入参），出入参点“展开”看格式化 JSON；旧数据显示遗留形态说明。
- **测试**：MCP 审计断言全面翻新——入参原文在库、库内正文不重复入库、排名顺序一致、save 输出带行 id；npm test 413/413。
- **注意**：明细只在 serve 重启到 0.1.75 之后的新调用产生，旧行保持遗留形态。

## 0.1.74 — 2026-11-22

dsh 三件套补全（用户提供实证：钩子桥插件 + 原生 MCP），并清掉 P4 漏网的 kom dsh 钩子残留。

- **dsh 钩子**：新 `dsh-hooks` 格式——独占文件 `~/.dsh/profiles/desktop/lens-hooks.json`（Claude 组结构，桥插件按 cordis 补丁行的 configPath 整读）；默认命令 `lens memory recall --hook --hook-format=claude --project "$PWD"`，经 PowerShell 执行故不带 bash 专属的 `|| true`。
- **`--hook-format=claude`**：`lens memory recall --hook` 新输出形态 `{continue, hookSpecificOutput:{hookEventName:'SessionStart', additionalContext}}`（dsh 桥按 Claude Code 语义消费；kom boot 同形态 2026-11-18 桌面版实测注入成立）；默认仍为 ZCode 严格形态。
- **dsh MCP**：新 `dsh-cordis` 格式——cordis.patch.yml 文本节切片（`# lens-memory:start|end` 标记块），一块管理两行：`lens-hooks-claude-code` 桥插件行（configPath 指向 hooks 文件，正斜杠 POSIX 形态防 YAML 非法转义）+ `lens-mcp-client` 行（streamable-http + url）；apply 原位替换、remove 整块摘除，用户其余补丁行原样。
- **kom 残留清理**：cordis.patch.yml 的 kom-hooks-claude-code insert 行与两份 kom-hooks.json（根 + profiles）退役清除（备份在 `~/.lens/backups/kom-retire-20261122/`）——P4 盘点当时只扫指令文件，钩子/接线面漏网，教训记入 docs/08 落地修订第 11 条。
- **验收**：npm test 413/413（新增 dsh cordis 块往返/幂等/用户行保全/configPath 正斜杠断言）；真机 apply 三件套全 applied，listEditors 对账一致；claude 形态输出实测 2180 字符上下文。dsh 侧待真机会话验证钩子触发与 MCP 会话名单。

## 0.1.73 — 2026-11-22

检索页项目过滤器升级：下拉候选 + 片段模糊匹配。

- **后端**：`listMemory` 新增 `projectLike`（`project_key LIKE %片段%`，转义注入安全；模糊优先于精确键，同传互斥按模糊走），`/api/memory/list` 读 `project_like` 参数；`/api/memory/overview` 附带 `projects` 去重清单（活跃条目按 project_key 分组计数，条数多在前）。
- **前端**：项目过滤改 datalist 下拉（Chromium 原生子串过滤，选项带条目数），手输片段（"len"）走服务端模糊命中 `d-workspace-lens`；类型/范围/信任/状态变更即重查，项目文本防抖 300ms；过滤变化后旧选中项不在新列表时详情面板回到占位提示；记忆变更 SSE 帧同步刷新项目清单。
- **测试**：store 级 projectLike 五态断言（片段/全名/不命中/模糊优先/转义）+ API 级 overview.projects 与 list?project_like 断言；npm test 412/412。
- **注意**：project_like 与 overview.projects 是 serve 侧新路由行为，常驻 serve 需重启到 0.1.73 才生效（已重启换血）。

## 0.1.72 — 2026-11-22

修复 0.1.71 浏览模式“重启后仍看不到内容”：`runSearch` 改写时删掉了 `const list = $('search-list')` 声明，空查询分支引用未声明标识符——在 `await call()` 之后异步抛 `ReferenceError`，连接灯已绿但 DOM 原地不动（用户截图即此状态）。补回声明；`node --check` 查不出未声明引用，新增 DOM 桩冒烟脚本（`.keep-memory/local/memory-page-smoke.mjs`，不入库）在 Node 里真跑渲染路径：浏览模式 7 张接力棒卡片、kind 徽标、检索端点切换、空态文案全部断言通过。

## 0.1.71 — 2026-11-22

记忆中心页补内容浏览面：修复“页面只有调用记录，看不到记忆内容”。

- **根因**：检索视图只调 `/api/memory/search`，而空查询在混合检索里返回空列表——页面落地即空，全库内容与接力棒无处可看（后端 `/api/memory/list` 自 M33 就在，前端从未接）。
- **浏览模式**：检索视图空查询回退 `/api/memory/list`（置顶在前、更新时间倒序，limit 100），首屏即见全部接力棒与最新记忆；输入关键词才切混合检索，两种模式的空态文案分开。
- **类型过滤补全**：f-kind 下拉从 4 项（note/decision/preference/fact）补到 10 项，新增 relay（接力棒）/convention/term/lesson/preference/overview/tool；筛选行加“接力棒”快捷按钮（一键清空查询、kind=relay）。
- **列表卡渲染**：浏览模式无分数字段——改显 kind 徽标；检索模式保留分数分解与通道标注。
- **验收**：memory-page 守护 4/4 绿；真机 API 实证 browse list 首屏 5 条全为接力棒（置顶排序生效）、kind=relay 过滤返回 7 项目接力棒。改的是渲染端文件，重启桌面端后生效。

## 0.1.70 — 2026-11-22

kom 退役迁移 M36 的 P3–P4 收官：全量落库、编辑器接线、kom 全面退役。

- **P3 全量导入**：其余 6 项目知识层 + 全部日志 LESSON 落库（新建 370 条，库内 528）；每项目抽查 3 条检索命中全过（mingchao-yuetan / novel-store 本就模板为主，relay+lesson 如实反映）。
- **占位符过滤**：kom 模板占位符（“决策标题”、"例：…"）不迁（7 条解析层拦截）；库内误入 3 条已归档；新增“已处置条目不复活”语义（归档过的 kom 条目重跑不重建，人工处置优先）。
- **归档清冲突标记**：`archiveMemory` 归档时把本条从对侧 `conflicted_with` 引用摘除（07 卡“保留（清标记）”处置闭环补全），新增测试；导入中 1 对冲突（同事实 conventions/lesson 双记）按此处置完毕。
- **P3 编辑器接线**：claude（mcp+rules+hook）/ codex / qoder / codebuddy（mcp+rules）/ dsh（rules）全部 applied，`listEditors` 六编辑器 configured 对账一致；配置写入均自动备份。
- **P4 kom 退役**：12 处指令文件 kom 块摘除（6 编辑器面 + 6 项目根，lens-memory 块原样保留，整目录备份 `~/.lens/backups/kom-retire-20261122/`）；8 处技能链接拆除（7 编辑器 + magpie 库中转层，仅删 ReparsePoint，kom 仓库原样未动）；6 个项目 `.keep-memory` 冻结标注并各自提交（mingchao-yuetan 重做提交隔离了仓库内先前暂存的无关 WIP）。
- **验收**：npm test 411 项全绿（410 + 归档清标记 1）；全量 dry-run 重跑收敛为零操作（523 已入 + 6 内部重复 + 7 占位符 + 4 已处置，writable=0）。P4 gate（连续 2 个真实会话无 kom 正常接力）留待真机观察。

## 0.1.69 — 2026-11-22

kom 退役迁移 M36 的 P0–P2 三阶段交付：迁移卡、导入器与第一批落库。

- **迁移卡**：新增 `docs/08-kom-retire-migration.md`（M36，07 卡挂追加卡条目并记录重启触发器命中）——数据映射、阶段 gate 与回滚、落地修订齐全；kom 全局层与 7 个项目层盘点数字以实测为准。
- **project_key 全链路规范化**：新增 `src/memory/project-key.mjs`（Windows 反斜杠/`$PWD` 正斜杠/短名统一收敛到用量域同款 `d-workspace-lens` 口径）；`saveMemory` 写入与 `buildMemoryFilter` / `listMemory` / 混检 boost 三处过滤边界统一归一——hook 传原始路径才能命中存储键。新增 `test/memory-project-key.test.mjs` 4 项。
- **recall 并入全局**：`buildRecallContext` 默认 `includeGlobals`（`project_key IS ? OR IS NULL`），SessionStart hook 带 `--project` 时用户级偏好不再被过滤掉；`memory_search` 严格过滤语义不变。
- **导入器** `scripts/kom-import.mjs`：dry-run 默认出清单（`.keep-memory/local/kom-import-*.json`）、`--apply` 写库；分节拆条一事实一条（profile/coding-style/toolchain 逐条、conventions 带别名转 tags、decisions 四段式、glossary 表行、INDEX 概览与常用命令、日志 LESSON 抽取、open-loops→relay）；幂等靠 content_hash 去重（临时库二跑 174 条零新增），relay 同文跳过/变文走 update 不制造同名冲突；trust 口径知识层 trusted / LESSON reported；统一 tag `kom-import` 作回滚锚点。
- **接力棒收尾约定**：`DEFAULT_RULES` 增收尾段（memory_list 找 kind=relay 条目→memory_update 正文“焦点+下一步”，没有就 save 新建并 pin）；zcode 规则块已重应用（备份落 `~/.lens/backups/editor-configs/`）。
- **落库实况**：P1 全局 27 条 + lens 知识层 130 条（库内 158）；P2 lens 接力棒 id=159（pinned）；gate 三项全过（条数对账 / 抽查 10 条 9 命中+1 条属拍板跳过节 / hook 注入与 relay recall 排名第一实证）。嵌入 pending 由常驻 serve worker 自动补齐。
- **验收**：npm test 410 项全绿（406 + 新增 4）；dry-run 全量 533 解析/527 可写/0 冲突 0 拦截。P3（六项目 + 编辑器接线）、P4（kom 退役）按卡待续。

## 0.1.68 — 2026-11-22

编辑器接入补齐 ZCode 的第三件：会话 Hook。此前注册表只有 Claude Code 带 hook 目标，ZCode 卡片少了“会话 Hook”块；现在六编辑器里两个都有了。

- **注册表**（`src/memory/agents.mjs`）：zcode 增 `hook` 目标，与 MCP 同文件 `.zcode/cli/config.json`，格式 `zcode-hooks`。ZCode 钩子形态与 Claude 不同——事件嵌在 `hooks.events.<Event>` 下，且配置文件钩子默认停用（必须 `hooks.enabled: true` 才会跑）：apply 时显式打开 enabled，remove 不关它（用户可能还有别的配置钩子）；状态判定“lens 命令在且 enabled”才算已应用，用户手动关掉 enabled 后 UI 回落“未应用”，再 apply 自愈。读写仍只动带 `lens memory recall` 标记的组，用户其余 hook 组原样保留。
- **默认命令**：`node "<本机 lens 入口>" memory recall --hook --project "${ZCODE_PROJECT_DIR}" --hook-marker "lens memory recall" "本项目约定与历史决策"`——lens 未必在 PATH 上，serve 装配注入 `cliEntry`（`fileURLToPath(import.meta.url)`）起本机入口；项目目录用 ZCode 模板变量（ZCode 自行展开，不依赖 hook 所经 shell 的 `$PWD`）；标记串经 `--hook-marker` 随命令携带（命令本体以 `node "…"` 开头，不含标记字样）。无 `cliEntry` 时退回 `lens memory recall …` 全局安装形态。
- **CLI**：`lens memory recall --hook` 输出 `{"additionalContext": "…"}`——ZCode 钩子 stdout 按严格 JSON 校验，纯文本会被判失败丢弃，此形态才能注入对话；帮助文本同步。
- **页面**：hook 命令输入框默认值改取 `target.defaultCommand`（listEditors 按编辑器透出各自默认），`defaults.hookCommand` 保留兜底。
- **验收**：npm test 406 项全绿（新增 zcode hook 用例：默认命令形态/apply 写 enabled+events 嵌套/幂等 no-op/enabled 被关后回落未应用且再 apply 自愈/remove 保留用户组与 enabled/同文件 mcp 注册不受扰）；真机只读验证 listEditors 的 zcode hook 状态与默认命令、`recall --hook` 输出形态。

## 0.1.67 — 2026-11-22

记忆中心新增第七个导航项“智能体”：编辑器接入页，把三件套（mcpServers 注册、项目规则片段、SessionStart hook）从手工贴配置变成页面内一键写入/移除，并给出每个编辑器的接入健康度。

- **编辑器注册表**（`src/memory/agents.mjs`）：ZCode / Claude Code / Codex CLI / Qoder / CodeBuddy / DSH 六行清单，路径全部主目录相对且强制解析进主目录（注册表外路径不可写，无目录穿越面）。DSH 只保留规则目标（MCP 配置形态未实证，不猜路径）。
- **三件套读写原语**：MCP 注册按编辑器形态分路——zcode 嵌套 `mcp.servers`、claude 顶层 `mcpServers`（条目带 type:http）、qoder/codebuddy 通用 `{url}` JSON、codex TOML 文本节切片（不引 TOML 解析器，换 URL 是替换不是追加）；规则片段走 marker 块（`<!-- lens-memory:start|end -->`）；hook 按 `lens memory recall` 命令标记只动 lens 自己的 SessionStart 组。同内容重复 apply 是 no-op；remove 不留空壳键。
- **写入安全**：每次实际写盘前自动备份到 `~/.lens/backups/editor-configs/<editor>-<file>.<ts>.bak`；tmp+rename 原子替换；既有配置 JSON 解析失败一律拒绝写入并显式报错（源文件零改动）。
- **健康度三级判定**：配置已写入（applied）/ /mcp 活跃会话（sessionList 按 clientInfo 名对回编辑器）/ `memory_mcp_call` 历史调用（最近调用时间透出）；在线 > 已接入 > 未接入，页面顶部四卡汇总。
- **API 与装配**：`GET /api/memory/agents`（清单 + 默认片段，默认 URL 取请求 Host）与 `POST /api/memory/agents/apply`（apply/remove，参数白名单校验，未知编辑器/目标/动作 400）；cli.mjs serve 装配注入会话与调用历史。
- **页面**：智能体视图——每编辑器一张卡（健康徽标 + 会话信息 + 三个目标块：状态徽标、配置文件路径、可编辑的 URL/规则正文/hook 命令、应用/移除按钮）；移除二次确认；解析失败显式标“写入已拒绝”；刷新清单按钮。CSP 与桥约束不变（零直连）。
- **验收**：npm test 405 项全绿（新增 memory-agents 七项：往返/无关键保全/坏配置防御/白名单/API 路由 + 页面守护七视图）；真机 listEditors 与人工核对一致（zcode applied、其余未接入）。

# Changelog

## 0.1.66 — 2026-11-22

服务状态页新增"已连接编辑器（MCP 会话）"清单：谁连着、何时连的、最近活动、活跃/空闲状态。

- **mcp handler `sessionList()`**：按连接时间排序返回每个会话的 clientInfo 名称、connectedAt / lastSeenAt（ISO）、连接时长与空闲秒数；与 sessionCount 共用 10 分钟空闲惰性剪枝（JSON 响应模式客户端消失不触发通知，best-effort 口径）。
- **/health 接线**：`memory.mcpClients` 随 memoryHealth 块透出（cli.mjs 注入，server.mjs 零改动）。
- **页面**：服务状态视图新增编辑器清单表——状态"活跃"（空闲 <60s，绿色）/ "空闲 ×分"；空态提示历史接入过的编辑器看调用分析页（client × 工具历史计数本就按编辑器分组）。
- **验收**：npm test 398 项全绿（sessionList 名单/回收断言、/health mcpClients 透传、页面容器守护）。

## 0.1.65 — 2026-11-22

现场修复 + 记忆中心"服务状态"菜单：域切换布局修复、记忆页 serve 异常根因排除（旧进程重启）、插件服务状态监控与一键重启。

- **域切换布局修复**（aacc5cf）：dashboard.css 裸 `nav { flex-direction: column; flex: 1 }` 规则压过 M33 的行内样式，把"用量分析"锚点拉成占满侧栏的大块——样式移入 `#domain-switch` id 规则（row + flex:none），行内样式全部移除，页面守护断言禁止回潮。
- **记忆页 serve 异常排除**：根因是常驻 serve 进程停在 M33 之前（无 `/api/memory/*` 路由，落用量分支回 404）；重启即愈。 `/api/memory/search` 空查询安全返回空集（`searchHybrid` 显式 short-circuit），首屏无 500 风险。
- **服务状态视图**（记忆中心第六个导航项）：状态卡 × 4——运行状态（运行中/未响应 + bootId）、已运行时长（PID / 版本）、SSE 客户端 / MCP 会话、待嵌入 / 失败；记忆库健康面板（条目 / 嵌入积压 / 最近写入 / 数据版本 / 事件序列）。
- **/health 扩展**：`service` 块（pid / startedAt / uptimeSeconds / version，CLI 接线注入 `serviceInfo`，server.mjs 不摸 package.json）；`memory` 块增 `mcpSessions`——MCP handler 暴露 `sessionCount()`（JSON 响应模式无持久流，客户端消失不触发 onclose，会话带 lastSeenAt，`sessionCount()` 惰性剪枝 10 分钟空闲项，best-effort 口径）。
- **一键重启**：复用桌面主进程既有 `restart-serve` IPC（serve-control.mjs hardened 流程：端口占用者命令行必须匹配 `cli.mjs serve` 否则拒绝结束 → 停止 → detached 重建 → 健康等待，单飞防连点）；页面 `window.lens.restartServe()` + confirm 二次确认，结果显示新 PID/耗时/端口，**服务未运行时同样可拉起**（不走 HTTP 自杀式重启，零新增可变端点）。
- **验收**：npm test 398 项全绿（新增 4：/health service 块、mcp sessionCount 连接计数与显式 DELETE 回收、页面六导航 + 服务容器与重启守卫）；真机 serve 重启后 `/health` 实测 `service.pid/version/uptime` 与 `memory.mcpSessions` 全部就位。

## 0.1.64 — 2026-11-22

M34 调用分析与反馈闭环（docs/07 记忆中心卡第五批，本卡收尾）：工具面 7→9（memory_context + memory_feedback）、schema v3 调用明细列、完整调用统计、precision@k / MRR 只读评估、`lens memory stats` 与 `lens memory eval`。

- **schema v3**（`memory_mcp_call` 增 `query_id` + `detail` 两列、`memory_feedback` 增 `note` 列 + query_id 索引）：search/context 调用审计行持久化 queryId（回评句柄）与按名次排序的结果条目 id JSON——**只存 id 不存任何文本**，检索词原文依旧零落库；`lens memory stats` 对既有库自动迁移。
- **memory_context 工具**：复用 M31 recall 拼装（混合检索 + token 预算打包），返回 queryId + context 块 + 条目清单 + used/dropped/embedding 降级原因；同样入审计并记 detail，会话开局装上下文一个调用即可。initialize 使用说明新增 feedback 引导句。
- **memory_feedback 工具**：按 queryId 回评，`item_id` 可选（条目级评价）/缺省（整查询判定，落库用 item_id=0 哨兵，真 id 从 1 起）；verdict 封闭枚举 helpful/unhelpful + 可选 note；queryId 必须是本服务发出的（未知 id 直接工具错误，不落行）；写前校验 + 审计照常。
- **完整调用统计**（`src/memory/report.mjs` 新增 callAnalytics / feedbackReport / evalCandidates / percentile，serve `/api/memory/calls` 换新载荷）：近 30 天窗口内总量/成败、客户端 × 工具矩阵（次数/空结果/失败/平均延迟）、按日调用量、空结果率（检索类调用 ok 且 0 结果 / 检索类总数）、延迟 p50/p95（最近名次法，独立可复算）、未命中哈希清单（64-hex，无 query 字段）。页面调用分析从骨架换完整渲染：4 状态卡 + 客户端×工具表 + 按日表 + 未命中清单 + 反馈质量块。
- **只读评估报告**：条目级反馈与 detail 名次对齐 → precision@k（有用条目占返回集比例）与 MRR（首个有用条目倒数名次，均值），同 queryId 重复评价后到者覆盖；整查询判定只进总数不进名次统计；detail 缺失的旧调用跳过名次统计。报告注明 read-only、不改排序不改配置；`evalCandidates` 把当前检索阈值（topK/rrfK/projectBoost/衰减半衰期/近重复 0.97/contextBudget）只报告输出——按卡备注自动调参不做。
- **CLI**：`lens memory stats`（库统计 + 调用分析 + 反馈总数，--json）与 `lens memory eval`（p@k/MRR + 候选阈值），与页面、独立 SQL 三方可对账；help 文本同步。
- **验收**：npm test 396 项全绿（新增 test/memory-report.test.mjs 6 项：分位数学、callAnalytics 聚合/窗口过滤、feedbackReport 名次复算 + 纯读、候选阈值、CLI stats/eval 三方一致 + 评估零写入；MCP 测试更新为九工具 + context/feedback/detail 四项；API calls 测试换成完整统计断言含 SQL 复算；页面守护新增 M34 容器与占位清除；v2 迁移测试改为在 schema 头版本下验证 v2 产物）；`verify:m34` 23/23 三连跑全绿（A 九工具与审计明细、B 页面===report===SQL 三方对账、C 最近名次法复算、D p@k/MRR 名次复算 + 评估零写入、E 检索词标记页面/CLI 全链路零泄漏 + 哈希形态、F 页面容器、G CLI stats/eval 与页面对齐、H 真 serve 启动 + SIGTERM 干净退出）。

## 0.1.63 — 2026-11-22

M33 记忆中心页面（docs/07 记忆中心卡第四批）：`/api/memory/*` 只读为主的路由 + 五视图独立域页面 + 域切换 + 设置持久化 + 备份导出导入；渲染端保持零直连。

- **API 路由**（`src/memory/api.mjs`，serve 挂 `/api/memory/`，先于用量 `/api/` 分支）：GET `search/list/item/:id/overview/maintenance/calls/settings`；POST `item/:id/update|archive|restore|delete`（update 命中注入扫描返 422 blocked）、`conflict/resolve`（keep 双清标记、supersede 归档其余并写 `superseded_by`）、`settings`（embedding provider/model/维度/contextBudget，原子并入 lens.config.json）、`embedding-check`、`export/import`（导入受扫）、`backup`（自有 `VACUUM INTO` + integrity 校验，不混用量库备份）。所有响应 `trimRow` 剥 embedding BLOB，正文与检索词不出库（沿用 M30/M32 边界）。
- **五视图页面**（`desktop/renderer/memory.html|css|js`）：检索首页（hero 输入 + scope/status/kind/trust 过滤，左列结果卡带 score-pill，右列详情含分数分解与审计轨迹）、总览（4 状态卡 + 温度分布条 hot≤7d/warm≤30d/cold + 最近写入）、维护（冲突卡双向展示 + keep/supersede 处置、归档恢复、审计与拒绝记录）、调用分析（M34 补全统计）、设置（embedding 表单 + 备份/导出/导入）。确认弹窗守删除/导入/冲突处置等破坏性操作。
- **域切换**：dashboard 与 memory 页头部互链（用量分析 ⇄ 记忆中心），用量域侧栏保持恰 8 项不回退；memory.css 自持变量、零 @import、零图表依赖。
- **IPC 桥零直连**：`/api/` 前缀规则天然覆盖 `/api/memory/*`，ipc-bridge.mjs 零改动；渲染端只用 `window.lens.api` + `onServerFrame`，无 fetch、无硬编码端点。页面编辑等写操作经 `memory-changed` SSE 帧广播刷新。
- **设置读取口径**：GET settings 读磁盘合并后的配置（`memoryConfig({dataDir:'.', memory: savedBlock})`），保存后重开页面所见即所存。
- **验收**：npm test 387 项全绿（新增 test/memory-api.test.mjs 9 项：路由面、blocked 422、冲突处置双向、settings 落盘回读、备份完整性；test/memory-page.test.mjs 4 项：五视图 + 恰 5 导航项 + CSP、bridge-only + confirm 守卫、css 独立、dashboard 8 项不回退）；`verify:m33` 15/15 三连跑全绿（A 真路由器七端点、B MCP 写入→页面 API→store 三方对账、C 页面编辑触发 SSE、D 渲染端守卫、E 用量域 8 视图回归 + 守护套件、F 真 serve 启动 + SIGTERM 干净退出）。

## 0.1.62 — 2026-11-22

M32 MCP over HTTP 服务（docs/07 记忆中心卡第三批）：官方 SDK Streamable HTTP 挂 `/mcp`、首版七工具、调用审计、Origin/Host 校验、三件套之二三与 README 注册片段。

- **MCP 服务**（`src/memory/mcp.mjs`）：`@modelcontextprotocol/sdk`（新运行时依赖）实现 Streamable HTTP，挂现有 serve 的 `/mcp`（仅绑 127.0.0.1，JSON 响应模式不开独立 SSE 流）；每会话独立 transport，DELETE 终止会话；initialize 下发常驻使用说明（何时检索/写入字段要求/不存密钥）。
- **首版七工具**：`memory_save / memory_search / memory_get / memory_update / memory_delete / memory_list / memory_stats`——zod schema 带 MCP 触发式描述；save 走注入扫描（MCP 写入默认 trust=reported），无 `--force` 通道（被拒内容模型只能回报用户走 CLI）；search 返回 `queryId`（M34 feedback 挂钩）+ 可解释分数。
- **Origin/Host 校验**（MCP 规范建议项）：Origin 非本机来源拒 403；Host 非 127.0.0.1/localhost（DNS rebinding）拒 403——伪造来源零写入实证。
- **调用审计**：每次调用落 `memory_mcp_call`（client 来自 initialize clientInfo、tool、args SHA-256 哈希、result_count、latency_ms、ok），不记检索词原文（测试断言固化）；审计失败不影响工具调用。
- **serve 接线**：commandServe 开独立记忆库连接 + embedding worker（启动即扫 `pending` 补向量，interval 5s）；`/health` 增 `memory` 块（items/pending/failed/lastWrite）；写入经 `memory-changed` SSE 帧广播；SIGTERM 停 worker + 关库。
- **三件套之二三 + README**：README 新增"记忆中心"章节——通用 mcpServers JSON 片段（URL 固定 `http://127.0.0.1:8787/mcp`）、Claude Code `claude mcp add` 命令、项目规则片段（回答历史/决策前先 memory_search + 保存字段要求）、SessionStart hook 配置（开局调 `lens memory recall` 注入，不依赖模型主动调用）。
- **验收**：npm test 全绿（新增 test/memory-mcp.test.mjs 8 项：七工具清单、save trust 默认/去重/get/list、注入拒无 force、审计覆盖与不留原文、并发同内容单行（顺序无关断言）、伪造 Origin/Host 403 零写入、会话 DELETE 终止 404、onWrite 通知）；`verify:m32` 18/18 三连跑全绿（A SDK 标准客户端七工具逐次、B 绑定与伪造头、C 审计、D 并发、E serve 路由/SSE/health 集成、F 真 serve 进程无网络启动+SIGTERM 干净退出）。
- **踩坑记录**：SDK 客户端并发 connect 存在 sessionId 落位竞态（connect 已 resolve 但后续请求可能丢会话头）——测试客户端 connect 后显式等 sessionId 再发请求；`payload(promise)` 漏 await 的假信号排查耗时最长（服务端与客户端线缆捕获证明两侧都正确后才发现）。

## 0.1.61 — 2026-11-22

M31 向量嵌入与混合检索（docs/07 记忆中心卡第二批）：sqlite-vec 主路径 + 纯 JS 余弦备选、后台补向量 worker、RRF 混检与可解释分数、recall 上下文拼装。

- **首任务定案**：sqlite-vec v0.1.9 在系统 Node 24.21 经 `loadExtension` 加载成功（`allowExtension` 通道实测可用）；BigInt 显式 rowid 与 `memory_item.id` 天然对齐（number/integer-pk 形态在 node:sqlite 绑定下有兼容问题，弃用）；`distance_metric=cosine` 与备选路径同度量。分发路径：依赖入 `dependencies`，electron-builder `asarUnpack` 追加 `node_modules/sqlite-vec*/**`（dll 不能从 asar 加载）；serve 以系统 Node 子进程跑 CLI，require 从包内 node_modules 解析。
- **embedding 客户端与 worker**（`src/memory/embed.mjs`）：OpenAI 兼容 `/embeddings`，本地（默认 Ollama）/远程双 provider；远程密钥只从 `remoteKeyEnv` 环境变量读，不落库不写日志；超时（AbortController）+ 重试退避 + 维度校验，四类错误显式 typed code（unreachable/timeout/http_error/dimension_mismatch，missing_api_key）。写入不等向量：先落库 `pending`，worker 批量补向量；失败累计 `embedding_attempts`（v2 迁移新增列），连续 3 次标 `failed`；维度不符/缺密钥不重试直接 failed；模型或维度变更触发全量重嵌（复用 embedding_model/embedding_dim 做版本判断，`memory_meta` 表 v2 迁移新增）。
- **向量索引双路**（`src/memory/vec.mjs`）：主路 vec0 虚表（懒建 + meta 版本对比重建，含 ready 数漂移自愈）；扩展加载失败自动落纯 JS 余弦扫描（BLOB 零拷贝 Float32Array 视图）。两条路径同度量、同排序语义。KNN 过采样 3×后按状态过滤（避免归档/删除条目挤占名额）。
- **混合检索**（`src/memory/search.mjs`）：向量 Top-K + FTS Top-K → RRF 融合（rrfK=60）→ 可解释重排（项目加成 × 时间衰减 × 访问热度，置顶恒最前）→ 近重复剔除（相似度 ≥0.97）→ 每条结果返回分数分解（vector/fts/project/decay/access/rrf/total）。任何 embedding 故障显式降级 FTS 并带 reason，不静默。**校准实证**：访问热度系数从 0.1 降到 0.005/log——RRF 相邻名次差距仅 1.6%，两次访问曾把热而无关节目顶到第一（verify 基线抓到），现热度需数十次访问才能挪一位。
- **recall 上下文拼装**（`src/memory/recall.mjs`）+ CLI `memory recall <query> [--budget N]`：混检 topK 内按 token 预算（默认 1500，估算 0.6/字符）打包"标题 [标签] + 正文"块，超预算丢弃计数；`--json` 输出含 items/used/dropped/embedding。检索参数 `contextBudget` 入 `memory` 配置块。
- **性能门槛（主备一致，实测）**：万级条目 × 256 维，sqlite-vec 路径 p95 9.5ms、纯 JS 余弦备选 p95 40.8ms（门槛 p95 < 100ms）。
- **验收**：npm test 全绿（新增 test/memory-embed.test.mjs 18 项：客户端四故障 + 远程密钥仅环境变量、worker 生命周期四态、vec 双路一致、混检分数分解/降级/基线对比（30 条含两字词语料 + 6 条改述查询，混检 5/6 vs 纯 FTS 0/6）、recall 预算、CLI 降级）；`verify:m31` 18/18（A 加载复确认、B 本地 provider 闭环、B5 真 Ollama 探测——本机未运行，记录 skip 证据，闭环由同协议 mock 证明、C 远程 provider 闭环含 Bearer 校验与全量重嵌、D 三故障降级、E 基线对比、F 万级双路 p95）。已知环境限制：沙箱拦截跨进程回环，CLI 子进程→测试进程 mock 不可达，故 CLI 面测降级接线、混检闭环由进程内测试覆盖。

## 0.1.60 — 2026-11-21

M30 记忆内核（docs/07 记忆中心卡第一批）：独立记忆库、生命周期 store、FTS5 trigram 中文检索（两字词 LIKE 兜底）、注入扫描与 CLI 全套。

- **独立库**：`~/.lens/memory.db` 与用量库物理分开，schema 版本从 1 起独立迁移（可重入，事务内执行）；`memory_item / memory_tag / memory_audit / memory_mcp_call / memory_feedback` 五表 + `memory_fts`（FTS5 external-content，trigram 分词，触发器同步）。活跃行 `content_hash` 唯一（NFC + LF + trim 后 SHA-256）部分索引守护；`embedding_status/embedding_model/embedding_dim/embedding` 列随 v1 建好，M31 只补 worker 不动 schema。配置经 `src/memory/config.mjs`，并入 `lens.config.json` 的 `memory` 块（embedding 本地/远程、检索参数默认值已定）。
- **store 生命周期**：写入去重（重复内容返回已有 id，`created=false`）；冲突判定（同 scope + project + title 且内容不同 → 双向写 `conflicted_with` 并审计）；更新/软删/归档/恢复/置顶逐项留痕；`memory_audit` 只记动作、来源、哈希与威胁类型，不落正文。信任级默认：CLI 手写 trusted、MCP 写入 reported（M32 起）。
- **中文检索**：≥3 字词走 trigram FTS（词中断、标识符子串、多词 AND 组合全命中）；两字词 trigram 实测 0 命中，自动落 LIKE 兜底（`via='like'`）；FTS 空结果再退 LIKE。结果过滤 scope/project/session/kind/trust/status，归档默认不可见可显式包含；命中即累计 `access_count`（只计检索，get 不计）；置顶恒排最前。
- **注入扫描**：`src/memory/scan.mjs` 三族启发式（指令覆盖 / 角色劫持 / 记忆操纵），命中拒绝并记审计；`--force` 仅显式确认后放行，强制写入与被绕过的威胁类型一并审计；导入同样受扫。
- **CLI**：`lens memory add|search|list|get|update|delete|export|import` 八个子命令（JSON 输出、blocked 退出码 1）；export/import 为 JSON 全量文件，导入复用写入去重。archive/restore 走 store API（M33 页面接口直接调用，CLI 面维持卡列 8 个）。
- **审查修复（独立 review 后一轮）**：save/update/归档/恢复/删除全部包 `BEGIN IMMEDIATE` 事务——标签、冲突回链、审计与行同生共死，并发同内容写入串行化后收敛为去重返回而非唯一约束裸抛；迁移版本复查挪进写锁内（并发首开不再重复建表）；FTS update 触发器加 `AFTER UPDATE OF title, body, tags` + 内容变更 WHEN 守卫，search 的 access 计数与状态翻转不再触发全正文重索引（万级 p95 门槛前置保护）；注入扫描正则收窄——记忆操纵族锚定"记忆/记忆库"名词、去掉"新的指令/system prompt/你现在是"宽模式，六类正常工程笔记（表单忘记内容、清空按钮删条目、提示词模板等）不再误拦，三类攻击样本仍全拒；只读连接补 busy_timeout；并发首开新库的 `journal_mode=WAL` 竞态容忍（兄弟进程已切好即放行）+ 有界重试，四进程并发写入在整套件负载下连跑四轮全绿。
- **验收**：npm test 全绿（新增 test/memory.test.mjs 34 项：schema/去重/冲突/生命周期/审计不留正文/三类注入 + 六类正常笔记误报守卫/LIKE 兜底/CLI 往返/导入强制/四进程并发同内容单行收敛）；`verify:m30` 23/23（A 库与迁移可重入 + 去重 + 冲突、B 四类中文检索全命中、C 审计不留正文、D 三族注入拒绝 + force 审计 + 审计全覆盖、E 导出导入往返 + 敌意条目拒导入）。

## 0.1.59 — 2026-11-21

导航重构：侧栏 18 项压到 8 项，把“同一问题的不同切法”收进页内切换；功能、筛选与下钻路径不变。

- **分布页收 6 个维度**：编辑器 / 模型 / 角色 / 项目 / 会话 / 项目 × 编辑器（原 source、model、agent、project、session、matrix 六个平级入口）合成一个“分布”页，chip 切维度、只拉当前维度的报表；Token 构成（缓存读 / 新鲜输入 / 输出）并进编辑器与模型维度；编辑器页原“时延与质量”小表移除，改由“质量 · 时延”提供（原为同一 API 的子集）。
- **时间页收节奏**：用量趋势（日 / 周 / 月 × 5 指标）与周 × 时热力成为“时间”页两个 tab。
- **质量页收四张排障页**：状态 / 时延 / 告警 / 口径 合成“质量”页四个 tab；告警未读徽标移到质量导航项，有未读时点进去直接落在告警 tab；告警 tab 下隐藏筛选栏（与原 alerts 视图一致）。
- **兼容**：localStorage 旧 view（source / model / … / caliber）、托盘跳转意图都经 VIEW_ALIASES 映射到合并页并对上子 tab；新增的 timeTab / distDim / qualityTab 一并持久化，重启回到原位置。
- **验收**：npm test 314 项全绿（新增 1 条结构守护：侧栏恰 8 项、每个合并面有 chip 与 pane、旧 view 不回侧栏、别名齐全）；verify:m20 的 M20-7 扩展为 8 个侧栏视图 + 9 个页内面共 17 组合真实 Electron 渲染无异常；真机截图逐页核对（总览、时间两 tab、分布三个维度、质量两 tab）。

## 0.1.58 — 2026-11-21

P3 打磨批（docs/06 缺陷卡 D13/D14/D15/D16/D17）：游标性能、会话口径去重、读失败隔离、SSE 断线补发与低危观察项。

- **D13 workbuddy 游标 O(n²) 全量重写**：audit 三 id 列表数组→Set、startInfo 对象→Map（O(1) 查重），auditVersion 1→2，v1 数组游标加载时就地升级不重扫（id 内容一致，不丢覆盖审计）；rotatedMissingIds 同步 Set 化。coverageTotals 热路径直接迭代序列化数组，仅存在 missing-end 时才做按文件 Set/Map 索引（空闲 tick 零额外分配），rotated 归因 includes→Set。性能证据（合成 3 万请求，HEAD vs 本批，同机同 fixture，覆盖三计数与归因逐项一致）：3000 缺失 end 归因重压下空闲 tick ~121–203ms→~21ms（约 6 倍）、追加 tick ~133–142ms→44–83ms、冷扫 9544ms→7036ms；干净 fixture 冷扫 9766ms→7146ms，追加 tick 因 serializeAudit 转换略慢（17–19ms→25–44ms），如实记录。新增 JSON round-trip/v1 升级回归 + 3 万请求规模回归。
- **D14 matrix/project 会话数跨源重复计数**：COUNT(DISTINCT session_id) 按组求和改为 json_group_array(DISTINCT session_id) + JS Set 跨组/跨源/短名合并去重（engine/matrix 两处同源改法），requests/tokens 不受影响。新增跨源同 id、短名合并去重回归；verify:m17 增 M17-10（共享会话只计 1）。
- **D15 qoder 读失败无 per-file 隔离**：照 dsh unreadable 集合模式，增量与 rebuild 两路 readChunk 均 try/catch 隔离——失败文件不进 scannedFiles、不写游标（rebuild 时删除冻结游标条目，下轮 offset 0 整读重试），其余文件正常入库，coverage.unreadableFiles 显式计数。新增故障注入回归（一文件不可读其余照常产出、恢复后下轮补读）。
- **D16 Electron SSE 重连无 Last-Event-ID**：主进程记录最后 usage seq，重连带 Last-Event-ID，serve ring 补发缺口帧恰好一次；ring 容量外缺口仍由 /snapshot 预填兜底，alert 帧缺口由 /api/alerts 拉取兜底，不新增协议。**根因修复在 RingBuffer.since**：serve 重启 seq 归零后，旧 boot 的大 id 会把新 boot 帧全部过滤（重连饿死）；现收到超前于本 boot 计数器的 id 即判定为重启前旧 id，回放 ring 全量（replayLimit 截断兜底），客户端 seq 规则简化为纯 max。新增真实 RingBuffer stub 断线重连/重启复位回归（恰好一次、不重复、重启后新帧可达）。
- **D17 低危观察项**：① zcode 源库身份检测——读 SQLite header change counter（24–27 字节）+ schema cookie（96–99 字节），计数器回退或 schema 变更判定外部重建，水位归零全量重读，scannedFiles=['model_usage'] 限定 purge 到 zcode raw_ref 前缀（新增重建/正常追加/端到端 purge 回归）；② /health 暴露 bootId，dashboard idleSkip tickToken 纳入 bootId——serve 重启 lastSeq 归零再涨回旧值不再误跳过 ~30s（新增静态回归+bootId 变更回归）；④ isTrustedSenderUrl 支持锚定自家 renderer 根目录（main.mjs 两处调用传入），外来页面仅含 /desktop/renderer/ 子串不再被信任（新增正反例回归）；⑤ POST body 上限改为 data 事件流式检查，超 4KB 即回 413 并停止缓冲（先响应后 drain，避免连接重置），新增超限/坏 JSON 回归。③ latency/heatmap/hourly 全量拉行重构按缺陷卡"先压测再动，无实测证据不重构"约定本批缓做。
- **验收**：npm test 313 项全绿（较 P2 的 296 净增 17：D13 规模/升级 2、D14 去重 2、D15 注入 1、D16 重连/重启 2+ring stale-id 1+parse id 1、D17-1 zcode 3、D17-2 bootId/idleSkip 2、D17-4 锚定 1、D17-5 413/坏 JSON 2）；m17 验收脚本内另增 M17-10 跨源会话去重断言；m6/m20/m3/qoder-desktop/m17/m26 验收脚本全绿（m20 静态审计 10/10 不回退）。
- **既有失败（非本批引入，HEAD 基线 worktree 对照确认）**：verify:m15 M15-2/3/5 在本批与 HEAD 基线以相同形态失败（idle CPU ~99–101%、idleTicks=0、RSS 超限；本机环境噪声），M15-7 回落后 CPU 0.78% 达标，空闲承诺未被本批破坏；m8/m12/m18/m19 同前批记录。

## 0.1.57 — 2026-11-21

P2 架构边界批（docs/06 缺陷卡 D08/D09/D10/D11/D12）：并发守门、输入边界、午夜快照、审计表保留与采集编排去重。

- **D11 并发写守门**：openDatabase 写连接加 `PRAGMA busy_timeout=5000`，serve 常驻写与用户手动 CLI（recap/price set/ingest/backup）并发时第二写者等待而非立即抛 SQLITE_BUSY。新增并发回归（子进程持事务 600ms，父连接在超时内成功落库）。
- **D12 recap days 边界**：`assertRecapDays` 单一校验源（正整数 1..3650），CLI / server / queryRecap / recapDayKeys 四处同源；非法值 CLI 退出码 1、API 返 400（不再静默 clamp 或落 all）。新增 0.5/0/-1/40000/非数字边界单测。
- **D08 午夜快照**：createSnapshotState 注入 now 时钟（默认 Date.now，既有调用方不变），snapshot() 每读检查 localDayKey(now)!==day 则 reload——午夜后无新事件时今日读数不再停留昨日。新增注入时钟跨日回归（day/totals 归零重算）。
- **D10 ingest_run 保留**：空转 tick（new/dup/bad/removed 全 0 且无 error）不再记 run（状态已由 source_state.last_ok_at 表达）；pruneIngestRuns 保留每源 newest-200 + 有新增/坏行/错误的全留，只删 ingest_run 自家行。CLI ingest 后清理、collector 每 720 tick（5s 空闲节奏约 1h）慢速清理，不占热路径。真实库首次清理 279589→7714 行（删 271875，863ms），ingest_run+索引 dbstat 34.3MB→1.1MB；清理后 0 新增空转行，recentRuns 展示不回退。
- **D09 采集编排去重**：抽 `src/store/ingest.mjs` 的 ingestSource 共享编排（rebuild 事务/轮转清理/coverage/calibration/游标/run 审计单份），deriveDimensions 入 store 单份；cli/collector 调用，hooks(ring/onCommit/onEvent) 保持 collector 实时行为。新增 CLI vs ingestSource vs 真实 collector 三路逐行一致回归 + hooks 行为回归。recap 骨架不强并（事务/轮转语义不同）。
- **验收**：npm test 296 项全绿（新增 D11 并发 2、D12 边界 3、D08 跨日 1、D10 保留 3、D09 一致性 4 共 13 项）；m0/m1/m2/m3/m5/m7/m9/m10/m11/m13/m26/m14/m16/m17/m27/m28/m20/m6/qoder-desktop 19 个验收脚本全绿。
- **既有失败（非本批引入，HEAD 基线对照确认）**：verify:m15 M15-2/3/5（本机 CPU 抢占致 idle 窗口失真，idleTicks=0；M15-7 回落后 CPU 0.15% 正常，P2 未破坏空闲承诺）；m8/m12/m18/m19 同前批记录。m9 首跑偶发活源竞态假红，复跑绿。
- **现场**：serve 重启新代码（PID 11328）；真实库 ingest_run 已首次清理。

## 0.1.56 — 2026-11-21

修复悬浮框在屏幕外“消失”：副屏上保存的位置在主屏独用时不再把悬浮框带出屏幕。

- **根因**：`floatBounds` 持久化坐标不做屏幕边界校验（如副屏 x=1674，主屏宽 1463），副屏拔掉/独用主屏后悬浮框整体落在屏幕外，表现为“悬浮框不见了”。与 P0/P1 代码无关。
- **修复**：`applyFloatPatch` 增加可选 workArea 参数，合并后的矩形整体 clamp 回屏内；`createWindow`/`leaveDock` 传入主屏 workArea；启动时若 clamp 改变了保存坐标则回写 settings，下次启动直接可见。不传 screen 时旧行为不变（拖拽自由定位不受影响，仅越界时收回）。
- **测试**：新增 3 项（屏外保存坐标 clamp 回屏、无 screen 旧行为不变、拖拽越界收回）；全量 283 项全绿；verify:m6 / m20 全绿。
- **现场**：桌面端已重启（悬浮框可见，rect 1089,0 起，屏内），settings 回写 x=1089；dev 关于页身份经 build:info 刷新为 0.1.55。

## 0.1.55 — 2026-11-21

P1 口径批（docs/06 缺陷卡 D03/D05/D06/D07）：修复下钻漏行、入库口径守门、cacheWrite 双计潜伏与 recap 窗口错位。

- **D03 项目短名合并后下钻漏行**：短名合并规则下沉为 `project-key.mjs` 的 `shortNameMerges`/`canonicalProjectKey` 单一来源，project 视图、matrix、下钻反查（rawProjectKeysFor）三处同源；合并显示键下钻必达全部原始键（含短名源行）。真实库三对键下钻差额归零（keep-one-memory 5767 / lens 5512 / novel-selector 32908，此前合计漏 3004 条）。verify:m17 增 M17-9（逐项目含 matrix 单元格"合并行==下钻"断言）。
- **D05 total_tokens 透传 / 负数不拦截**：normalizeEvent 在 input/output 均非 null 时强制 total=input+output（源 total 仅审计对照，不再透传）；任一为 null 保留现行为。负数 token/时长/积分/速率计坏行拒收并显式报告原因。真实库断言全库 total=input+output（0 行不一致）、0 负数。
- **D06 cacheWrite 计价双计潜伏**：bucketCost 的 freshInput=input−cacheRead−cacheWrite（与入库 cacheWrite⊂input 口径对齐）；cacheWrite 有独立价按独立价、无独立价回落 input 价（属"未差异定价"非"未定价"，不报缺价、不双计）。真实库 cost 合计 37617.3666 修复前后逐分守恒（HEAD 基线对照），missingPriceFields 不再误报 cacheWrite。verify:m16 增 M16-9（设价前后独立复算不双计）、m16/m17 复算公式同步；conventions 补记 cacheWrite⊂input 计价规则，docs/04"缓存写受阻"条目解除（M28 后 minimax 有真实 cacheWrite）。
- **D07 recap --days N 成本窗口错位**：parseRange 支持任意正整数 Nd（本地日起点，与 7d/30d 同语义），非法 range 抛错不再静默落 all（API 返 400）；recap --days 14 成本窗口正确（40 天前事件不计入），CLI 帮助更新 Nd、recap --days 限正整数。
- **验收**：npm test 280 项全绿（新增 D03 合并键下钻、D05 透传纠正/负数拒收/单侧 null、D06 子集不双计、D07 Nd/非法 range 共 7 项）；verify:m16 增 M16-9、m17 增 M17-9；m0/m1/m2/m3/m5/m7/m9/m11/m13/m26/m14/m16/m17/m27/m28/m20/m6/m10/qoder-desktop 共 19 个验收脚本全绿。
- **既有失败（非本批引入）**：verify:m19 M19-3（minimax aborted 不在写死词表，M28 引入）、m8/m12/m18/m15 同 0.1.54 记录。留待后续批次。
- **现场**：serve 已重启为新代码（PID 41344，端口 8787）；非法 range API 返 400、range=14d 正常。

## 0.1.54 — 2026-11-21

P0 止血批（docs/06 缺陷卡 D01/D02/D04）：修复两处增量采集静默丢数据与 torn 帧计数失效，升 parserVersion 全量重建回填。

- **D01 raccoon 跨 chunk 请求丢失**：增量读取的切割点落在 step/start 与 usage 之间时，旧代码因本块内 startedAt=null 直接跳过请求且不进缺漏审计，游标照常推进导致永久丢失。v3 游标新增 per-file parseState（未闭合 step 的 startedAt/firstChunkAt/model/provider/已发 ordinal/上一消息结束时间），tail 读取从游标恢复，跨块请求的模型与时长完整；消息序号跨块续增不重铸。续轮（modelRound>1）时长从上一消息结束计（修复旧增量口径从 step 起点计的偏大）。parserVersion 2→3 触发全量重建：真实库回填找回 401 条此前丢失的请求（1816→2217，独立扫源逐字段复算 2268 行 0 差异）。
- **D02 dsh torn 帧补全后永久跳过**：旧游标把 torn 帧计入 frames 续读索引，帧补全后索引不变导致内容永不解码。v5 游标改记“最后成功解码帧的 offsets 索引”（decodeFrames 返回 nextIndex），torn 帧留在续读窗口、补全后下轮采到；中段坏帧不再使下轮重解码已消费的好帧。parserVersion 4→5 触发全量重建：9768 行与 token 总量逐值守恒。
- **D04 torn 帧计数失效（npm test 红灯根因）**：Node ≥24.15 对 torn 帧解压返回空串/静默前缀而不抛错，旧 catch 计数失效。新增 frameLength 按 zstd 帧结构（FHD/window/dictId/FCS/block 链/checksum）判断完整性，结构不完整的帧一律计 badFrame 且不解码（杜绝半截内容混入解析）；合法空帧不误计。test/dsh.test.mjs 失败用例转绿。
- **验收**：npm test 273 项全绿（新增 D01 跨块/续轮/整文件对照/勾稽 4 项、D02 torn 补全/中段坏帧 2 项、D04 结构判 torn/截断帧/空帧 1 项）；verify:m9 增 M9-13（跨块请求经 CLI 入库且时长来自前块）、verify:m11 增 M11-13（torn 补全经 CLI 重读）并强化 M11-11（badFrames≥1）；m0/m1/m2/m3/m5/m7/m9/m11/m13/m26/m14/m16/m17/m27/m28/m20/m6/m10/qoder-desktop 共 19 个验收脚本全绿。
- **既有失败（非本批引入，HEAD 基线对照确认）**：verify:m8 M8-5（模型请求数超 MAX_QUERY_ROWS=10000 截断）、verify:m12 M12-2 与 verify:m19 M19-3（minimax aborted 状态/停止原因不在写死词表，M28 引入）、verify:m18 M18-2（告警 SSE 环境问题）、verify:m15 M15-2/3/5（本机 CPU 抢占致 idle 窗口失真，HEAD 同样失败）。留待后续批次处理。
- **现场**：serve 已重启为新代码（PID 38400，端口 8787）；raccoon/dsh 游标分别为 v3/v5，全部文件带 parseState。

## 0.1.53 — 2026-11-21

客户端新增“复盘”视图：把 recap 采集的会话骨架搬进主界面，只读、不含正文。

- **接口**：`GET /api/recap?days=N`（1–3650）返回窗口内 totals / 项目 / 会话 / 待办候选 / 技能计数与采集水位 `dataThrough`；走数据版本缓存，CLI 侧写入由 `PRAGMA data_version` 探测后失效。
- **界面**：左侧“观测”组新增“复盘”——六张统计卡（会话 / 消息 / 工具 / 活跃天 / 项目 / 数据截止）、待办候选、项目表、会话表（含改动文件 Top3）、技能使用表；时间范围跟随顶部筛选，custom 按天数换算。
- **口径**：读库模式会话标题显示“—（库模式不存正文）”；没有数据时提示先运行 `node src/cli.mjs recap`。
- **修正**：`attachUsage` 在库模式下不再重算已有项目键（此前会把没有 usage 行的会话误归“未归属”）。
- **测试**：新增 `test/recap-api.test.mjs`（真实 HTTP 实例 + v8 行），全量 267 项全绿。

## 0.1.52 — 2026-11-20

recap 采集入库：Qoder 会话的会话/日/待办/技能元数据增量落库，`recap` 默认读库，`--rescan` 重建。

- **schema v8**：新增 `recap_session`（项目、模型、子代理、首尾时间）、`recap_day`（会话 × 本地日：消息数、工具调用、工具/文件计数 JSON）、`recap_todo`（规则命中引文 ≤60 字）、`recap_skill`（skill-usage.json 快照）。只存结构化计数与待办引文，不存消息正文与 assistant 文本。
- **增量采集**：游标按文件字节偏移存 `source_state`；只消费完整行，半行下轮重读；文件变短视为重写，清该会话后重建；每个文件一个事务，数据与游标同进退。首次全量 200 文件 / 530 MB 约 2.8 秒，之后增量约 0.2 秒；重复运行零变化。
- **命令**：`lens recap` 默认增量采集后读库渲染；`--rescan` 清空重建；`--no-collect` 只读库；`--llm` 在读库骨架之外现扫正文生成叙述（正文仍不落库）。
- **口径**：窗口按本地日切桶（`--days 7` = 最近 7 个本地日），与 `report` 的 range 对齐；tokens/积分从 `usage_event` join；成本复用 `report cost`；标题列在读库模式显示“—（库模式不存正文）”。
- **修正**：采集偏移按字节推进（此前按字符会在中文文件上错位并重复计数）；`other` 行没有时间戳时不再触发 Invalid time value。
- **测试**：新增 `test/recap-store.test.mjs` 5 项（入库、增量幂等、半行、轮转重建、窗口），全量 266 项全绿。

## 0.1.51 — 2026-11-20

新增 `recap` 命令：从 Qoder 会话 transcript 生成一份确定性工作骨架，模型润色必须显式开启、数据只发本机回环。

- **命令**：`lens recap [--days N] [--out path] [--llm] [--model m] [--ollama url] [--json]`；默认 7 天、只输出骨架 Markdown；`--llm` 才调用本机 Ollama，失败自动降级为骨架并在 JSON 输出里标 `llm.ok=false`。
- **骨架内容**：会话/真人消息数、按名统计的工具调用、Edit+Write 改动文件榜、项目聚合、token 与积分（join 库内 qoder 系）、全源成本（复用 `report cost` 口径）、待办候选（规则命中、带原话引文、未确认）。
- **口径**：工具面仅覆盖 Qoder CN transcript；`subagents/` 三层目录的子代理会话与正式适配器同口径递归采集并单列；`system-reminder` 与技能加载头识别为注入块，不进标题与模型输入，但带附件引用或 `[@技能]` 的真人消息仍保留。
- **隐私**：不写源文件、不写数据库；正文只驻内存，产物只落 `--out` 指定路径；模型调用默认关、仅连 127.0.0.1。
- **测试**：新增 `test/recap.test.mjs` 7 项（抽取/聚合/渲染/prompt/降级），全量 261 项全绿；真实数据 7 天：23 会话（含 6 子代理）、157 条真人消息、4,838 次工具调用、10 个项目，与独立复算一致。

## 0.1.50 — 2026-11-20

报表页加采集器区块：轮次、上轮、空闲间隔、实时 CPU 与内存在一屏，调间隔不用回桌面。

- **页面**：`/report` 顶部新增“采集器”区块——轮次、上轮时间、空闲间隔、CPU（最近一个刷新窗口的单核占用，≥2% 标黄、≥10% 标红）与 RSS；下方逐源表格显示状态（正常 / 异常 / 不可用 / 待采集 / 停用）、上一轮新增 / 重复 / 坏行、在库请求与最近事件。
- **直接调档**：区块标题右侧就是“空闲采集”下拉（1 / 2 / 5 / 10 秒），改完立即生效并写入配置；CPU 卡片在一个刷新周期后反映变化，不需要重启采集器，也不用到桌面端。
- **桌面同步**：主界面采集器视图的卡片行也加了“CPU · 单核”卡片（同样用 `/api/perf` 两次采样差值，≥2% 标黄、≥10% 标红），与“空闲采集”下拉并排，调档时可以直接看效果。
- **口径修正**：0.1.49 的对照表把 1 / 2 秒（7 个启用源）与 0.31%（M15 的单源验收）并列；已改为同环境数据——5 秒档 5.6%–7.2%、2 秒档约 6.6%、1 秒档约 12%（单核）。页面脚注与 README 同步。
- **测试**：`test/report-page.test.mjs` 扩展断言（采集器表格、CPU 卡片、`/api/collectors`、`/api/perf`、调档 POST）；真实 serve 结构快照验证页面渲染与实时 CPU 出数。

## 0.1.49 — 2026-11-20

采集器的空闲轮询间隔可以在客户端调整，改完即时生效、不用重启。

- **入口**：采集器视图标题栏新增“空闲采集”下拉（1 秒 / 2 秒 / 5 秒 / 10 秒），改完立即重排下一轮并写入配置文件；采集器标签页与设置页的“重启后台服务”仍保留，但调间隔不再需要重启。
- **服务端**：新增 `POST /api/collectors/interval {idleIntervalMs}`，只接受 1/2/5/10 秒白名单；`collector.setIntervals()` 清掉已排程的下一轮并按新节奏重排；值持久化到 `lens.config.json` 的 `realtime.idleIntervalMs`，`lens serve` 启动时读取（`--idle-interval` 仍可覆盖）。
- **实测代价**（单核口径，7 个启用源、临时库、初始入库完成后，跨多次采样）：

  | 空闲间隔 | CPU | 实际轮询频率 |
  |---|---:|---:|
  | 1 秒 | 约 12% | 0.85 次/秒 |
  | 2 秒 | 约 6.6% | 0.45 次/秒 |
  | 5 秒（默认） | 5.6%–7.2% | 约 0.2 次/秒 |

  空闲采集的主要成本是 7 个源的目录遍历、文件 stat 与 zcode 只读连接；5 秒档本身并不便宜，1 秒档约为其两倍。M15 验收里的 0.31% 是“只启用单个 workbuddy 源 + 临时日志”的口径，不能与全源数据并列。默认仍保持 5 秒，想要更快发现新请求可自行切档。
- **有数据时不变**：只要上一轮采到新数据，仍按 1 秒一轮（activeIntervalMs），这项设置只影响“没数据时的探活节奏”。
- **测试**：新增 `test/collector-interval.test.mjs` 4 组（配置合并、热切换、API 白名单与持久化、界面控件），全量单测通过。

## 0.1.48 — 2026-11-20

serve 自带一个本机报表页；悬浮框的增量徽标与心电图不再跟着刷新频率归零。

- **`/report` 报表页**：`lens serve` 启动后浏览器打开 `http://127.0.0.1:8787/report` 即看，四张表——按来源、按模型、按项目、按成本；支持今日 / 近 7 天 / 近 30 天 / 全部切换，5 秒自动刷新（可关）与手动刷新。页面数据全部来自同源 `/api/report`，与桌面端共享版本化缓存，空闲刷新零 SQL。
- **自包含与只读**：样式与脚本内联，零 CDN / 外链；CSP 为 `default-src 'none'`、仅允许同源 `connect-src`；来源、模型、项目名一律 `esc()` 转义后再渲染；页面不展示消息正文，保持隐私最小化。
- **口径**：来源表与模型表分列展示，跨源 token 不直接加总；成本表给出估算金额与 official / assumed 可信度，未定价模型显式标“未定价”且不参与合计，页脚带价目版本、抓取日、币种与口径说明。
- **悬浮框增量节拍**：增量徽标与心电图改为固定 3 秒采样，与刷新频率解耦——选 1 秒档时数字仍每秒更新，但 `+N` 不再一秒就归零，心电图也不会被拉成每秒一格的平线；徽标 title 与设置页说明同步改为“最近 3 秒的增量”。
- **测试 / 验收**：新增 `test/report-page.test.mjs`（页面 200、CSP、四张表、同源 API、零外链、转义函数）；全量单测与真实浏览器截图验收（临时库种子数据，四张表、金额、溯源均正常）。1 秒档的增量节奏为静态断言覆盖，真机手感待随桌面验收。

## 0.1.47 — 2026-11-20

M29 1 秒实时刷新：刷新频次与查库解耦，1 秒轮询不再重复执行报表查询。

- **数据版本**：新增 `src/realtime/cache.mjs`。serve 内全局 `dataVersion` 由采集器每次提交（插入 / 重建 / 轮转）自增；其他进程的写入（CLI `ingest`、`price set`）经 `PRAGMA data_version` 探测后自增，探测是 O(1)，PRAGMA 语句只 prepare 一次。
- **版本化结果缓存**：`/api/report`、`/api/query`、`/api/dimensions` 按“规范化参数 + 数据版本”缓存，命中直接返回上次结果、零 SQL；`/api/collectors` 的 usage 全表聚合也按版本复用，游标与 ingest_run 仍每次现读。
- **快照内存化**：新增 `src/realtime/snapshot-state.mjs`，维护今日按源合计、5 分钟活跃会话窗口与最近请求指针；采集器提交增量更新，重建 / 轮转 / 外部写入时从 SQLite 重载。`/snapshot` 轮询零查询；`insertEvents` 返回的新行补上 rowid，最近请求与 SQL 同键序（`ts_utc DESC, id DESC`）。
- **共享连接**：`lens serve` 只开一个 SQLite 连接供采集器与 HTTP 层共用，自己的提交不会被误判为外部变更；关闭时先等在途 tick 结束再关库。
- **1 秒可选**：悬浮框刷新新增 1 秒档（原 3/5/10 秒，默认仍 3 秒），主界面自动刷新新增 1 秒档（原 5 秒起，默认仍 5 秒）。
- **测试 / 验收**：249 项单测（新增 `test/live-cache.test.mjs` 6 组：参数键归一、版本缓存淘汰、外部提交探测、快照与 SQL 逐字段一致、重建重载、服务端命中零 SQL 与外部失效）；verify:m5、m8、m15 全绿（空闲 CPU 0.31%）。1 秒档的真机视觉与 CPU 表现与 M6 视觉项同批验收。

## 0.1.46 — 2026-11-20

M28 MiniMax Code（MCode）适配器：把 MCode 的会话 JSONL 纳入账本，token 是服务端真实计数，历史可回溯到 9 月。

- **数据源**：`~/.minimax/v2/sessions/<年>/<月>/<日>/<会话>/messages.jsonl`，一次模型调用一条记录；`message.role=assistant` 的 `usage` 提供 input/output/cacheRead/cacheWrite/totalTokens（`src/adapters/minimax.mjs`，`source=minimax`）。按文件 offset tail，只消费完整行，半行留到下轮；文件缩短按轮转重扫。
- **口径**：`input` **不含缓存**，实测 2,953/2,953 条满足 `totalTokens = input + output + cacheRead + cacheWrite`；入库折算 `input_tokens = input + cacheRead + cacheWrite`，缓存读写各留一列，`total = input + output` 与源 totalTokens 一致（17 条 cacheWrite>0 的记录同样吻合）。`cost` 全为 0 是未计价占位，`credits` 留空，不折成免费或金额。
- **时序**：只有完成时间戳，没有时长与首字，`duration_ms` / `ttft_ms` / `output_tps` 留空、`timing_quality=unknown`，不用相邻记录相减估算。
- **维度**：记录和 `manifest.json` 都没有工作区字段（工作区只出现在提示词正文里），`project_key` 留空归“未归属”；`session_id` 优先从目录名 base64url 解码，失败回退 `manifest.json.sessionId`，避免每 tick 读清单。
- **停止原因**：共享词表新增 `toolUse → tool_use`；`aborted` 记录状态记为 `aborted`，其余 `completed`。
- **隐私**：同一 JSONL 带完整提示词、思考与工具输出，适配器只读 id / 模型 / 用量 / 时间戳，正文不出模块（verify:m28 有泄漏断言）。
- **测试 / 验收**：235 项单测（新增 `test/minimax.test.mjs` 11 组：目录名解码、发现、口径、cacheWrite 折入、跳过非 assistant、增量半行、manifest 回退、轮转、隐私、入库往返与 aborted、注册）；新增 `verify:m28` 十项——真实数据发现与入库、历史 16 天逐日精确对账、抽样 400 条逐字段对账、口径、模型与假项目、只读 mtime、临时增量、半行重试、正文不落库、轮转。
- **真实库**：39 个会话文件、2,953 条请求、17 天；总 token 546,935,794（输入 544,929,849，其中缓存读 535,238,246 / 缓存写 72,404；输出 2,005,945）；当日 88 条 / 2 个会话；模型 MiniMax-M3.1-Flash 2,550 / M3 248 / M3.1-Flash-Preview 100 / M2.7 55。

## 0.1.45 — 2026-11-20

客户端加“重启后台服务”：采集器视图与设置页各一个按钮，一次点击完成旧进程结束 + 新进程拉起，不用再回终端。

- **动作在 main 进程，不在 renderer**：新增 `desktop/serve-control.mjs`，经 `ipcMain.handle('restart-serve')` 暴露（校验 `trustedSender`），renderer 仍然零网络、零子进程权限。
- **杀进程前先验身份**：从 `netstat -ano`（非 Windows 用 `lsof`）找到端口监听者，再读命令行，必须同时含 `cli.mjs` 与 `serve` 才允许结束；端口被别的程序占用时明确拒绝并给出 PID，绝不误杀。
- **拉起方式**：按当前设置端口 `node <cli> serve --port N`，`detached + stdio:ignore`，采集器不随客户端退出；随后轮询 `/health`（20 秒上限）才报成功。采集器没起时按钮等价于“启动”（返回 `started:true`）。
- **失败可见**：`node` 不在 PATH（spawn ENOENT）、旧进程 6 秒内不释放端口、新进程 20 秒未就绪、端口被占、端口非法，都返回中文原因显示在按钮旁，不抛 IPC 异常。
- **并发点击合并**：同一时刻只跑一次重启，避免第二次点击杀掉刚拉起的实例。
- **安装版可跑**：`build.asarUnpack` 增加 `src/**` 与 `pricing/**`，从 `app.asar.unpacked/src/cli.mjs` 启动（asar 内路径系统 node 打不开）；依赖系统 PATH 中的 Node ≥ 22.15，与 `lens serve` 的前置一致。
- **测试 / 验收**：224 项单测（新增 `test/serve-control.test.mjs` 13 组：netstat/lsof 解析、杀进程守卫、dev/安装版入口、正常重启、拒绝误杀、未运行即启动、ENOENT、健康超时、非法端口、并发合并、preload/IPC/UI 接线、asarUnpack）。真实环境实测：PID 1896 → 43240，1.9 秒完成，`/health ok:true`，采集器继续增量。

## 0.1.44 — 2026-11-20

M27 CodeBuddy 适配器：把日常用的 CodeBuddy IDE 纳入账本，token 是服务端真实计数，还带真实积分与 step 时长。

- **数据源**：`%LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE\<YYYY-MM-DD>\<workspace>__<hash>.log`，目录与命名同构于 WorkBuddy 日志，复用同一套 offset tail + 轮转重扫骨架（`src/adapters/codebuddy.mjs`，`source=codebuddy`）。默认 `logsDir` 由 `LOCALAPPDATA` 推导，非 Windows 无该根目录时源显式不可用而不是猜路径。
- **口径**：每次模型调用（step）一行 `notifyStepEnd`，`usage` 里 input/output/cacheWrite/cacheRead/thinking/credit 全是真实值。实测 `cacheTokens + cachedMissTokens == inputTokens`，cache 记输入子集、thinking 记输出子集；`total_tokens` 一律 `input + output` 复算（不信任源 total）；`credit` 单列 `credit_unit=codebuddy-credit`，不折算金额。没有首字标记，`ttft_ms` / `generation_ms` / `output_tps` 留空、`timing_quality=approx`，只报 step 起止差（实测与扩展自报 `duration` 逐毫秒一致）。
- **关联维度**：游标持久化 `requestId→conversationId/agent/mode`（`onAgentStart`）、`conversationId→modelId`（`[ModelSelection]` / `[AcpAgent]`）、`agent→modelId`（`ModelProvider initialized` 兜底）、step 起止（`notifyStepStart`）与 `finishReason`（`onStepFinish`），保证跨 tick 的 step 仍能补全模型与时长。子代理（`code-explorer` / `summary`）没有 conversationId，按“仍打开的父请求”推断并计入 `coverage.inferredConversation`；实在无归属时只留 `session_id=NULL`，模型仍由 provider 行兜底。
- **项目维度**：`unknown-workspace` 与纯时间戳 playground 目录（`C:\Users\<user>\CodeBuddy\<timestamp>`）不是项目，一并归“未归属”，不造假行。
- **隐私**：同一行带 `userInput=` 提示词片段，适配器只取 id / 模型 / 用量 / 时序；verify:m27 有泄漏断言。
- **保留期风险**：`Logs/CodeBuddyIDE` 只保留 2-3 天（更早的日期目录为空），必须常驻采集，否则历史永久丢失。
- **测试 / 验收**：211 项单测（新增 codebuddy 十二组：解析、增量、半行、轮转、子代理推断、模型兜底、假项目、隐私、缺用量、入库往返、注册）；新增 verify:m27 十一项——真实日志发现与入库、抽样 400 条逐条对账、`total=input+output` 与 cache 子集、模型全覆盖、假项目过滤、源 mtime 不变、临时副本增量/半行/隐私/轮转。22 个 verify 全绿。
- **真实库**：9 个日志文件、1,346 条 step、206,448,045 总 token（输入 205,566,019 / 输出 882,026 / 缓存读 203,132,160 / 推理 434,080）、积分 430.15；模型全 `deepseek-v4.1-flash`；项目 novel-selector 856 / lens 466 / 未归属 24；1,346 行全部有模型。

## 0.1.43 — 2026-11-20

M21 打包分发与更新通道：从“npm run desktop 开发态”到可安装的 Windows 应用，版本/提交/快照可追溯，更新检查默认关、只手动。

- **安装包**：引入 electron-builder 26（NSIS x64），`npm run dist` 产出 `Lens Setup 0.1.43.exe`（约 122 MB）+ blockmap；`npm run dist:dir` 产出免安装目录 `dist/win-unpacked/Lens.exe`。NSIS 非 oneClick、允许改安装目录、建桌面快捷方式；图标沿用 256px 的 `desktop/assets/icon.ico`。NSIS 二进制经 npmmirror 镜像获取（本机 github releases 不可达，已在脚本/文档中说明）。
- **版本可追溯**：新增 `scripts/build-info.mjs`，打包前把 version / 真实短提交 / builtAt 写入 `desktop/build-info.json`（`--out` 供测试写临时路径，不污染构件）。关于页显示版本、提交、构建时间、运行环境（安装版/开发态 + Electron/Node），并经 loopback 桥读 `/snapshot` 展示“数据截至 … UTC · schema v7”。
- **更新检查（默认关）**：设置项新增 `updateCheck: false`、`updateCheckUrl: ''`；关于页提供开关 + 清单地址 + “立即检查”。仅在开关开启且点击按钮时，由主进程对 http/https 清单发一次 GET（8 秒超时），只读 `version` 做数字比较，不自动下载、不打开外链；关闭时 IPC 直接返回 `disabled`，启动与定时器均不检查。`file://`/`ftp://`/`javascript:` 一律拒收。
- **边界**：安装包只含桌面壳与 CLI 代码，采集器仍以 `lens serve` 独立运行（不内置守护进程）；未连接时悬浮框/关于页明确显示未连接。这是 M21 的有意边界，避免把采集生命周期塞进 Electron 主进程。
- **测试 / 验收**：199 项单测（新增 M21 八组：URL 白名单、版本比较、清单解析、单次 GET、构建身份、打包配置与 256px 图标、默认关与静态策略）；新增 verify:m21 八项——真实 NSIS 安装包与 blockmap、打包 exe 启动、关于页版本/提交/快照、默认关零请求、显式开启后点按钮恰好一次 GET、再次手动再一次、关回后 disabled、渲染端零网络。23 个 verify 全绿（M21 会自建临时输出版本，不依赖旧构件）。

## 0.1.42 — 2026-11-20

M17 项目 × 来源矩阵与成本归属：回答“哪个仓库烧钱最多”，交叉热力表 + 项目成本列 + 行/单元格双向下钻。

- **矩阵报表**：`lens report matrix` 与 `/api/report?kind=matrix`（共用引擎）按项目 × 编辑器输出 requests / input / cache_read / output / total / credits / estimated_amount / priced_tokens / unpriced_tokens，行内含 `by_source` 单元格明细；项目键沿用现有归一化（proj_ 前缀、盘符大小写、分隔符、短名合并）与日期型假项目过滤（并入“未归属”）。
- **成本口径不分叉**：抽出 `src/pricing/cost.mjs` 的 `costForBucket` / `priceDisplay`，成本报表与矩阵调用同一函数（价目精确别名 + 峰谷逐小时 + cache/reasoning 子集不重复计费）；矩阵金额合计与 `report cost` 在同一快照上逐分一致（verify:m17 独立复算）。真实积分单列不折金额；无价目模型只贡献 token 与“未定价”列，不参与金额合计。
- **下钻修复**：`buildFilters` 的 project 过滤现在把展示用的归一化键解析回原始 adapter 键（多原始键 IN + NULL→IS NULL，找不到则回退精确匹配）。此前项目视图对 zcode `proj_` 键、盘符大小写变体与“未归属”下钻会落空；M7-7 的原始键下钻行为保持不变。
- **界面**：新增“矩阵”视图（第 17 视图）——项目 × 编辑器热力表（按列最大值着色），指标切换（总 token / 请求数 / 估算金额）只重绘不重取数，行点击下钻整个项目、单元格点击叠加编辑器过滤；顶部四张卡（项目数 / 估算金额 / 真实积分 / 已定价 token）与价格溯源行。
- **导出**：md 按编辑器展开 token 列（括号内为请求数）+ 成本/积分/未定价 token 列与价格水印；csv 展开为 `<source>_requests / _tokens / _amount` 平铺列，保留导出水印。
- **测试 / 验收**：191 项单测（新增 matrix 三组：键合并与单元格可加性、归一化下钻、limit 与确定性）；新增 verify:m17 八项——结构归一化、单元格独立复算、项目成本与 `report cost` 一致、积分与未定价分离、下钻计数、md/csv 展平、只读与确定性。22 个 verify 全绿；真窗 CDP 冒烟：近 7 天 16 个项目 × 7 编辑器、估算 ¥2,039、指标切换与单元格下钻（953 次请求）零异常。
- **真实库**：全区间 27 行（26 项目 + 未归属）× 7 编辑器，估算 ¥36,881 与成本视图同快照一致；Top 为 novel-selector（3.05 亿请求 token 级），keep-one-memory 因未定价模型标注“含未定价”。

## 0.1.41 — 2026-11-20

M16 定价与成本视图：价目表落库 + 逐请求成本估算 + 真实积分分列，币种 / 价格版本 / 抓取日期 / 来源 URL 随每个金额可追溯。

- **价目数据**（`pricing/catalog.json` + `src/pricing/`）：内置 11 个模型价目（CNY，元/百万 token），每条带 `version` 2026.09.24、`fetched_at` 2026-09-23、官网 source URL、`confidence`（official / assumed）与别名清单。assumed 仅两处并在 note 写明：DeepSeek-V4-Flash 借 DeepSeek-Flash 峰谷价、MiniMax-M3.1-Flash 借 M3 价；未定价模型不猜。
- **落库与生效**：迁移 v7 给 `model_price` 加 `reasoning_price` / `confidence` / `note` / `aliases_json`。`lens init` 空表时自动播种一次（`--no-price-seed` 跳过）；`lens price list|seed|set` 管理；`(model_key, version)` 幂等 upsert，新抓取按 `fetched_at` 覆盖生效、旧版本行保留。
- **成本报表**：`lens report cost` 与 `/api/report?kind=cost` 共用引擎——按模型给 requests / input / cache_read / output / reasoning / credits / estimated_amount 与单价、价格溯源字段；峰谷价按本地时区**逐小时**判定（DeepSeek 工作日 9:00-12:00 / 14:00-18:00 为峰），跨峰谷区间不粗算；cache_read 是输入子集、reasoning 是输出子集，按各自单价拆分不重复计费（reasoning 无独立价时按 output 价）；无价目模型进 unpriced 清单且不参与金额合计；真实积分单列、不折算金额。
- **界面**：主界面新增“成本”视图——估算金额 / 真实积分 / 已定价 token 覆盖 / 未定价模型四张卡，价格版本 + 抓取日期 + 来源 URL 溯源行，模型成本表（峰谷单价、可信度徽标、行下钻），未定价模型清单。
- **测试 / 验收**：188 项单测全绿（新增 pricing 七组 + model_price 列断言）；新增 verify:m16 八项——独立重算逐模型金额、积分与金额分离、未定价显式排除、溯源字段、峰谷逐小时拆分、seed 幂等与 `price set` 版本生效、缺 `--version` 拒收 + md/csv 水印、读报表不写库。21 个 verify 全绿；真窗 CDP 冒烟成本视图（近 7 天 ¥2,039 估 / 48 积分 / 78.3% 已定价，零异常）。
- **真实库**：播种 11 条价目；全区间估算 ¥36,868（official ¥14,839 / assumed ¥22,029）、真实积分 28,015、已定价 token 覆盖 96.2%、未定价 20 个模型（Top：sn-qwen4-max-p / Qwen3.7-Max / 未记录模型名）。

## 0.1.40 — 2026-11-20

M20 webSecurity → IPC 桥接硬化：渲染端零网络权限，全部数据经主进程桥。

- **桥策略（desktop/ipc-bridge.mjs）**：白名单（`/snapshot`、`/health`、`/api/*`；仅 GET/POST，POST 限 `/api/*`）+ 拒绝 scheme、`//`、`..`、空白/控制字符、`#`、超长路径；请求体上限 64KB、超时 10s；传输失败归一为 `{ok:false,status:0,error}`，serve 掉线退化为“重连中”而非 IPC 抛错；另校验可信发送者只允许自家 `file://…/desktop/renderer/` 页面。
- **主进程（desktop/main.mjs）**：两处 `webSecurity:false` 删除（显式 `true`）；`ipcMain.handle('api-request')` 走白名单桥；托盘原有的 SSE 单连接升级为唯一数据通道——逐帧解析后 `server-frame` 广播到所有窗口、`stream-state` 维护连接状态（新窗口 invoke 补发），托盘 alert/mute 处理与 `alertApi` 复用同一桥。
- **preload**：新增 `api(path,{method,body})`、`getStreamState()`、`onServerFrame()`、`onStreamState()`。
- **渲染端**：悬浮框与主界面删除全部 `fetch`/`EventSource`/硬编码 loopback URL 与 `resolveBase` 直连分支；读走 `window.lens.api`，实时走帧订阅。CSP `connect-src http://127.0.0.1:*` → `'none'`，渲染端“零连接”可被静态审计。
- **测试**：180 项单测全绿（桥白名单/拒绝面/传输错误归一/SSE 帧解析/可信发送者五组 + 渲染端零直连静态审计一组）。
- **验收**：新增 verify:m20 十项证据——静态零直连（含 CSP none）、webSecurity 双窗、白名单拦截、真窗桥读与独立 HTTP snapshot 逐值一致、桥 POST 静音往返持久化、SSE 帧经 IPC 到达且 stream connected、15 个视图全部渲染无异常、悬浮框读数且零安全警告、serve 仅 1 个 SSE 客户端（主进程）。verify:m6/m8 的 clients 断言随架构改为 `===1`（语义：主进程单流），全量 gate 20 个 verify 全绿。

## 0.1.39 — 2026-11-20

raccoon 数据完整性修复（推送前全量 gate 暴露的真实 bug）+ gate 脚本过期断言修复。

- **event_id 碰撞修复**（src/adapters/raccoon.mjs）：同一 turn:step 可携带多条带 usage 的 assistant/message 且无显式 modelRound（真实独立调用，非重试——第二条 prompt 递增并带 contextUsage），旧 `session:turn:step:round` 键碰撞被 INSERT OR IGNORE 静默吞掉第二条。event_id 追加 per-step 消息序号（`…:round:messageIndex`），PARSER_VERSION 升 2：旧游标触发全量重建（rebuild + scannedFiles → 按 raw_ref 前缀清旧事件），历史在新键下重发。
- **coverage 语义修正**：stepsWithUsage 原误数消息条数，改为数“含 usage 的不同 step 数”；新增 requests 字段数真实调用条数；skippedNoUsage 是 missingUsage 的子集（中断 step vs 从未发请求的空 step），verify:m9 独立扫描与断言同步。
- **真实库验证**：重建后 raccoon 1,753 行与独立复算精确一致（旧库 1,133 → +620，主要来自全量重扫修复历史增量游标丢失，碰撞对两条均在：13,274/606 与 20,032/4,145）；无旧 4 段 id 残留；modelRound 实为会话级全局计数器（最大 870），不可当 step 内轮次解读。
- **gate 脚本修复**：verify:m0 schemaVersion 断言 ===1 → ≥1、verify:m12 ===3 → ≥3（随迁移演进）；verify:m6 focusable 断言改 true（悬浮框可聚焦是前批有意交互修复）；verify:m10 M10-5 同秒双胞胎排序断言重写——原字符串比较踩 '-2.db' < '.db' bytewise 陷阱，改为锚定完整时间戳的 (stamp, seq) 语义比较且兼容跨秒场景；同秒排序陷阱新增确定性单测锁定（构造同时间戳文件，不再依赖运行时碰巧同秒）。
- **测试**：174 项单测全绿（raccoon 新增多 usage 消息 distinct id / parserVersion 重建两组，backup 新增同秒排序一组）；19 个 verify 脚本全绿后推送。

## 0.1.38 — 2026-11-20

M18 预算阈值与异常告警：四类阈值持久化 + 默认建议值，托盘气泡 + 悬浮徽标不弹窗，告警历史可查、一键静音。

- **四类阈值规则**（src/alerts/rules.mjs）：单请求 token 上限（默认 100,000）、首字时延上限（默认 30,000ms，锚定 qoder-desktop 22.5s 均值异常证据）、错误率（默认最近 50 次请求非完成占比 >20%，最小样本 10，复用 M14 状态信号）、日 token 预算（**按源设置、默认关闭**——跨源 token 不加总故无全局预算；每日每源一次）。同类同源 60 分钟冷却防刷屏；采集器仅在有新事件的 tick 评估（空闲零开销，守住 M15 承诺）。
- **持久化**：迁移 v6 新增 alert 表（历史永久留痕）；阈值与静音状态写 lens.config.json（原子 rename，日预算逐源合并不丢他源）；CLI `alerts [list|mute on/off|set <key> <value>]`，未知键 / 超界错误率拒收，cooldownMinutes 允许 0。
- **通知不弹窗**：serve 广播 SSE alert/mute 帧；Electron 主进程独立 SSE 客户端收帧 → 托盘 displayBalloon 气泡（Windows 非打断通道，全主进程无 showMessageBox）；托盘菜单一键静音（POST /api/alerts/mute，持久化 + 广播，所有窗口与托盘即时同步）。**静音只停通知不停记录**——历史照常入库。
- **界面**：悬浮框标题栏告警徽标（SSE 驱动计数，静音即隐，点击开主界面）；主界面新增“告警”视图——历史表（时间/类型/编辑器/数值/阈值/说明）、阈值表（当前值 vs 默认建议 + 中文说明）、静音开关、导航徽标（进入视图即清）。
- **API**：GET /api/alerts（muted/thresholds/defaults/alerts，kind/limit/since 过滤）；POST /api/alerts/mute（boolean 校验，400 拒非布尔）。
- **测试**：171 项单测全绿——新增规则触发/冷却/日预算去重/错误率窗口与最小样本/静音不影响记录、存储、v6 schema、collector 集成、API 契约与持久化、CLI 校验、托盘/徽标/视图静态审计十一组断言。
- **验收**：新增 verify:m18 八项证据（临时环境 spawn 真实 serve + 独立 SSE 帧捕获 + 独立只读 SQL + 第二 Electron CDP 9223 真窗实测）——默认值与持久化、三告警同发、冷却与日去重、错误率触发、静音持久/广播/拒非法/静音下仍记录（含重启续跑）、历史与 SQL 逐条一致、CLI 校验、真窗告警视图 7 行历史 + 静音开关翻转 + 悬浮徽标点亮零异常。verify:m5/m7/m8/m12 回归全绿（m12 版本断言随迁移演进改 ≥3）。重启生产 serve 后真实库即触发 2 条单请求 token 告警（qoder-desktop 302,615 / zcode 211,295 > 100,000），真窗冒烟零报错。

## 0.1.37 — 2026-11-20

M19 导出与周期报告：report --out csv/md 落盘 + 周报 digest + 口径与快照时刻水印，导出离开本机仍自带口径声明。

- **导出落盘**：`report <kind> --out <path>` 按扩展名选 csv/md（--format 可覆盖），自动建父目录，stdout 回 JSON 回执（path/format/rows/watermark）。CSV 统一展平规则：latency 嵌套统计展开为 ttft_avg 等前缀列，status 矩阵 bySource 展平为逐源列（与 md 一致）；RFC4180 转义（逗号/引号/换行），中文与引号逗号值round-trip 验证。
- **水印（口径 + 快照时刻）**：每份导出携带 buildExportMeta——生成时刻 generatedAt、schema 版本、数据窗口（label/since/until）、数据截至 dataThrough（窗口内 MAX(ts_utc)）、口径三计数 recorded/estimated/mixed 与 estimatedRatio、跨源不加总/积分单列注记。CSV 以 `# lens export / # caliber / # note` 注释行承载，md 以引用块承载；stdout 输出契约不变（verify:m7 守住）。
- **周报 digest**：`lens digest [--week YYYY-MM-DD] [--out path] [--json]`——ISO 周（周一首、本地日边界，周日 23:59:59.999 含、下周一 00:00 排除），按编辑器给请求/输入/输出/总 token/积分/估算占比，Top 5 项目复用 project 报表既定口径；summary 给总请求与估算占比，crossSourceTokenSum 与 creditsSum 恒 null（积分跨产品不可加总）。默认当前周；md 渲染含水印与汇总。定时 digest 按排期备注纪律不做（默认无调度，verify 断言配置零副作用）。
- **测试**：158 项单测全绿——新增 csv 水印/值一致、md 水印/展平、转义 round-trip、digest 周窗口/默认周/md 落盘、引擎本地周边界（周一 00:00 本地含/周日 23:59:59 外）与水印事实六组断言。
- **验收**：新增 verify:m19 八项证据（独立只读 SQL + 独立 RFC4180 解析器）——csv 水印与行数、逐源值一致、md 水印与语义列、转义 round-trip、digest 逐源与周窗 SQL 一致、Top 项目与 project 报表同窗一致、水印 dataThrough/schema/生成时刻为真、重跑确定且配置零副作用。verify:m7 回归全绿。
- **修复 verify:m8 竞态**：三方对比期间临时库仍被 serve 采集器持续入库（真实源文件在脚本运行期间增长——用户自己的智能体正在写日志），导致 API/CLI/SQL 快照时刻不同而假红（60772 vs 60774）。修复：初始 ingest 后写临时配置禁用全部源冻结库，对比期间零入库；九项恢复全绿。

## 0.1.36 — 2026-11-20

M14 状态与中断视图：status × source 矩阵 + 中文语义注释 + max_tokens 截断单独标记，单元格下钻到请求。

- **status 报表种类**：引擎新增 kind=status——状态行 × 编辑器列矩阵，非完成状态置顶（失败/中断第一眼可见），completed 垫底；NULL 状态归一为 unknown（源未记录）并诚实计入非完成。每行带中文语义注释（STATUS_SEMANTICS 词表：interrupt＝生成中途被打断、cancelled＝请求被取消含用户主动取消属浪费性消耗、manualStop＝用户手动停止整个任务，语义均锚定适配器实际记录的字段）；summary 给总请求 / 非完成数与占比 / 截断数。
- **max_tokens 截断单独标记**：截断计数随矩阵行展示（截断可能发生在 completed 内，不单独标会淹没在完成请求里），truncatedBySource 单列面板；下钻表新增“停止原因”列，max_tokens 行挂“截断”标记。新增 stop-reason 过滤器（CLI --stop-reason / API ?stop-reason=），截断面板行点击即下钻到该源全部截断请求。
- **界面**：主界面新增“状态”视图——摘要条（请求 / 非完成 / 截断）、可点击矩阵（单元格→status×source 下钻、状态列→整状态下钻）、状态语义表、截断面板；下钻表补停止原因列。全部动态字符串过 esc()，插值审计通过。
- **CLI**：report status --json 直出矩阵；--format md 展平 bySource 为逐源列并保留语义列（不再泄漏 [object Object]）；帮助文本登记新种类。
- **测试**：152 项单测全绿——新增矩阵计数/语义/排序/截断、过滤器与 stop-reason 下钻、CLI json+md、API 契约、视图审计五组断言。
- **验收**：新增 verify:m14 八项证据（独立只读 SQL 复算，不信任引擎输出）——逐单元格一致、语义互异且有据、summary 三计数一致、截断逐源一致、非完成单元格下钻数精确、stop-reason 下钻 id 集精确、md 展平、重跑确定性与 7d 窗口一致。CDP 真窗两轮实测：近 7 天矩阵 5 行 16 可点单元格 + 语义表 + interrupt 下钻 3 条；全量范围 60,050 请求 / 非完成 37 / 截断 1，截断面板下钻“max_tokens截断”标记命中，带源单元格下钻单源精确，两窗零未捕获异常。verify:m7 / m8 回归全绿。

## 0.1.35 — 2026-11-20

M15 空闲 CPU/性能仪器化：serve 新增只读 /api/perf 采样端点，空闲/活跃两态 CPU+RSS 实测入验收，M5“空闲 <1%”承诺首次仪器化证实。

- **/api/perf 端点**：只读暴露 process.cpuUsage（user/system 累计 µs）、memoryUsage（rss/heapUsed）、uptime、墙钟时间戳、可用核数与采集器实时状态（ticks/lastNew/lastTickAt/ticking/stopped）；采样方两次取样算 Δcpu/Δwall 得单核百分比，服务端不算速率不存历史，保持零负担。serve 启动横幅 endpoints 列表同步登记。
- **采样验收脚本 verify:m15**：临时库 + 临时 WorkBuddy 日志根 spawn 真实 serve（其余源全禁、ephemeral 端口），八项证据——端点契约、空闲 CPU <1%（实测 0.32%，窗口内含真实空闲 tick）、空闲 RSS <150MB（实测 55.7MB）、活跃态持续追加 35 条请求三元组全部入库且 CPU <60%（实测 0.53%）、活跃 RSS <200MB 且增量 <100MB（实测 60.1MB / +4.4MB）、时间戳与客户端墙钟漂移 <2.5s（实测 6ms）、停止追加后采集器退避回空闲（lastNew=0，CPU 回落到 0.15%）、独立只读连接 integrity_check ok 且行数一致。
- **悬浮框帧率抽查（CDP rAF 3 秒计数）**：悬浮窗 144.3fps / 主窗 143.9fps（144Hz 显示器满刷新），两窗 visibility=visible、探测期零未捕获异常——悬浮框无持续动画回路，rAF 满帧即渲染余量充足。
- **测试**：147 项单测全绿——新增 /api/perf 字段契约 / 累计量单调 / 无采集器时 collector=null / 带真实采集器时状态透传四组断言。

## 0.1.34 — 2026-11-20

M26 WorkBuddy 覆盖基准限时调研：结论冻结——qua.enqueue 即本地可得最早请求级基准，覆盖审计三计数同报、缺 end 逐条归因。

- **调研结论（独立只读复算，限时内交付）**：SseMonitor 的 qua.enqueue 先于 qua.start，且是唯一更早携带 message_id 的请求级标记（其余 qua 标记无 message_id；request_started 实为云端 HTTP GET 路由日志）。国内版全日志窗 enqueue 1,381 ⊇ start 1,378 ⊇ end 1,361（startNoEnqueue=0）；国际版 10 / 10 / 6。计数基准悬案（2026-11-18 提出）就此关闭。
- **覆盖审计扩展**：workbuddy 适配器按文件持久审计状态（enqueue/start/end 唯一 id、start 的 pid 与序号、pid 变化点），覆盖输出新增 enqueue 计数与全局 totals——三计数按唯一 message_id 全局去重；缺 end 是全局属性（end 可能落别文件），归因用 start 所在文件的证据：后续 pid 变化＝进程重启（国内 20 条全中）、文件末条 qua＝窗口边缘（国际 4 条，次日活动落别文件，逐文件证据不臆断重启）、其余＝noEndSamePid；轮转丢失的开放 start 持久记入 rotated 归因；endNoStart 单列（国内 3 条，均被 enqueue 覆盖）。
- **落库与报表**：迁移 v5 给 source_state 加 coverage_json，CLI 与采集器每轮落最新覆盖快照；reconcile 报表新增 coverage 区，三计数与归因结论同报。旧游标无审计状态时按 auditVersion 触发一次性全量重扫（事件靠唯一键去重），totals 不会冷启动恒 0。
- **测试**：145 项单测全绿——新增 enqueue 分母 / 归因三分类 / 增量累计 / 轮转归因 / 冷启动重扫 / coverage 落库 / reconcile 暴露七组断言。
- **验收**：新增 verify:m26 八项证据（独立重实现标记扫描与归因，不导入适配器）——三计数一致、enqueue 超集分母证明、归因逐 id 一致、reconcile 与落库快照一致、endNoStart 覆盖、源日志 mtime 不变、二次采集幂等且 totals 稳定、无更早标记证据冻结。verify:m1 回归全绿。

## 0.1.33 — 2026-11-20

M13 估算校准与真实口径覆盖：compactUsage 真实样本采集、上下文重置建模、校准偏差全透明。

- **样本天花板实锤与验收改写**：独立只读扫盘证实旧格式 usage token 恒 0、1.1.86 起 usage 断供，本地真实样本上限 69（链条）+ 29（压缩边界）= 98 条，原验收“≥500 覆盖 Top5”物理不可达；偏差复算输出均值 15.8% 触发 05 简报预设的 compactUsage 重启条件。用户拍板：验收改写为不确定性量化 + 采集 compactUsage（搁置解除）。
- **compactUsage 采集**：system/compact_boundary 是真实模型请求，按 recorded 口径入库——input/output/cache_read/credits 取 compactUsage 真实值，duration 取 compactMetadata.durationMs（timing approx），event_id 取 modelRequestIds[0]。29 条压缩请求首次入库（CN 22 / Desktop 7），顺带补上 qoder 系真实缓存读 721 万 + 85 万 token（此前恒 null）。
- **上下文重置建模**：压缩后真实上下文重置为 postTokens，估算器此前持续累加已压缩文本造成后压缩请求系统性虚增。边界处 ctxTokens 重置为 postTokens 并跳过下一条 isCompactSummary 摘要 user 的累加（避免双计）；无 postTokens 时归零让摘要自然累加。2,992 条后压缩事件估算经独立回放复算通过。
- **校准扩样与偏差统计**：校准桶存 (real,est) 样本对，因子之外输出偏差分布（均值 / P50 / P90，nearest-rank；样本 <2 记 null——单样本精确拟合的“偏差 0”是假象）。Top5 中 dfmodel（1.489 / 13 样本）、qmodel_latest（1.504 / 5）、qmodel_latest_preview（1.659 / 7）首次获得因子；qfmodel / gfmodel 仍无样本。迁移 v4 给 calibration 表加 dev_mean/dev_p50/dev_p90；版本串 m3→m13，旧版本行保留可追溯。
- **报表与界面**：reconcile 报表新增 calibration 行与 estimatedModels 列表；口径视图新增“估算校准”面板——因子 / 样本数 / 偏差区间 / 版本一览，无样本模型显式标“1 · 无样本”与偏差“未知”，面板注记样本天花板的源格式成因。
- **测试**：140 项单测全绿——新增 compact 解析 / 重置 / 摘要跳过 / recorded 口径 / 偏差统计 / 落库 / 报表元数据 / 口径面板八组断言；parserVersion 升 3 触发全量重建保证历史口径一致。
- **验收**：新增 verify:m13 八项证据（独立重实现估算 / 链回放 / 校准复算，不导入生产解析器）——29 条 compact 逐事件 token 精确一致、recorded 口径端到端、样本对与独立上下文回放逐模型一致、因子 / 样本 / 偏差独立复算一致、报表元数据一致、样本扩至 98、源文件 mtime 不变、二次采集幂等。verify-m3 / m7 / qoder-desktop 同步升级 m13 口径全绿（M3 与 token-panel 共享模型因子仍精确一致，33,683 条前压缩估算逐条吻合）。CDP 真窗实测口径面板因子表 / 偏差区间 / 无样本标记 / 历史版本、总览回归，两窗控制台零报错。

## 0.1.32 — 2026-11-20

M12 stop_reason 与字段归一化：同义异拼折叠为统一词表，qoder 系假 0 时长改标“未记录”。

- **归一映射表**：新增 src/store/stop-reason.mjs——规范词表取 Anthropic 风格（end_turn / tool_use / stop_sequence / max_tokens，qoder 系为最大源且原生如此）；tool-calls / tool_calls → tool_use，stop → end_turn；未知值原样通过不吞新词表，null 保持 null。normalizeEvent 在入库前统一套用，覆盖全部源。
- **迁移 v3（normalize-stop-reason）**：回填历史异拼（实测 8,739 行：stop 152 / tool-calls 7,265 / tool_calls 1,322），分组不再分裂假类别；qoder / qoder-desktop 的 duration_ms=0 → NULL（实测 40,248 行）——其日志无真实跨度测量，0 是“瞬间完成”假象；其他源的 0 值视为真实测量不动。迁移幂等，真实库快照升级行数零丢失。
- **qoder 适配器**：链首尾时间戳无正跨度（单消息链同戳 / 倒挂）时 duration 记 null 不再造 0；时延统计只平均有测量的样本，qoder 时长均值从被 4 万个假 0 稀释的约 0.03ms 恢复为真实 1ms 级跨度。
- **界面**：主窗口 7 处时长列与悬浮框最近请求改用 fmtDuration，缺失显式渲染“未记录”（不再是 0 或含糊的“—”）。
- **测试**：132 项单测全绿——新增 stop_reason 别名归一 / 迁移 v3 回填与幂等 / qoder 无跨度记 null / 时长“未记录”渲染审计四项，schema 版本断言升 3；schema 测试 close 移入 finally，断言失败不再被 Windows EPERM 清理错误掩盖。
- **验收**：新增 verify:m12 八项证据——真实库 VACUUM INTO 快照升级（行数保持 / 异拼清零 / 分组仅规范词表 / qoder 零值回填且他源不动 / 真实库 mtime 不变 / 重复打开幂等）、v2→v3 合成升级路径、fixture 端到端入库归一、时延报表独立复算一致、双端 UI 源码审计。CDP 真窗实测：总览最近请求与悬浮框显示“时长 未记录”、时延视图 qoder 均值恢复真实跨度、两窗控制台零报错。

## 0.1.31 — 2026-11-20

英雄读数大数字旁新增“每次刷新增量”徽标，一眼可辨。

- **增量徽标**：th-line 将光谱大数字与小字号（11px vs 29px）pill 徽标基线对齐。徽标显示本次刷新相对上一次的今日总量差值（如“+500万”，去掉 .0 尾缀更利落）：正增量绿色微光 + 0.6s 弹跳入场，零增量灰色“+0”，负增量琥珀“−X”（重建purge 等导致今日总量回落时如实呈现）；首读无基线记 +0，跨本地日按从 0 起算。悬停提示“较上次刷新的增量”。随 5s 定时与 SSE 每次刷新实时更新，reduced-motion 下不弹跳。
- **测试**：desktop.test.mjs 英雄读数测试增徽标结构 / 同日比较 / 三态 / 弹跳断言；128 项单测全绿。
- **验证**：CDP 真窗实测首读 +0 灰、模拟 +500万 绿弹跳、零增量灰、−500万 琥珀、真实刷新增量、11px 对 29px 字号对比、260×220 最小宽度无横向溢出、控制台零报错；截图确认绿 / 琥珀 / 灰三态与最小尺寸视觉。

## 0.1.30 — 2026-11-20

悬浮框统计页顶部新增“今日总 token”英雄读数，带光谱动效。

- **英雄读数**：f-body 首位新增 today-hero——“今日总 TOKEN / TODAY TOTAL”标签、光谱流光渐变大数字（首尾同色保证平铺无缝、7s 循环流光）、输入/输出棱镜 gauge（分段宽度过渡 + 常驻扫光）、“入 X / 出 Y · N 次请求”副行。数值变化时 700ms 计数补间 + 辉光脉冲与 gauge 增亮，入场 rise 动画；prefers-reduced-motion 下降级为直给数值与静态渐变；采集器模式随读数区自动隐藏。数据取 /snapshot 的 today.total（SQL 背书，与报表同口径）。
- **修复跨午夜测试炸弹**：aggregate 测试以真实 now 减 1 小时构造“旧”事件，在本地日首小时（如 00:07）old 落入昨天致断言失败；且 closeDatabase 位于 try 内，断言抛出时库未关闭，finally 清理的 EPERM 掩盖了真实断言错误（表现为临时目录删不掉）。改固定正午时刻消除时区/跨日依赖，close 移入 finally 先于清理，失败时暴露真实原因。128 项单测全绿。
- **验证**：CDP 真窗实测真实今日总量与副行 / gauge 比例、补间中途值与 tick 辉光、落定值、SSE 恢复真实数据、采集器模式隐藏与返回、260×220 最小尺寸无横向溢出、460×600 宽屏、尺寸恢复精确、控制台零报错；截图确认默认 / 最小 / 宽屏三档视觉。

## 0.1.29 — 2026-11-19

主窗口新增“采集器”管理页：左下按钮一键开页，可查看每个采集器并选择是否启动。

- **管理页**：侧栏左下（悬浮框 / 设置同排）新增“采集器”按钮，导航同步加入同名视图。六张指标卡（启用 / 正常 / 异常 / 待采集 / 在库请求 / 采集轮次含采集中脉冲）+ 响应式管理卡网格：状态轨与状态点语义色、中文显示名、数据源路径、最近一轮新增 / 重复 / 坏行 / 扫描文件 / 读取字节、在库条数与 token（估算紫标）、末次事件、错误原文；每卡一枚启用开关（role="switch"、键盘可达、切换中禁用防连点），展开可查看该源最近 5 次运行明细表。管理页隐藏筛选栏（端点不受筛选影响），摘要行走 filter-note。
- **开关端点**：POST /api/collectors {source, enabled} 是该回环接口唯一写入口——source 按适配器注册表白名单校验（未知 404）、enabled 严格布尔（否则 400）、body 4KB 上限（413）、其余路径 POST 一律 405。开关立即改写内存 config（下一轮轮询即 obey），并持久化到配置文件：优先已有配置文件，否则 ~/.lens/lens.config.json；最小 override 只写 enabled，不冻结默认路径，合并保留其他 override，临时文件 + rename 原子落盘。停用只停后续轮询，数据与游标保留，重启用从断点继续。
- **配置链路**：loadConfig 新增 data-home 候选（explicit > LENS_CONFIG > 项目 cwd > ~/.lens）；resolveConfigPath 显式路径即使尚不存在也作为写入目标（修复不存在时误落最后候选）；saveSourceEnabled 供端点复用。/api/collectors 每源附 recentRuns(5)。
- **测试**：127 项单测全绿——POST 开关内存生效 / 持久化 / 重启重载 / 最小 override / 404 / 400 / 405、配置 home 候选与合并保留、管理页结构与开关断言、悬浮框与主窗模板插值安全审计。
- **验证**：CDP 真窗实测管理页 8 卡真实状态、fixture 与 zcode 开关往返（停用即离轮、启用即回正常）、运行明细展开 5 行、导航与总览回归、悬浮框面板回归、双页控制台零报错；截图确认开关语义色 / 状态轨 / 响应式双列。验收期间 fixture 短暂启用产生的 10 条合成事件与会话 / 状态 / 运行记录及 QA 配置文件已清理，中心库恢复真实水位。

## 0.1.28 — 2026-11-19

悬浮框新增“采集器”按钮与状态面板：一键查看每个采集器的信息与实时工作状态。

- **悬浮框面板**：标题栏新增数据库图标按钮，点击在读数模式与采集器模式间切换（再点返回）。每源一张状态卡：中文显示名、数据源路径（~ 缩写）、状态标签（正常 / 错误 / 不可用 / 待采集 / 已停用，左边条与状态点同色语义）、最近成功相对时间、最近一轮新增 / 重复 / 坏行（悬停显示扫描文件数）、在库请求数与 token 总量（估算源带“(估)”紫标）；错误源附错误原文。摘要栏显示启用 / 正常 / 错误 / 不可用 / 待采集计数与全局采集脉冲（采集中 / 上轮时间）。面板随 5s 定时与 SSE 事件自动刷新，共用 f-body 自定义滚动条；停用卡精简为两行。
- **serve 端点**：新增 `/api/collectors`，组装适配器注册表元数据、source_state、每源最近一条 ingest_run 与在库统计（请求 / token / 末次事件 / 估算占比）；collector 暴露实时 status（ticking / ticks / lastNew / lastTickAt）供“采集中”脉冲。discover 级源缺失（产品未安装 / 目录不存在）归为“不可用”琥珀态，与运行时错误红态区分。启用源排前、停用源排后。
- **适配器元数据**：各适配器补中文 label（WorkBuddy 国内版 / 国际版、ZCode CLI、Qoder CN、Qoder Desktop、小浣熊、DSH、测试夹具）。
- **测试**：新增 test/collectors.test.mjs（状态五分类、最近 run 选取、每源统计与估算标记、路径 ~ 缩写、汇总计数、启用排序、无 collector 引用降级、HTTP 集成与既有端点回归）；test/desktop.test.mjs 增悬浮框面板结构断言与全文件模板插值安全审计（含 CSP 仅回环断言）。124 项单测全绿。
- **验证**：Electron CDP 真窗实测：8 张卡片真实状态（7 正常 + 1 停用）、滚动到底、返回读数模式数据完好、460×600 缩放与恢复精确稳定、宽屏无横向溢出、控制台零报错；截图确认窄屏换行后数字右对齐与停用卡精简。

## 0.1.27 — 2026-11-19

新增四个分类展示视图：节奏（周 × 时热力）、角色（智能体角色）、构成（token 构成）、口径（口径质量与采集健康）。

- **引擎**：src/report/engine.mjs 新增 heatmap 与 composition 两种报表。heatmap 为 7×24=168 个零填充格子（周一为首、按配置时区聚合），summary 带 activeCells / peak / estimatedRatio；composition 按“缓存读 / 新鲜输入 / 输出”三段拆分（缓存读是输入子集、推理是输出子集，三段相加恰为输入 + 输出，不重复计数），bySource 全量 + byModel Top 12，附 cache_hit_rate 与 reasoning_ratio。Intl 格式化器按时区缓存：近 7 天 heatmap 从 4.5s 降至 0.08s，全量 0.2s。CLI 帮助同步列出新种类。
- **节奏视图**：热力格开平方色深 + 棱镜光谱着色，请求数 / 总 token 指标切换，点击格子出该时段读数（请求 / token / 估算占比），下方按星期与按小时两张光谱聚合图。
- **角色视图**：复用 agent 报表，角色附中文注释与请求占比、首字 / 速率均值，行下钻到请求明细；角色请求分布横条图 + 输入 / 输出堆叠对比。
- **构成视图**：按编辑器三段构成条（悬停显示段值与占比）+ 明细表（缓存命中率 / 推理占输出）+ 模型三段堆叠图。
- **口径视图**：复用 reconcile，五张指标卡（请求 / 真实 / 估算 / 精确时序 / 来源数）、真实 vs 估算覆盖条、口径矩阵（行下钻 source+quality）、最近 5 次采集运行与来源状态表。
- **修复**：refreshView 加视图令牌守卫——切换视图时仍在途的旧视图刷新不再把过期摘要 / 连接态盖到当前视图（此前节奏 / 角色首屏摘要会被总览的在途刷新抹掉）；角色左图面板补 grow（无 grow 时 flex 按内容收缩，ECharts 以约 100px 宽初始化导致标签重叠）；口径矩阵 exact 时序显示“精确”标签而非裸字符串。
- **测试**：新增 test/views.test.mjs 三项（heatmap 时区跨日边界 / 零填充 / 峰值 / 空筛选，composition 比率字面量与三段和恒等，agent 分组与均值）；test/dashboard.test.mjs 增四视图导航 / 容器 / 指标开关 / 下钻断言；120 项单测全绿（含模板插值安全审计）。
- **验证**：Electron CDP 真窗截图四视图与总览回归；指标切换、热力格点选读数、角色 / 口径行下钻与返回、编辑器筛选即时联动全部实测生效；控制台零报错。

## 0.1.26 — 2026-11-19

修复悬浮框“拖动会自动变大”：切断 bounds 反馈环，尺寸逐帧恒定。

- **根因**：Windows 透明无边框窗口每次 setBounds→getBounds 往返会把高度 inflate 1px；旧 float-set-bounds 对渲染端未发送的轴从实时 win.getBounds() 合并，拖动（只发 x/y）与边缩放（只发单轴）因此每帧把 inflate 后的高度喂回 setBounds，逐帧累积变大（实测 8 次部分调用 +8px）。
- **修复**：主进程改持权威 floatRect 缓存——读取（float-get-bounds）、合并（float-set-bounds）、持久化（float-persist）一律用“我们最后设置的矩形”，不再回读实时 OS bounds；合并/圆整/clamp 抽为纯函数 applyFloatPatch（desktop/float-rect.mjs，260×220 ~ 720×680 守卫不变）。
- **回归测试**：新增 test/float-rect.test.mjs 四项（移动型部分补丁 200 轮尺寸不变、边型部分补丁 untouched 轴恒定、min/max clamp、圆整与非有限值忽略），先红后绿。
- **验证**：真光标实测连续 3 次 20 帧拖动各 +60/+40 且尺寸恒定 320×380；角缩放 +80/+64、右边缘 +50/0 精确；修复后往返探针 move/full/edge 三轮 24 次调用尺寸全恒定；控制台零报错；116 项单测全绿。

## 0.1.25 — 2026-11-19

悬浮框升级为“棱镜控制台”随身仪表，并修复无法选中/拖动/缩放的问题。

- **可交互修复**：悬浮框此前默认点击穿透（clickThrough:true）且 focusable:false、resizable:false，导致鼠标完全穿过、无法选中与调整大小。现默认改为可交互（clickThrough:false），窗口 focusable:true、resizable:true，并设最小 260×220 / 最大 720×680 尺寸守卫；穿透保留为可选模式。
- **拖动与缩放**：无边框窗口新增标题栏拖动把手与右下角/右/下边缘缩放手柄，渲染端以屏幕坐标计算绝对 bounds、rAF 节流后 fire-and-forget 发主进程（主进程权威 clamp），结束时持久化窗口位置尺寸（floatBounds），重启后保留。
- **穿透模式可达性**：穿透开启时转发 mousemove，悬停标题栏/手柄临时收回穿透，使按钮与拖动始终可达，避免“开了穿透就再也点不到”的陷阱；托盘/设置/悬浮框按钮三处切换经统一路径广播，徽标实时同步。
- **视觉重设计**：墨蓝玻璃面板 + 光谱发丝线 + HUD 角标 + 电青交互色；旋转虹膜品牌点、状态脉冲 pill、三段仪表读数（最近请求含输入/输出 mini gauge、今日累计按源、活跃会话）、穿透状态徽标、底部操作提示；自定义电青滚动条；遵循 prefers-reduced-motion。
- **可见控制区**：标题栏常驻穿透切换（眼睛/闭眼图标 + aria-pressed）、打开主界面、隐藏悬浮框三个按钮，均 no-drag 可点击并带聚焦环。
- **验证**：112 项单测全绿（desktop 默认穿透断言更新为 false）；真实 Electron 窗口实测选中/聚焦、拖动移动、手柄缩放、穿透切换与徽标、数据渲染与滚动，无控制台报错。

## 0.1.24 — 2026-11-19

重建数据安全与采集加固：历史不再被误删，空目录不再误报。

- **限定范围重建清除**：重建不再清空整源事件，只清除本次扫描到的文件对应的旧事件；已被上游删除的文件，其历史保留——lens 是历史档案，磁盘现状不决定历史存亡。前缀匹配改用代码点安全的 instr（修复非 BMP 路径清除失效），遗留 `#` 分隔符清除带碰撞守卫（不误删名字含 `#` 的其他文件的历史）。未提供 scannedFiles 的适配器保持旧行为。
- **重建原子化**：清除与重插包进同一事务，中途失败整体回滚（ROLLBACK 带 isTransaction 守卫，审计字段在提交成功后才记账），不再出现“已清空未重插”的空窗；CLI 与实时采集器一致。
- **raw_ref 对齐**：qoder 族 raw_ref 由 `file#id` 改为 `file:id`，与清除前缀一致；旧行保留原格式，清除时双前缀兼容。
- **空目录语义**：qoder 族区分“目录不存在/不可读”（跳过并报错，原因细分）与“目录存在但为空”（正常零行采集）；消失文件的游标状态冻结保留，文件回归不会双倍累计校准样本；空扫描不再触发重建清空校准。
- **观测加固**：bytesRead 按实际读取字节计（含重建路径全量重读与增量+重建叠加）；skippedNoEnd 语义注明（增量为差值、重建为累计）。
- **验收加固**：verify 的源文件 mtime 检查容忍只增长追加，且用前缀 sha256 证明增长确为追加（改写+增长仍判失败）；缩小、同尺寸改写、文件消失仍判失败。

## 0.1.23 — 2026-11-19

Qoder 新格式修复与 Desktop 采集源：救活断流的 CN 源，把当前编辑器纳入采集。

- **背景**：Qoder 升级 1.1.86 后会话 JSONL 不再写 `message.usage`，旧解析器把无 usage 的链尾整条丢弃，CN 源自 11-18 15:46（本地时间）起静默断流；当前 Qoder Desktop 编辑器的数据根 `~/.qoder/projects` 也从未被采集。
- **解析器**：链尾无 usage 但有非空 `stop_reason` 时发射纯估算记录（实测 3 个新格式文件 547/547 链尾带 stop_reason）；`message.model="auto"` 时回退 runtime-config 的真实模型键；中断链（无链尾）计入 coverage.skippedNoEnd 报差额。
- **新源 qoder-desktop**：与 qoder 共用解析/估算/校准管线（适配器工厂），独立游标与 `(source,event_id)` 唯一键；默认 enabled，指向 `~/.qoder/projects`。新版落盘无真实 token/积分，新记录只有估算口径（estimated/approx）、无 credits；目录内早期旧格式会话的历史 credits 照常保留。
- **一次性重建**：游标新增 parserVersion=2，旧游标自动触发全量重建，补回断流期间历史；不改 schema。解析偏移改为字节口径（修复中文文件重复解析）；源目录不可用时跳过采集并保留游标，不再误清历史（CLI 与实时采集器同守卫）。
- **模型目录**：models.mjs 合并 CN 与 Desktop 目录（共享键 CN 优先），Desktop 专属模式键（经济/轻量/性能/极致）可解析。
- **UI**：来源标签 Qoder CN / Qoder Desktop，两源都带“估”标记；筛选下拉显示友好标签。
- **验证**：新增 verify:qoder-desktop（真实源独立复算逐条对账 + 幂等 + mtime 不变 + 混合格式/中断/重建/轮转夹具 + 校准成员独立断言）；verify:m3 回归通过。

## 0.1.22 — 2026-11-19

主界面视觉升级为“棱镜控制台 PRISM CONSOLE”：把 lens 的透镜分光母题做成整台仪器的视觉语言，科技感与辨识度显著增强。

- **英雄读数（光谱计）**：总 token 从普通指标卡升级为整宽英雄面板——光谱渐变大数字（Space Grotesk 46px + 辉光）、脉冲 eyebrow、扫描光带、HUD 角标；右侧内置每日总量 sparkline（光谱描边 + 琥珀端点）与输入/输出棱镜 gauge（含缓存命中标记），全部由与图表同源的报表行驱动。
- **配色与背景**：电青成为交互主色（激活导航、指标切换、行 hover、焦点环），琥珀保留为数据高光；墨蓝深空底铺细网格（向边缘淡出）+ 缓漂极光（60s 呼吸），面板加 HUD 角标与光谱刻度。
- **今日分时频谱柱**：24 小时柱按小时走过光谱（紫→青→绿→琥珀），让“今天”读作一道透过透镜的光；其余柱状图改青电渐变 + 辉光。
- **侧栏仪表化**：品牌光圈缓旋、本地时钟（JetBrains Mono + LOCAL 后缀）、连接状态脉冲点；导航激活为发光光谱条。
- **动效编排**：视图入场 stagger 仅在切换时播放（入场类结束后移除，自动刷新重建卡片不重播）；实时流新行青光掠过（仅真正新事件触发）；全部尊重 prefers-reduced-motion。
- **宽屏修复**：指标卡网格最小列宽 150→140px，六张卡在同排不再折成 5+1 留孤卡空白。
- **验证**：81 单测全绿（含插值审计/CSP/控件契约）；真实 Electron 主窗宽屏逐视图截图验收（总览英雄/六卡/token 分解/分时频谱/编辑器分布、项目表、下钻明细、时间趋势、实时流），窄屏响应式经同源代理浏览器截图验收；无控制台错误。主窗 backgroundColor 同步新墨色防闪。

## 0.1.21 — 2026-11-19

WorkBuddy 双版本拆分：国内版与国际版各自独立采集。

- **背景**：本机同时装有两个 WorkBuddy——国内版数据根 `~/.workbuddy/`、国际版 `~/.workbuddy-ai/`（日志 `appName="WorkBuddy AI"`，独立用户 id 与独立数据库）。此前采集只指向国际版目录，国内版上千条请求完全没进库，才出现「WorkBuddy 只有 7 条」。
- **两个采集源**：`workbuddy`（国内，`~/.workbuddy/logs`）与 `workbuddy-intl`（国际，`~/.workbuddy-ai/logs`）；复用同一解析器、各自独立游标，`(source, event_id)` 唯一键保证互不混合。
- **配置**：两源默认 enabled，可分别关闭；`lens.config.json` 可覆盖路径。
- **数据迁移（schema v2 `split-workbuddy-intl`）**：已有 `workbuddy` 行实际来自国际版目录，整体改名到 `workbuddy-intl`（usage_event / session / source_state / ingest_run），国内源从零全量采集。
- **UI**：来源标签映射——`workbuddy` → WorkBuddy，`workbuddy-intl` → WorkBuddy 国际版。
- **实测**：国内 1,350 条（11-17 起，deepseek-v4.1-flash 为主）、国际 7 条，两源零重叠；采集器与 serve 进程需重启才加载新配置（本次已重启验证）。
- `docs/01-token-usage-analysis.md` 与 README 同步订正过期路径与「只有 7 条」结论。

## 0.1.20 — 2026-11-19

品牌图标：光谱光圈落进托盘与窗口。

- **新图标资产（`desktop/assets/`）**，源自用户提供的「光谱光圈」图：
  - `icon.png` 512 master（圆形裁剪、透明角）；`icon.ico` 16–256 七尺寸（PNG 压缩块），主窗与设置窗接线 `icon`；
  - `tray.png` 16px + `tray@2x.png` 32px 托盘图，替换原先 1×1 透明占位图。
- **托盘小尺寸重绘**：16px 忠实缩放会糊，改为程序化重绘——白盘 + 按角度采样源图环色的光谱环 + 内圈灰环 + 琥珀点（0.13 → 0.20 放大保辨识度）。
- **图标管线 `gen_icons.py`**：径向剖面自动识别环/灰环/点的几何（与色相无关），全程预乘 alpha 缩放（LANCZOS 直缩 RGBA 会在圆边留下暗色振铃散斑），ICO 手工组包。
- 主窗 / 设置窗任务栏与标题栏图标随 ICO 生效；悬浮框 skipTaskbar 不需要。

## 0.1.19 — 2026-11-19

视觉再进一步：本地内置可变字体 + 图表辉光 + 观测台点阵肌理。

- **引入两款可变字体（本地内置，与 ECharts 同纪律：无 CDN、无远程加载，OFL 许可证随文件同目录）**：
  - **Space Grotesk**（latin 子集 22KB，wght 300–700）：品牌名「lens」、悬浮框标题、主界面 KPI 大数字——几何感强、数字造型有辨识度，是「不是默认系统字」的关键一步；
  - **JetBrains Mono**（latin 子集 40KB，wght 100–800）：全部表格数字、坐标轴刻度、tooltip 数值、实时条数值——观测台仪表味，tabular 对齐；
  - 中文一律回退微软雅黑（两款字体均无 CJK，混排单元格数字用新字体、中文用雅黑）。
- **图表**：主柱状图（每日/分时）金柱加轻微辉光（shadowBlur 9 + 30% 金色投影）；三处轴标签覆盖处补齐 mono 字体。
- **肌理**：主界面墨底加 26px 点阵网格（1px、5.5% 透明度，负 z-index，只透出在面板间留白处），给「光学观测台」一层仪器台面的物理感。
- **英雄数字**：主 token 卡数值放大到 30px（其余 KPI 25px），配合 Space Grotesk 形成整页视觉锚点。
- 悬浮框标题 14px + Space Grotesk，数值行 11px mono；设置窗标题同字体。
- 全量 **79 项单测**绿；CSP 无需改动（字体命中 default-src 'self'，本地文件加载）。

## 0.1.18 — 2026-11-19

主界面 / 悬浮框 / 设置窗整体 UI 重设计：「光学观测台」主题（更美观、更有科技感与视觉冲击）。

- **设计语言**：lens 是透镜，透镜把白光分成光谱——光谱渐变（紫→青→金）只出现在品牌时刻（品牌光圈标记、激活导航指示条、主 token 卡顶边、面板标题刻度）；工作面是墨蓝黑分层表面 + 发丝线 + 琥珀金仪表 accent（避开 AI 味的蓝紫青+发光组合）。环境光用两束极淡的对角径向渐变落在墨底上。
- **仪表片指标卡**：总览 6 张指标卡与 token 卡重做为微标签（大写字距）+ 大号 tabular-nums 数值 + 副行的三层结构；主 token 卡带光谱顶边与琥珀高亮；卡片 hover 抬升。**数值滚动动画**：自动刷新时只有发生变化的数字做 480ms quart-out 滚动（按卡片键记录上次 raw 值），不整排重播。
- **图表换装**（ECharts 主题集中一处 CHART_THEME）：主柱状图琥珀金渐变、输入=青 / 输出=绿堆叠、横向分布图按光谱色序给各编辑器一色；tooltip 深色玻璃 + 圆角 + 投影，轴 pointer 淡化，quarticOut 缓动。
- **表格与细节**：表头改小型大写字距（数据列 tabular-nums 对齐）；行 hover 左侧琥珀指示条（可点击行）；质量标签（估/真/近似）改描边芯片样式；口径说明改虚线分隔；自定义暗色滚动条与 :focus-visible 焦点环。
- **状态语义**：侧栏「已连接采集器」带绿色脉冲信号点；导航改图标 + 激活光谱条；视图切换有 340ms 入场上移编排（仅切换时触发，不影响 5 秒自动刷新；`prefers-reduced-motion` 全量降级，JS 数值滚动同样尊重）。
- **悬浮框**：墨色玻璃（blur 14px + 内顶光 + 投影）、光谱圆点品牌标记、状态文字带颜色语义点（活跃=绿脉冲 / 重连中=红）；renderer.js 补状态类切换。**设置窗**从浅色统一为墨色卡片风，勾选框琥珀 accent。
- **配套**：主窗口 backgroundColor 同步 `#0a0c12` 防开窗闪旧色；≤900px 侧栏收窄为纯图标模式。
- 全量 **79 项单测**绿（含 dashboard 插值审计、CSP、控件顺序断言）。

## 0.1.17 — 2026-11-19

M11 dsh（deepseek harness）适配器：多帧 zstd 会话解析。

- `src/adapters/dsh.mjs`：只读 `~/.dsh/sessions/--<编码cwd>--/<session-id>/session.v4.jsonl.zstd`。实测 43 个会话、7,120 条请求级记录，独立复算与入库完全一致。
- **多帧解压**是本源的核心难点：dsh 每追加一批数据就写一个独立 zstd 帧（最大会话 6,174 帧），`zstdDecompressSync(整个文件)` 只能拿到第一帧（1 行）。改为按魔数 `28 b5 2f fd` 切帧后逐帧解压，实测 **43/43 文件全部解出、0 坏帧、总耗时 2.35 秒**。
- **口径映射**（关键）：dsh 的 `inputTokens` **不含缓存**，其定义为 `total = uncached + cacheRead + output`（在 1746/1746 条上验证成立）。而 lens 约定 `cache_read` 是 `input` 的子集，因此归一化时 `input_tokens = inputTokens + cacheReadTokens`，`total_tokens` 仍按 input+output 复算。若直接照搬会让缓存命中率算错（实测 4289 条出现 `cacheRead > input`）。
- 增量：按文件 `size + mtime + 已达帧数` 记游标，只解压新增的帧；文件变小或为空触发轮转重扫并删除该文件旧事件。中断步（有 step/start 无 usage）显式进 `coverage.skippedNoUsage`。
- 事件键 `session_id:turn:step:ordinal`（一个 step 可含多条 usage-bearing message，序号保证唯一）；模型取 `model/selection`；项目维度复用 `projectKeyFromPath`。
- 隐私：会话文件含完整消息正文，适配器只取 usage/模型/标识/时序/步边界。
- 实测数据质量优于既有源：唯一同时具备 **cacheRead + cacheWrite** 与成本分桶（`contextActivity.days.cost`）的源；40 个会话可算 ttft。
- 测试 `test/dsh.test.mjs`（7 项）：帧切分、逐帧解压（含"整文件解只得 1 帧"的回归断言）、口径映射、事件归一化、中断步、坏行容错、增量游标。
- 验收 `scripts/verify-m11.mjs`（12 项）：独立重实现帧切分/解码/口径换算（**不导入适配器**），真实源对账（文件数、请求数、input/output/cache 三项求和、口径约束、中断步计数、维度与键唯一）+ 临时副本（首帧无用量、追加帧增量、第三次不解旧帧、幂等、torn 帧、轮转）。

## 0.1.16 — 2026-11-19

总览页改为以 token 为主视角，筛选即时生效。

- 总览新增一行 token 指标卡：**总 token（输入+输出）**、输入（带占比）、输出（带占比）；缓存**按数据是否存在决定显示**——缓存读在有值时出现并带命中率（`cache_read / input`），缓存写仅在大于 0 时出现。实测当前库：总 20.52 亿、输入 99.8%、输出 0.2%、缓存读 13.98 亿（命中率 68.3%，仅 ZCode 提供该字段，其余三源为 null，因此不显示 0 值假象）。
- 总览图表加 **请求数 / 总 token** 切换：切换后「每日」柱状图标题、副标题与「编辑器分布」都跟随所选口径，数值格式与坐标轴同步切换（次 vs 亿/万）。
- **筛选即时生效**：移除「应用」按钮，6 个筛选控件（时间/编辑器/模型/口径/起止日期）任一变化即重新查询；日期输入同时监听 `input`，并用 220ms debounce 合并连续输入，避免日历选择时连发请求。
- 单测：`test/dashboard.test.mjs` 增 2 项（token 卡片与口径切换、筛选自动生效且无应用按钮、debounce 存在）。全量 **71 项**绿；M7 / M8 验收回归绿。

## 0.1.15 — 2026-11-19

新增「项目」与「会话」两个分析视图。

- 引擎补齐两个维度（CLI 与界面共用，`report project` / `report session` 均可直接用）：
  - **session**：在原分组上补可读标签（已存标题 → 归一化项目名 → id 前缀）、活动窗口（`first_ts`/`last_ts`/`duration_ms`）、`estimated_ratio`、`agent_role`；summary 给会话数与估算占比，仍不给跨源 token 总和。
  - **project**：先按 `project_key + project_path` 聚合，再在 JS 里归一化合并，并补 `display_name`（取 `project` 表，回退路径、再回退 key）、`sources`（贡献来源数）、`sessions`、活动窗口、`unassigned`。
- **修复一个真实的口径 bug**：同一仓库此前被拆成多个假项目——qoder 写 `D--workspace-novel-selector`、小浣熊写 `d--workspace-novel-selector`（首字母小写）、zcode 写 `proj_d-workspace-novel-selector`（带 `proj_` 前缀）、WorkBuddy 有些日志目录直接是日期串。新增 `normalizeProjectKey()`：去 `proj_` 前缀、统一分隔符、小写、压掉重复连字符；归一化**之后**再判断日期串（否则 `2026-11-18-21-16-59` 这类日志目录名会漏过）；并对“短名 vs 全路径”（`keep-one-memory` vs `d-workspace-keep-one-memory`）做唯一后缀合并。实测 `novel-selector` 从 4 行合为 1 行（25,827 次 / 3 个来源 / 85 会话），`keep-one-memory` 合为 1 行（166 次 / 3 来源）；WorkBuddy 的日期键归入「未归属」而不是伪装成项目。
- 界面：侧栏新增「项目」「会话」两视图。项目视图 = 表格（项目/请求/来源数/会话数/输入/输出/总量/估算占比/最近活动）+ 输入·输出堆叠图；会话视图 = 表格（标签/编辑器/请求/输入/输出/总量/估算占比/开始时间/跨度）+ 前 12 会话对比图。行点击下钻到请求级明细，**下钻返回时回到打开它的那个视图**（此前固定回 source）。
- 筛选条摘要改为按视图汇总（如「7 个项目 · 未归属 5 次请求」「49 个会话 · 7,454 次请求」），不再被通用筛选文案覆盖。
- 测试：引擎增 session/project 两项口径测试（含跨源键归一化、短名合并、日期键过滤、下钻键可用）；界面增 1 项（两视图存在、复用共用引擎、下钻过滤器与返回来源）。全量 **69 项单测**绿；M7 / M8 验收回归绿。

## 0.1.14 — 2026-11-19

总览页下半部补全：今日分时趋势 + 最近请求。

- `src/report/engine.mjs` 新增 **`hourly`** 维度：单日 24 个桶、**零填充**（空时段也返回，不是省略），按事件的 UTC 小时在 `Intl` 里映射成报告时区本地小时（避免在 SQL 里做时区换算——非整小时偏移与夏令时会算错）；每桶给 requests / input / cache_read / output / reasoning / total / credits / estimated_requests；summary 沿用跨源不加总的纪律（`crossSourceTokenSum=null` + `estimatedRatio`）。CLI 与 Web API 自动可用（共用引擎）。
- 总览页重排：原「今日实时」单行卡改为三块——**今日分时**柱状图（左，含“今日 N 次 · M 个活跃时段 · 峰值 HH 时”）、**今日实时**指标（右，纵向四项）、**最近请求**明细表（下，最近 12 条）。消除页面下半部大片留白。
- 最近请求改为 **SQL 背书**（`/api/query?rows=1&limit=12`），不再只依赖进程内 ring buffer：serve 重启会清空 ring，此前表格会空；现在重启后仍能显示历史。SSE 推送时把新事件并入该列表前部。
- 测试：`test/engine.test.mjs` 增 hourly 桶口径（本地小时映射、零填充 24 桶、与 daily 求和一致、估算请求分桶计数）；`test/dashboard.test.mjs` 增总览三块结构与 SQL 背书断言。全量 65 项单测绿；M7/M8 验收回归绿。

## 0.1.13 — 2026-11-19

主界面图表升级为 ECharts，并加自动刷新。

- `desktop/renderer/vendor/echarts.min.js`：**本地内置** Apache ECharts 6.1.0（1.07 MB，保留许可证头）。不用 CDN——本项目要求无网络请求、界面只连回环。构建内 `fetch`/`XMLHttpRequest` 计数为 0，出现的 http 字符串仅是许可证注释与 SVG/XML 命名空间。
- 图表重写：柱状图（每日/分期请求数与各指标）、堆叠柱（模型输入/输出）、横向条形（编辑器分布）统一走 ECharts canvas 渲染，带渐变、圆角、tooltip、数值格式化与自适应 resize；替换原先手绘 SVG。
- **自动刷新**：筛选条新增“自动刷新”复选框与间隔下拉（5 秒 / 30 秒 / 1 分钟 / 5 分钟），**默认勾选 5 秒**；取消勾选后间隔选择框禁用且停止轮询；切换间隔会先 `clearInterval` 再建新定时器，不会残留旧频率。
- 刷新策略：只重绘当前视图并同步刷新筛选下拉；页面隐藏（`document.hidden`）时跳过；**下钻视图跳过自动刷新**（避免正在看的明细在光标下跳动）。
- 修复（本轮实测发现的两个真问题）：
  - 图表容器只有宽度没有高度，ECharts 初始化时高度为 0 → 只在标题下留白。改为 CSS 固定高度（200px / tall 280px）。
  - `showEmpty()` 用 `innerHTML` 留了个空 `div`，zrender 把它当成“已有渲染层”，于是再也不创建 canvas，图表静默空白。改为：`showEmpty` 时 `dispose()` 实例并清理宿主；`chartOf()` 初始化前始终清空宿主。
- CSP 调整：`style-src` 放宽为 `'self' 'unsafe-inline'`（ECharts 运行时需写内联样式，否则每条样式注入都会报 CSP 违规）；`script-src` 保持 `'self'`（禁止内联脚本），`connect-src` 仍只允许回环。
- 测试：`test/dashboard.test.mjs` 增 2 项（自动刷新默认值与选项顺序、ECharts 本地内置且无 CDN 引用 + CSP 边界），共 5 项；全量 62 项单测绿。

## 0.1.12 — 2026-11-19

M10 数据库备份：一致快照 + 保留策略。

- `src/store/backup.mjs`：`runBackup` 用 SQLite `VACUUM INTO` 生成**事务一致**的单文件快照（WAL 模式下普通 `cp` 可能复制出空库/撕裂库，因为已提交数据仍可能只在 `lens.db-wal` 里）；快照生成后用独立只读连接跑 `PRAGMA integrity_check` 并统计 `usage_event` 行数，校验不过即报错、不静默留坏档；顺带压缩（实测 36MB → 32.8MB）。
- 快照命名 `lens-YYYY-MM-DD-HHmmss.db`；同一秒内的第二次备份追加 `-N` 序号，**绝不覆盖**既有快照。
- `pruneBackups` 只删除匹配该命名的文件，目录里的 `notes.txt`、其他工具的快照一律不碰；`keep=0` 表示清空全部快照（仍不碰外来文件）。
- `listBackups` 按“编码时间戳 → 同秒序号”排序输出最新在前（纯按文件名字典序会把同秒的旧档排成新的）。
- CLI：`lens backup [--keep N|N=7 默认] [--list] [--dir PATH=默认 <dataDir>/backups]`，`--json` 输出 path/bytes/rows/integrity/kept/keptLimit/prunedCount/pruned；库不存在时报错退出（不会产出空备份）。`npm run backup` 快捷入口。
- 测试 `test/backup.test.mjs`（7 项）：保留值解析、快照可独立打开且数值一致、WAL 中已提交行被完整捕获、保留策略不动外来文件、列表排序、同秒双备份不覆盖、缺库报错。
- 验收 `scripts/verify-m10.mjs`（7 项）：独立复算（不导入 backup.mjs）——快照自包含且 integrity ok / 聚合与实时库一致 / 保留策略与外来文件 / 同秒不覆盖 / `--list` 排序 / **WAL 陷阱对照实验**（naive 文件拷贝 vs VACUUM INTO）/ 缺库报错。
- 默认落在 `<dataDir>/backups`（即 `~/.lens/backups`），与库同域；未改动原有数据目录位置。

## 0.1.11 — 2026-11-19

M9 小浣熊（office-raccoon / 商汤小浣熊）会话用量适配器。

- `src/adapters/raccoon.mjs`：只读 `~/.office-raccoon/agent/sessions/<哈希目录>/session.jsonl`。目录名是存储哈希而非会话 id，真实 id 取首行 `session` 记录；每个 `request/header` + `assistant/message` 组合是一条请求。token 取 `assistant/message.message.usage` 的 `prompt_tokens / completion_tokens / total_tokens`（服务端真实计数），标 `token_quality=recorded`；时序由 `step/start` → 首个 `assistant/chunk`（首字）与 → `assistant/message`（时长）推导，标 `timing_quality=approx`。
- 事件键 `session_id:turn:step:modelRound`（实测 923 条零重复）；模型真名取 `request/header.config.model`；项目维度取 `session.cwd` 并按分隔符转 `D--workspace-lens` 与 WorkBuddy/fixture 对齐；子代理 `origin=subagent` 映射 `agent_role=subagent` 并在 `raw_ref` 记 parent。
- 覆盖审计：中断的 step（有 request/header 或流式片段但无 usage）显式记入 `coverage.skippedNoUsage`，`missingUsage` 计差额，不静默丢弃。
- 增量与轮转：文件 offset tail + `size/mtime` 快捷判定；`size === -1` 表示上次停在半行，下轮整文件重读（唯一键去重），避免半行被 size 快捷判定永久跳过；文件变小触发重扫并删除该文件旧事件（CLI 按 `raw_ref` 前缀删除，与 WorkBuddy 同约定）。
- 隐私：session.jsonl 含完整对话正文，适配器只取 usage/模型/标识/时序字段，正文不出模块。
- `test/raccoon.test.mjs`（7 项）：解析用量与首字/时长/生成时长、事件映射与口径、子代理映射、坏行容错、单请求抽取、增量 tail 与幂等、半行重试回归。
- 双轴 code-review 修复：一个 step 可含多条 `assistant/message`（多轮/重试）时此前只留首条会静默丢 token——改为逐条产出请求（真实源重建后从 1036 增至 1085 条，找回 49 条）；`total_tokens` 在 `usageOf` 与 `normalizeRaccoon` 两处强制复算为 input+output，源值只作审计字段；模型真名以 `request/header` 为准、`message.model` 仅兜底；尾读缺会话头时 `event_id` 用 `file:<relPath>` 兜底不再产生 `null:` 前缀；截断为空文件的会话不再被 `walkFiles` 跳过，轮转删除照常触发；清理 `hasToolCalls`/`delegationDepth`/`createdAt` 死字段与未使用的 `timezone` 参数。
- `scripts/verify-m9.mjs`（12 项）：真实源只读对账（无编造 id、全量逐条 input/output 与源一致、total=input+output、recorded/approx 统一、三维度齐备、中断步显式报告）+ 临时副本增量/幂等/坏行/轮转，并补半行重试与 total 复算两条验收（对应 spec 第 8 条）。
- 配置与注册：`config.mjs` 新增 `sources.raccoon.sessionsDir`（默认 `~/.office-raccoon/agent/sessions`，enabled），`adapters/index.mjs` 注册；主界面与 CLI 报表经共用引擎自动获得 `raccoon` 维度，无需改界面代码。
- 实测：真实源入库 957+ 条，`total=input+output` 零误差，3 个项目 / 5 个模型 / 7 个会话；52→53 项单测全绿。

## 0.1.10 — 2026-11-19

M8 完整程序界面：主窗口多维用量分析 + 实时数据（时间 / 编辑器 / 模型三维 + 下钻 + 实时页）。

- `src/report/engine.mjs`：把 CLI 的过滤与十种报表逻辑抽为共用纯函数（`buildFilters` / `buildQuery` / `buildReport` / `listDimensions`），CLI 与 serve 共用同一引擎，界面与 `lens report` 永不漂移；输出 JSON 契约不变（verify:m7 回归全绿）。
- `src/realtime/server.mjs`：新增只读分析 API——`/api/report?kind=…`、`/api/query`（下钻明细）、`/api/dimensions`（筛选下拉的来源/模型清单）；查询参数与 CLI flag 同名（source/model/range/since/until/quality/…）；未知 kind 返回 400；仍只绑 127.0.0.1、无 CORS 头。
- `desktop/renderer/dashboard.{html,css,js}`：零依赖 vanilla JS + 内联 SVG 图表的主界面。六视图：总览（卡片 + 每日请求柱状图 + 编辑器分布 + 今日实时条）、时间（日/周/月粒度 × 请求数/总token/输入/输出/积分指标切换 + 分期明细表）、编辑器（分源表 + 时延质量表，行点击下钻）、模型（分模型表 + 输入/输出堆叠图，行点击下钻）、时延（均值/P50/P90、缓存命中率、错误率）、实时（今日累计 + 活跃会话 + 请求流，SSE 秒级推送，打开即用 snapshot 最近窗口预填）。筛选条：时间（今天/7天/30天/全部/自定义日期）× 编辑器 × 模型 × 口径。下钻视图显示请求级明细（最多 200 条）与聚合摘要。
- 口径纪律沿用：跨源不给单一 token 加总（`crossSourceTokenSum=null`）、Qoder 标“估”、时序近似标“近似”、积分单列不折金额；所有动态字符串经 `esc()`，只显示数字与模型名。
- `desktop/main.mjs`：启动即开主窗口（普通可聚焦窗口，1200×800，最小 860×560），悬浮框保留；托盘加“打开主界面”；`open-dashboard` IPC 支持主窗口/悬浮框互开；`desktop-ready` 诊断加 `mainWindow` 字段。
- `scripts/verify-m8.mjs`：9 项验收——serve API 启动 / source 报表与 CLI 及独立 SQL 三方一致 / 日周月请求求和等于总数 / model 报表匹配独立 SQL / 组合筛选下钻条数一致 / 跨源口径保留 / dimensions 匹配 SQL distinct / 非法 kind 400 / Electron 主窗口 live 连接（clients≥2、无 preload 报错）。真实源全量入库独立复算。
- `scripts/verify-m6.mjs`：补 live 连接断言（M6-6：临时 serve + Electron，clients>0 且无 preload 报错），关闭“verify:m6 漏掉 preload 硬伤”的悬而未决项。
- 测试：`test/engine.test.mjs`（引擎与 CLI 输出一致、已知字面量复算分位数/缓存命中率）、`test/api.test.mjs`（API 分组/过滤/下钻/维度/400 与非法输入语义）、`test/dashboard.test.mjs`（模板插值转义审计、无正文、CSP 仅回环、六视图与三筛选覆盖、主窗口与进程分离）、`test/report.test.mjs` 增自定义日期墙钟边界断言。46 项单测全绿。
- 视觉验收：内置浏览器经同源代理对真实库截图六视图（总览/时间/编辑器/模型/下钻/实时）+ 438px 窄屏堆叠，布局与图表渲染正常。
- 双轴 code-review 修复：自定义区间日期边界改按报告时区墙钟解释（修 `wallTimeToUtc` 毫秒往返误差）；总览平均首字按 ttft 样本数加权（不再按全部请求数高估）；下钻标题改 textContent 绑定去双重转义；模型下钻用 model_raw 精确键；编辑器视图补分布图；实时流去重键改 JSON 数组防分隔符撞键；API 非法输入 400 / 内部错误 500 分流；清理 cli 死导入与 CRLF 噪音。

## 0.1.9 — 2026-11-19

修复 M6 悬浮框无法连接采集器的硬伤（把项目跑起来时暴露）。

- `desktop/preload.mjs` → `desktop/preload.cjs`：preload 改 CommonJS（`require('electron')`）。原 ESM `.mjs` 在 Electron 沙箱渲染端按 CommonJS 加载，`import` 报 SyntaxError，`window.lens` 未暴露，renderer 取 `getPort` 抛 TypeError，SSE 从不连接——悬浮框此前从未真正显示数据。
- `desktop/main.mjs`：两处 preload 路径指向 `.cjs`；主窗口 webPreferences 加 `webSecurity:false`，让 file:// 渲染端跨源连 127.0.0.1 采集器；服务端保持无 CORS 头（外部网站读不到本机用量，比开 `ACAO:*` 更保隐私）。
- 验证：修复后 SSE clients:1、渲染端日志无 preload/getPort 错、32 单测仍绿；真实库采集 43,774 条，serve + 悬浮框实时显示今日用量。
- 待办（已登记）：verify:m6 补 live 连接断言防回归；`webSecurity:false` → 主进程 IPC 桥接硬化（去 dev 安全警告）。

## 0.1.8 — 2026-11-19

M7 事后多维查询与报表。

- `src/report/stats.mjs`：nearest-rank 分位数（P50/P90，`Math.ceil(p/100×n)` 取秩）、`summarize`（count/avg/p50/p90）、`ratio`（分母 0 或非有限返回 null）、`weekStart`（ISO 周一为周首）、`monthKey`；纯函数，报表与验收共用同一口径。
- `src/cli.mjs` `report` 扩展为十种 kind：daily / weekly / monthly（按本地日聚合后再按周/月桶合并）、source / model / project / session / agent（维度分组）、reconcile（按源对账 + 质量分布）、latency（首字/输出速率/响应时长的均值与 P50/P90、缓存命中率、错误率、估算占比）。
- 口径分列：source 报表每行带 `estimated_ratio`，summary 给 `totalRequests / estimatedRequests / estimatedRatio`，`crossSourceTokenSum=null`（跨源 token 不直接加总，只报估算占比）；latency 的 `cache_hit_rate = sum(cache_read)/sum(input)`。
- 输出：`--format md` 渲染 Markdown 表格（`mdTable`/`outputReport`）；`--json` 字段名稳定（requests/input_tokens/cache_read_tokens/output_tokens/total_tokens/credits）。
- 过滤：`buildFilters` 新增 `--quality`（token_quality）与 `--timing-quality`（timing_quality），可按口径筛选事件。
- 测试：`test/report.test.mjs` 覆盖 nearest-rank 分位数 / ratio 守卫 / weekStart / monthKey / 跨零点本地日归属 / source summary（crossSourceTokenSum=null）/ latency 分位数 / monthly 周期 / Markdown 输出。
- `scripts/verify-m7.mjs`：独立复算（不导入 stats）真实源全量入库后核对——来源求和等于总数 / 跨源估算占比 / 口径标签（qoder estimated+approx，workbuddy+zcode recorded+exact）/ 分位数与缓存命中率 / WorkBuddy output_tps 公式 / reconcile 匹配 SQL / 会话与项目下钻条数一致 / JSON 字段稳定，8 项检查。
- 修复：验收脚本临时目录清理在 Windows 的 EPERM 改为非致命（try/catch，残留临时目录无害）；`cli` 助手 spawnSync maxBuffer 提到 256MB（工具可合法输出数万行 JSON）；M7-7 下钻改为最小会话 + 项目（贴合“下钻到请求级明细”，避免整源数万行输出）。

## 0.1.7 — 2026-11-19

M6 Electron 悬浮框与设置。

> 版本线重置：此前 0.2.0–0.6.0 是里程碑内部临时编号。正式版本自 0.1.7 起仅升 patch；升 minor / major 须用户明确命令。

- `desktop/main.mjs`：无边框 / 透明 / 置顶（screen-saver 级）/ 不抢焦点（focusable:false）/ 跳过任务栏的悬浮窗；托盘菜单（显示隐藏 / 设置 / 切换点击穿透 / 退出）；点击穿透默认开、可切换（setIgnoreMouseEvents forward）；窗口关闭不退出（托盘常驻）。
- `desktop/settings.mjs`：设置持久化到 `LENS_HOME/desktop-settings.json`；开机自启默认关，仅应用用户持久化选择（app.setLoginItemSettings）。
- `desktop/renderer/`：悬浮界面连本地 `/snapshot` 与 SSE `/events`，显示最近请求（首字 / 速率 / 时长 / 输入输出）、今日累计（按来源分列，Qoder 标“估”）、活跃会话；空闲 5 分钟清空最近请求；所有动态字符串经 HTML 转义，只显示数字与模型名，不显示正文；设置面板含自启与穿透开关。
- 采集器与界面分离：界面只连独立运行的 `serve`，不 import collector；界面崩溃 / 关闭不影响入库。
- Electron 45 作为 devDependency；采集器仍零第三方运行时依赖。`package.json` main 指向 desktop/main.mjs，新增 `desktop` 脚本。
- 测试：`test/desktop.test.mjs` 设置默认与持久化；`scripts/verify-m6.mjs` 启动 Electron 捕获 ready 诊断（窗口属性 / 自启默认关）+ 渲染无正文 / 进程分离静态检查，5 项自动化检查；透明渲染 / 穿透手感 / 不抢焦点 / 多屏 DPI 列为手工验证项。

## 0.5.0 — 2026-11-19

M5 实时层。

- `src/realtime/ring-buffer.mjs`：内存最近窗口（默认 500 条），单调 seq 作 SSE event id；全量历史仍以 SQLite 为准。
- `src/realtime/collector.mjs`：常驻采集器，定时轮询各启用适配器增量入库 + 推送 ring / SSE；有新事件走活跃间隔（默认 1s）、空闲降频（默认 5s）；单源 try/catch 隔离并记 `ingest_run` 错误；游标持久化，重启不重复入库；stop 等待在途 tick 完成再关库，避免写已关闭连接。
- `src/realtime/aggregate.mjs`：今日总量 / 活跃会话（最近 5 分钟）/ 最近请求 / 快照，全部从 SQLite 计算，保证与 `report`/`query` 同区间一致。
- `src/realtime/server.mjs`：`node:http` 本地服务，绑定 127.0.0.1；`/events` SSE 推送 + `Last-Event-ID` 补发最近 50 条 + 15s 心跳；`/snapshot` 实时聚合；`/health`。
- `store/events.insertEvents` 返回 `insertedEvents`（仅新插入行），采集器只把真正新增的事件推入实时流，重复入库不重推。
- CLI 新增 `serve` 命令（`--port` / `--interval` / `--idle-interval` / `--buffer` / `--source`），SIGINT/SIGTERM 优雅停。
- 测试：`test/realtime.test.mjs` 覆盖 ring / 聚合 / 采集器增量与单源隔离 / 重启恢复；`scripts/verify-m5.mjs` 端到端 SSE 计时（201ms）/ 字段一致 / 断线补发 / 聚合对账 / 重启恢复 / 单源隔离 / 空闲只读，7 项检查。
- 修复：ring push 的 seq 简写引用错误；采集器 stop 与在途 tick 的关库时序；测试临时目录清理在 Windows 的 EPERM 重试。

## 0.4.0 — 2026-11-19

M3 Qoder CN 适配器。

- `src/qoder/`：从 token-panel 迁移同口径核心——`estimate.mjs`（ASCII/4 + CJK/1.6 启发式估算与文本抽取）、`scan.mjs`（projects 递归扫描，跳过 node_modules/.git/canvases/memory）、`parse.mjs`（parentUuid 链式片段合并，链尾 usage 产请求记录，输入快照 + 输出累计）、`models.mjs`（本地模型目录缓存 + 静态回退真名映射）、`calibration.mjs`（按模型桶级学习因子，阈值 estIn≥2000 / estOut≥500，clamp 0.5–2，扩展 sample_count）。
- `parse.mjs` 时序扩展：记录链首 assistant 时间戳与触发提问时间戳，派生近似首字（提问→链首）与响应时长（链首→链尾），`timing_quality=approx`。
- `src/adapters/qoder.mjs`：文件 offset 增量 + 滚动状态游标；`input/output` 取校准后估算，`token_quality=estimated`，积分真实单列（`credit_unit=qoder-credit`），不混 recorded 缓存子集；校准因子变化或文件轮转触发全量重建（DELETE + 重扫），保证历史事件口径与最新因子一致。
- `src/store/calibration.mjs`：校准因子落 `calibration` 表（model_raw / direction / factor / sample_count / sample_tokens / version）。
- CLI `ingest` 审计行新增 `rebuild`、`calibration_written`；rebuild 时按源清理旧事件。
- 测试：`test/qoder.test.mjs` 覆盖估算 / 链合并 / 校准阈值 / 近似时序 / 增量幂等 / 轮转重建。
- `scripts/verify-m3.mjs`：与 token-panel `index.json` 快照按 id 交集全量对账（逐事件校准估算 / 总量 / 因子 / sample_count / 质量标记）+ 合成副本时序复算 / 增量 / 重建，11 项检查。

## 0.3.0 — 2026-11-19

M2 ZCode 适配器。

- `src/adapters/zcode.mjs`：只读打开 `db.sqlite`（`DatabaseSync` readOnly，每次采集开闭连接），查询 `model_usage` 并 LEFT JOIN `session` 取 `project_id` / `directory` 形成项目维度；不取会话标题，避免落入用户输入片段。
- 增量水位 `completed_at`（毫秒 epoch）：`>= watermark` 重读边界毫秒，靠 `(source, event_id)` 唯一去重，避免同毫秒后续插入被漏；`completed_at IS NULL` 的未完成行不采，计入 `coverage.nullCompleted`。
- `event_id = logical_request_id:attempt_index`（实测唯一）；`input_tokens` 含缓存，`cache_read_input_tokens` / `cache_creation_input_tokens` / `reasoning_tokens` 单列；`total_tokens` 取 `computed_total_tokens`（实测 = input + output）。
- 时序 `time_to_first_token_ms → ttft`、`duration_ms → duration`，派生 `generation_ms` 与 `output_tps`；`token_quality=recorded`、`timing_quality=exact`；`agent_role` 映射 `query_source`（main_turn / subagent / compact / session_title）。
- `turn_usage` 只用于轮级总量交叉校验，不写事件表；不采 `model-io-*.jsonl` 避免重复。
- 测试：`test/zcode.test.mjs` 合成 sqlite 覆盖 discover / 字段映射 / 水位增量 / 幂等去重 / null-completed 排除。
- `scripts/verify-m2.mjs`：独立复算真实库（不导入适配器）全量逐事件 / 按日 / 按会话 / 按 query_source 对账 + token 总量 / 缓存子集 / 轮级交叉 / 源文件 mtime 不变，11 项检查。

## 0.2.0 — 2026-11-19

M1 WorkBuddy 日志适配器。

- `src/adapters/workbuddy.mjs`：递归扫描 `logs/**/*.log`，按文件字节 offset 增量 tail，只解析含 `qua.end` 的请求指标行；`qua.start` 仅用于覆盖度审计。
- `event_id` 用每次模型调用唯一的 `message_id`（实测修正：轮级 `conversation_request_id` 会对应多次调用，不能作唯一键）；缺省时回退 `conversation_request_id:lineNo` 或 `relPath:lineNo`。
- 字段映射：`prompt_tokens→input`、`completion_tokens→output`、`total_cost_ms→duration`、`ttft_ms→ttft`，派生 `generation_ms` 与 `output_tps`；`think/text_total_tokens`、`text/think_first_cost_ms`、`sse_connect_cost_ms`、`interval_*` 分片统计一并落库；`token_quality=recorded`、`timing_quality=exact`。
- 本地时间前缀 `[YYYY/MM/DD HH:mm:ss.SSS]` 经 `wallTimeToUtc` 转 UTC（`src/time.mjs` 新增）。
- 日志轮转（size < offset）自动重扫，`deleteEventsByRawRefPrefix` 按 `raw_ref` 前缀清理旧事件（用 `substr` 精确匹配，避免文件名通配）；坏 JSON 行计数 `rows_bad` 不中断批次。
- 覆盖度审计：报告 `qua.start` 与 `qua.end` 的唯一 id 差额 `missingEndIds`，不静默吞掉未完成请求。
- CLI `ingest` 审计行新增 `rows_removed`、`rotated_files`、`coverage`。
- 测试：`test/workbuddy.test.mjs` 合成日志覆盖增量 / 坏行 / 轮转 / 覆盖度 / 字段映射（临时目录，不触真实日志）。
- `scripts/verify-m1.mjs`：独立复算真实日志（不导入适配器）逐事件 / 按日 / 按会话对账 + 临时副本增量 / 坏行 / 轮转 / 无正文列验收，12 项检查。

## 0.1.0 — 2026-11-18

M0 数据基座。

- SQLite schema 与幂等迁移：`usage_event`、`session`、`project`、`source_state`、`ingest_run`、`model_price`、`calibration`、`schema_version`；`(source, event_id)` 唯一约束与六个查询索引。
- 事件归一化：必填校验、整数/实数转换、本地自然日派生、`total_tokens` 与 `output_tps` 缺省推导、`INSERT OR IGNORE` 幂等。
- 采集状态与审计：`source_state` 游标、`ingest_run` 记录 `rows_new / rows_dup / rows_bad` 与错误。
- 适配器协议 `defineAdapter(discover / readIncremental / normalize)` 与注册表；提供 fixture 源用于 M0 验收与测试。
- CLI：`init`、`ingest`、`query`、`report`、`status`，支持 `--json`、`--db`、`--config`、时间范围与维度过滤。
- 测试：schema、事件幂等、坏行计数、列白名单、CLI 端到端。
- `scripts/verify-m0.mjs` 按排期五条验收输出可核对证据。
