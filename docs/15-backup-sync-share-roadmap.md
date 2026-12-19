# 备份外送、跨机合并与共享：设计与排期优化（M57–M60）

- 状态：已拍板并实施（2026-12-12）。G1 通过；M57–M59 已交付并通过 `verify:m57/m58/m59`；M60 按砍线未实施（理由见 §十）；M61 于 2026-12-13 交付并通过 `verify:m61`；M62 于 2026-12-19 交付并通过 `verify:m62`；M63 滚动单提交于 2026-12-20 交付。本卡不改 `04` / `11` / `12` 的既有里程碑编号，新编号自 M57 顺延。
- 与既有边界的关系：[ADR-0001](adr/0001-local-sqlite-event-store.md)「不引入云端或网关」、[05](05-decision-brief.md)「多机=观察，重开需隐私评审」、[12](12-credit-ledger-account-roadmap.md) §7.4「云同步前必须加密」。
- 设计细节本机草案在 `.scratch/offsite-backup/`（不入库）；本卡自带 §3 口径摘要，评审与排期只读本文件即可。

## 一、结论

1. **备份**：私有数据仓 + 加密全量快照，走现有 `backup restore` 通道；明文 `.db` 永不进仓库。
2. **合并**：不合并 SQLite 文件。以「事实分片」按设备增量导入，只并事件类事实；游标、价目表、校准、凭据永不跨机。
3. **共享**：只出脱敏聚合（日 / 源 / 模型 / 项目哈希），不出库、不出路径、不出待办引文。
4. **排期**：M57–M60 共 3.5 人日；串行排 4 个工作日、含 15% 缓冲 5 个工作日（→ 12-18）；双轨切片优化后关键路径 3 个工作日、含缓冲 4 个工作日（→ 12-17），**净省 1 个工作日**；M60 可砍时提前到 12-16。

## 二、为什么现在做（触发条件对齐）

| 条件 | 现状 | 结论 |
|---|---|---|
| 明确跨机需求 | 用户 2026-12-12 主动提出备份外送与多机合并 | ✅ 条件一满足 |
| 隐私设计评审通过 | 本卡 §3.5 + 门控 G1 承接「默认关、显式开启、一键清远端」 | ⏳ 由 G1 拍板，未过不启动 |
| 数据不出本机的护栏 | 既有单机回环，本卡只加「用户显式开启的外送」，不加任何云端服务 | ✅ 边界不变 |

不做会怎样：备份仍只在本机，盘坏即全丢；多机已经出现分叉（远端 `origin/main` 与 `master` 各一个头，2026-12-12 已并回），没有合并口径只会继续手工对账。

## 三、口径摘要（评审用）

### 3.1 四层数据

| 层 | 位置 | 内容 | 用途 |
|---|---|---|---|
| 中心库 | `~/.lens/lens.db` | 采集结果唯一真相源 | 本机报表与 MCP |
| 事实分片 | 私有仓 `lens-data` | 增量事件 + 复盘结构表 + `shard_manifest` | 跨机合并载体 |
| 全量快照 | 同一私有仓 | 现有 `VACUUM INTO` 快照，加密 | 灾备与新机冷启动 |
| 脱敏导出 | 报表导出 | 日 / 源 / 模型 / 项目哈希 | 对外共享，可进公开仓 |

### 3.2 分片契约

- 产物仍是 SQLite（同 schema 子集）；`shard_manifest` 表记录 `device_id`、`exported_at`、`watermark`（本机最大 `usage_event.id`）、各表行数、`schema_version`、`plain_sha256`。
- `--since auto` 读本机水位，`--full` 忽略水位（新设备冷启动）。
- 导入一律 `INSERT OR IGNORE` / 版本化 UPSERT；重复导入不增行，幂等是回滚的前提。

### 3.3 逐表合并规则

| 表 | 处理 | 理由 |
|---|---|---|
| `usage_event` / `credit_event` / `activity_session` | 并入；唯一键扩为 `(device_id, source, event_id)` | 事件是事实，只追加 |
| `session` / `project` | 并入；`updated_at` 较新者胜，`aliases_json` 取并集 | 维度可重建，别名不能丢 |
| `recap_session` / `recap_day` | 并入；LWW（`updated_at`） | 对端算不出本机会话 |
| `recap_todo*` | 状态按 `(version, updated_at, operator)` 取最新，审计全量追加 | 唯一可变的业务状态，必须留冲突痕迹 |
| `source_state` / `ingest_run` | **跳过** | 游标是本机文件偏移；导入会让本机跳过读数 |
| `model_price` / `calibration` | **跳过**（校准导入后按本机样本重算） | 价目版本与样本窗口都是本机口径 |
| `alert` / `credit_account*` | **跳过** | 本机噪声与凭据资产，绝不外送 |

导入后调用现有 `deriveDimensions` 重算维度，并输出合并报告（新增 / 重复 / 冲突 / 跳过）。

### 3.4 设备身份与双计护栏

- `device_id`：首次启动生成 UUIDv7，落 `lens.config.json`（`backup restore` 只换库不换配置，设备身份活过恢复）；旧行默认 `'local'`。
- 迁移 v25：三张事件表加 `device_id` 并重建唯一索引。
- 双计护栏：导入前检测「同 `(source, event_id)`、不同 `device_id`、ts/token 一致」→ 记 `cross_device_duplicate` 并跳过；不一致 → 保留双方并记 `conflict`，不自动改写（沿用 [CONTEXT.md](../CONTEXT.md) 项目键的「无法证明对齐时保持错配」）。

### 3.5 加密与传输

- AES-256-GCM + scrypt（`LENSBKP1` 头 + 认证标签），口令 ≥12 字符，不进命令行、仓库、日志；**口令丢失 = 数据永久不可解**，必须写进恢复说明。
- 私有仓布局：`devices/<device>/manifest.jsonl`（明文，仅时间 / 字节 / 计数 / SHA-256）、`devices/<device>/shards/YYYY/MM/*.db.enc`、`snapshots/<device>/*.db.enc`。
- 频率：每日分片、每周全量；分片留 14 份、全量留 4 份。
- 平台：本机 GitHub 被 hosts 屏蔽（非网络，直连 IP 实测 200），**Gitee 为主通道**；GitHub 镜像另行处理，本批不依赖。

## 四、里程碑与验收

| 代码 | 里程碑 | 泳道 | 人日 | 含缓冲 | 开始 | 结束 | 工作日 | 轨 | 依赖 | 关键路径 |
|---|---|---|---|---:|---:|---|---|---:|---:|---|---|
| M57 | 加密外送通道 | 数据安全 | 0.5 | 0.58 | 2026-12-14 | 2026-12-14 | 1 | A | 无 | 是 |
| M58 | 设备归属与分片导出 | 数据可信 | 1.0 | 1.15 | 2026-12-14 | 2026-12-15 | 2 | A | M57（同日接力） | 是 |
| M59 | 分片合并与冲突报告 | 数据可信 | 1.0 | 1.15 | 2026-12-16 | 2026-12-16 | 1 | A | M58 | 是 |
| M60 | 脱敏共享与设备维度 | 产品化 | 1.0 | 1.15 | 2026-12-16 | 2026-12-16 | 1 | B | M58 | 否 |
| M61 | 定时外送自动化 | 工程硬化 | 1.0 | 1.15 | 2026-12-13 | 2026-12-13 | 1 | A | M57 + 凭据可用 | 否 |

实施状态（2026-12-13）：M57 ✅ 已交付 · M58 ✅ 已交付 · M59 ✅ 已交付 · M60 ✂️ 按砍线未实施 · M61 ✅ 已交付。

### M57 加密外送通道（0.5 人日）— 已交付

- 范围：`src/store/offsite.mjs`（AES-256-GCM + scrypt，`LENSBKP1` 信封，52 B 开销）+ CLI `backup seal|unseal|verify` + `scripts/verify-m57.mjs`；不碰 schema。
- 验收：加密→解密 SHA-256 一致；错口令 / 篡改以非零退出；失败不留半截明文；口令走文件或环境变量，绝不进 argv；`verify:m57` 全绿。
- 门控：G1 已通过（2026-12-12，默认关、显式开启、加密外送、可一键清远端）。

### M58 设备归属与分片导出（1.0 人日）— 已交付

- 范围：迁移 v25（三张事实表加 `device_id TEXT NOT NULL DEFAULT 'local'` + 设备索引 + `merge_state` / `merge_conflict`）、`src/store/shard.mjs`（`exportShard` / `inspectShard`）、CLI `backup export|devices`、`scripts/verify-m58.mjs`。
- 实现口径（与草案的差异，均有理由）：
  - **唯一键保持 `UNIQUE(source, event_id)`**，不重建事件表。重建要连 8 个索引和 4 个积分触发器一起重建，为一个罕见场景放大迁移爆炸半径；跨机同键走该唯一键去重，内容不同则写入 `merge_conflict` 留痕（见 M59）。
  - **确定性以内容摘要判定**：SQLite 每次 `VACUUM INTO` 都会写自己的文件头，文件 SHA 天然不同；因此分片记录 `content_sha256`（按表 + 行序哈希），分发完整性仍用文件 `sha256`。验收改为「同一数据连续导出 `content_sha256` 一致」。
- 验收：`content_sha256` 两次一致；旧库升级后行数不变且 `device_id='local'`；`source_state` / `model_price` 不进入分片；增量 `--since auto` 只导出新窗口；G2 已通过（`test/migration-v25.test.mjs` 覆盖 v24→v25 回放）。

### M59 分片合并与冲突报告（1.0 人日）— 已交付

- 范围：CLI `backup import [--dry-run]`、逐表规则（§3.3）、双计护栏（§3.4）、`merge_state` 水位、合并报告、`scripts/verify-m59.mjs`。
- 验收：同机重复导入行数不变（重复计 `duplicates`）；跨机同事件只留一行；同键不同内容计入 `conflicts` 且本机行不被覆盖、对端载荷存 `merge_conflict`（「保留双方」的可核对形态）；`source_state` / `model_price` / `calibration` 零改动（分片若夹带则只报告不合并）；`--dry-run` 全量回滚。
- 门控：G3 已通过（`test/shard.test.mjs` 7 项 + `verify:m59` 7 项）。

### M60 脱敏共享与设备维度（1.0 人日）— ✂️ 已砍，未实施

- 原范围：报表 `--device` 维度 + 脱敏聚合导出（路径→哈希、去引文、去账号字段）、`verify:m60`。
- 砍因（2026-12-12 拍板）：本批目标是「备份 + 合并」闭环，M57–M59 已构成完整可用链路；`--device` 维度要动 14 个报表 kind 的口径与导出元数据，属于产品化增量而非可靠性必需，且会拉长本批验证面。按原砍线处理，不占本批。
- 触发条件（留档，进 M61 之后再评估）：跨机数据确实需要对外分享、或设备维度成为日常报表刚需。届时补 `verify:m60` 再实施。
- 保留可复用基础：v25 的 `device_id` 与 `merge_state` 已让「按设备归属」有数据可查，`backup devices` 可直接看到各设备导入/导出水位。

### M61 定时外送自动化（1.0 人日）— 已交付（2026-12-13）

- 范围：`src/store/offsite-sync.mjs`（快照 → 加密 → git 提交 → push；`ensureStagingRepo` / `syncWithRemote` / `pushOffsite` / `pullOffsite` / `listOffsiteSnapshots` / `statusOffsite`）、CLI `backup sync|pull|remote`、配置 `backup.offsite { enabled, repo, branch, keep, stagingDir, passphraseFile, intervalMinutes }`、`scripts/verify-m61.mjs`、桌面端 `desktop/main.mjs`（`offsite-get/save/sync/pull/download` IPC + 自动同步计时器）、`desktop/preload.cjs`、数据页「云端备份」面板。
- 实现口径：
  - **只提交密文**：仓库内仅 `snapshots/<device>/*.db.enc`、`manifest.jsonl`、`.gitignore`；staging 的 `.gitignore` 排除 `*.db` / WAL / SHM，提交前再查一次索引，发现明文库直接拒绝（`offsite_plaintext_staged`）。
  - **保留策略**：远端按设备保留最近 `keep`（默认 4）份密文，旧文件删除并提交删除；manifest 追加保留发布历史，供事后核对。
  - **凭据归 git**：HTTPS 用 credential helper、SSH 用本机密钥；本模块不读 token、不落盘、不打印。非交互默认 `GIT_TERMINAL_PROMPT=0`。
  - **空仓对齐**：全新 staging 先 `fetch`；无本地提交时 `checkout -f -B <branch> origin/<branch>`，有提交时 `rebase`，冲突则 abort 并报错，绝不 force push。
  - **自动同步（2.0 补入）**：面板提供关闭 / 5 分钟 / 15 分钟 / 30 分钟 / 1 小时 / 1 天，存 `backup.offsite.intervalMinutes`。计时器在桌面主进程，链式 `setTimeout`（跑完再排下一次，慢推送不堆叠），与手动同步共用 `performOffsiteSync`；手动进行中到点记为跳过。CLI 仍无常驻进程，`--interval` 只写配置。
  - **口令录入（窗口内闭环）**：面板「新口令」填一次 + 保存，主进程把口令写进「口令文件」路径（留空用 `~/.lens/pass.txt`），并回填实际路径；目标文件已存在直接报错（`offsite_passphrase_exists`），避免换口令让旧密文永久失效；短于 12 位在落盘前拒绝。
- 验收：`verify:m61` 10 项全绿（发布密文、远端树无明文、干净 staging 拉取、解密还原 SQLite、状态、keep 剪枝、错口令无残留、`--interval` 持久化 / 非法值拒绝 / `off` 关闭）；`test/offsite-sync.test.mjs` 9 项、`test/offsite.test.mjs` 6 项单测通过。
- 门控：G5 发布门控沿用「只提交不推送」；真实 Gitee/GitHub 远端与 G4 恢复演练仍需用户提供私有仓与凭据后走一遍。

### M62 分片自动拉取/合并/推送（1.0 人日）— 已交付（2026-12-19）

- 范围：`src/store/offsite-sync.mjs` 新增 `syncShards`（拉取对端分片 → 解密导入 → 导出本机分片 → 加密 → 提交 → push）、`listShardEnvelopes` / `pruneShardEnvelopes` / `offsiteLockPath`、`pushBranchWithRetry`；`src/store/shard.mjs` 新增 `commitExportWatermark` / `readMergeStates` 与 `exportShard({commitWatermark:false})`；CLI `backup sync` 接上分片交换并在 `backup remote` 显示分片；桌面 `performOffsiteSync` / 自动同步同一条链路跑到分片合并，面板与自动同步状态显示合并份数/新增行/冲突；`test/shard-sync.test.mjs`、`scripts/verify-m62.mjs`；配置 `backup.offsite.shardsKeep`（默认 14）。
- 口径：
  - **先拉后推**：每个 tick 先合并所有未见过的对端分片，再导出自己的分片，避免本轮推送落后于本轮合并。对端行带对端 `device_id`，本机导出只取 `device_id='local'` 的行，不会回流。
  - **水位后置**：导出用 `commitWatermark:false`，只有 commit + push 成功后才写 `export:<device>`；push 失败或崩溃只会让下一轮重发重叠行（对端幂等去重），不会漏数据。
  - **缺口与全量补齐**：分片按导出时间顺序逐个导入；发现 `since_at` 晚于已导入水位记为 `gaps`，不阻断其余导入。本机至少每 24 小时（`fullEveryMinutes`，默认 1440）发一份全量分片，对端下一次同步即补齐被剪掉的增量链。
  - **并发与重试**：staging 目录同级 `lens-offsite.lock`（`file-mutex`）互斥，桌面定时器与任务计划不会同时操作同一个 git 工作树；`push` 非 fast-forward 时自动 `fetch + rebase` 重试，最多 3 次，绝不 force push。
- 顺带修复（M59 遗留真 bug）：`importShard` 合并事件表时把源机自增 `id` 一并带入，跨机导入与本机行 `id` 碰撞会被 `INSERT OR IGNORE` 静默丢弃且仍计入 inserted；现合并事件表排除 `id`，并按实际 `changes` 计数。回归见 `test/shard.test.mjs`「import does not collide with local autoincrement ids」与 `M62-3/4`。
- 验收：`verify:m62` 9 项全绿（首轮全量分片、远端无明文、B 拉 A 合并并推己方、A 收敛、重复同步幂等、同键不同内容冲突留本机行、双水位、remote 列分片、密文魔数）；`test/shard-sync.test.mjs` 5 项、`shard/offsite-sync/offsite` 回归全绿。`verify:m61` 更新 M61-5 断言：远端提交历史里包含 snapshot 提交（同步现在还会产生 `shards <device>` 提交）。

### M63 滚动单提交同步（2026-12-20）— 已交付

- 背景：旧实现每次同步新增一个提交，失败后本地会积累多个快照提交，恢复时一次性重传全部历史（实测积压 19 个提交 ≈ 493 MB）；远端历史也会无限增长。
- 口径：
  - **远端分支始终只有一个滚动提交**：每次同步先把远端最新状态取回并合并（保留本机设备目录与 manifest 记录），再生成新文件，用无父 `commit-tree` 重建单个根提交，并以 `--force-with-lease=<expectedRemoteSha>` 推送；对端抢推导致 lease 失败时重新合并最新状态重试（最多 3 次），绝不盲推。
  - **只传新增密文**：保留份数仍由 `backup.offsite.keep`（默认 4）与 `shardsKeep`（默认 14）控制；`keep=1` 即远端只留最新一份。`manifest.jsonl` 仍保留完整发布记录（本地与远端按行并集合并）。
  - **本地清理**：推送成功后 `reflog expire --expire=now --all` + `gc --prune=now`，旧提交与旧 blob 立即回收（首次迁移会清掉历史 1.5 GB 松散对象）。
  - **兼容**：`pullOffsite` 改为直接 `checkout -f -B <branch> origin/<branch>` 对齐滚动提交；`pushOffsite` / `syncShards` 改用新的 `prepareRollingWorktree` / `publishRollingState`。
- 验收：`test/offsite-sync.test.mjs` 新增「rolling snapshot repo keeps a single commit on the remote and in staging」（3 次推送后本地与远端均 1 个提交、keep=2 树中仅 2 份密文、manifest 仍 3 条）；`verify:m61`（M61-5 改为校验最新提交与快照文件存在）、`verify:m62` 全绿。
- 相关修复（同日）：桌面端「立即同步到云端」不再在主进程同步执行，改为子进程跑 `backup sync --json`，避免远端上传期间窗口「未响应」（`desktop/offsite-run.mjs` + 4 项单测）。

## 五、排期优化

### 5.1 参数

| 参数 | 值 | 说明 |
|---|---|---|
| 起跑 | 2026-12-14（周一） | 12-12 为周六；开工令未到则整卡后移 |
| 每周投入 | 5 人日 | 沿用 04 / 11 口径 |
| 并行轨道 | 2（本批占用 A 轨为主） | B 轨 12-14→12-15 仍属 `11` 的 M46/M47 收口 |
| 风险缓冲 | 15% | 集中放在 12-17，不摊到每日 |
| 总投入 | 3.5 人日，含缓冲 4.03 人日 | 单项四舍五入到分位后求和 |

### 5.2 基线 vs 优化

| 方案 | 功能收口 | 含缓冲收口 | 关键路径 | 并行收益 | 失败时的退路 |
|---|---|---|---|---|---|
| 基线（串行单轨） | 12-17 | 12-18 | 4 工作日 | 0 | 直接顺延，无返工 |
| 优化（双轨 + 切片） | 12-16 | 12-17 | 3 工作日 | 1 工作日（约 20%） | 砍 M60 → 仍 12-16 |

### 5.3 优化手段（按收益排序）

1. **门控前移**：G1 隐私拍板放到 12-14 开工前 30 分钟，避免做完被否；这是唯一非代理可控项，不占人日。
2. **切片并行**：M58（v25 + 导出）与 M59（合并）拆开；M60 只依赖 M58 的设备维度，可与 M59 同日在 B 轨并行，不进关键路径。
3. **复用既有实现**：合并直接复用 `deriveDimensions`、`runBackup`、`restore` 与 `allowedRestoreSnapshot` 的一致性校验，不重写校验逻辑；预计省 0.5 人日（已计入估算）。
4. **缓冲集中**：15% 缓冲只留在 12-17 一天，用于恢复演练与文档回写；不逐日摊薄，避免「天天差半天」。
5. **砍线明确**：M60 → M61 依次为可砍项；M57–M59 是不可砍的最小闭环。

### 5.4 逐日日历

| 日期 | A 轨（关键路径） | B 轨 | 当日出口 |
|---|---|---|---|
| 12-14 周一 | G1 拍板（30 分钟）→ M57 收口（0.5）→ M58 起（0.5） | 既有 M46/M47 收口 | 加密通道可用；v25 迁移草稿 |
| 12-15 周二 | M58 收口（1.0）：导出契约 + `verify:m58` | 既有轨道收口 | 分片可导、旧库可升 |
| 12-16 周三 | M59（1.0）：合并 + 冲突报告 + `verify:m59` | M60（1.0）：脱敏导出 + `--device` | 功能收口 |
| 12-17 周四 | 缓冲：恢复演练、文档回写、`gate:fast` | 缓冲 | 含缓冲收口 |
| 12-18 周五 | 保留（未用即提前收口） | — | — |

### 5.5 与既有轨道的冲突

- `11` 的 M46 收口 12-15、M47 收口 12-14：B 轨在 12-14/15 被占，M60 安排在 12-16，不抢资源。
- `12` 的 M54–M56 处于暂停：不占资源，也不作为本批依赖。
- `06` 的缺陷账：本批新增缺陷按 D 编号追加，不与排期卡混写。

## 六、门控

| 门 | 时点 | 判据 | 未过怎么办 | 结果 |
|---|---|---|---|---|
| G1 隐私拍板 | M57 开工前 | 默认关、显式开启、加密、可一键清远端，四条逐条书面确认 | 本批不启动，只保留设计文档 | ✅ 2026-12-12 通过 |
| G2 迁移门控 | M58 收口 | v25 在副本上升级，行数不变、旧行 `local`、回滚路径可用 | 回退 v24 备份，M59 顺延 | ✅ 已通过（`test/migration-v25.test.mjs`） |
| G3 合并正确性 | M59 收口 | 幂等、双计护栏、跳过表零改动、维度复算一致 | 不合并，只出报告 | ✅ 已通过（`test/shard.test.mjs`） |
| G4 恢复演练 | 12-17 缓冲 | 下载→解密→`restore --dry-run`→临时 `LENS_HOME` 应用 | 不发布，文档标注「未演练」 | ✅ 2026-12-13 通过（`scripts/restore-drill-offsite.mjs`，11 项全绿；真实 Gitee/GitHub 往返仍待补） |
| G5 发布门控 | 每个里程碑 | patch-only；`git push` 须明确指令 | 只提交不推送 | ✅ 版本 0.1.193，未推送 |

## 七、风险登记

| 风险 | 触发 | 缓解 | 影响 |
|---|---|---|---|
| 远端配额未知 | 80 MB 快照上传被拒 | M57 首日 30 分钟实测单文件 / 仓容量 / LFS / 附件；超限改发行版附件 | M57 |
| 80 MB 库 git 膨胀 | 每日全量 | 只发分片；全量每周留 4 份；季度在真实库复测 | M57 / M61 |
| 跨机双计 | 同步盘、共享目录、双系统同 profile | 导入前同事件检测；冲突保双并报告，不自动改 | M59 |
| v25 破坏旧库 | 旧行无 `device_id` | 默认 `'local'`；副本演练；G2 门控 | M58 |
| 口令丢失 | 换机 / 重装 | 恢复卡 + 凭据管理器双备份；文档写明不可解 | M57 |
| 仓库误设公开 | 私有仓被改成公开 | 视为泄露：轮换口令、重新加密、重建仓库 | 全部 |
| GitHub 不可达 | hosts 屏蔽（非网络） | 本批不依赖；Gitee 主通道 | — |

## 八、拍板后的变更清单（已落地）

- 代码：`src/store/offsite.mjs`、`src/store/offsite-sync.mjs`（新）、`src/store/shard.mjs`（新）、`src/db/migrations.mjs` v25、`src/cli.mjs`（`backup export|import|seal|unseal|verify|devices|sync|pull|remote`，`--interval`）、`src/config.mjs`（`resolveDeviceId`、`backup.offsite` 默认值）、`src/cli-args.mjs`（backup 子命令与 `repo|branch|staging|interval` 白名单）、`desktop/main.mjs`（云端备份 IPC + 自动同步计时器）、`desktop/preload.cjs`、`desktop/renderer/dashboard.*`。
- 配置：`lens.config.json` 增 `device { id, name }`（首次 `backup export` 时自动生成并落盘，主机名兜底）与 `backup.offsite { enabled, repo, branch, keep, stagingDir, passphraseFile, intervalMinutes }`（首次 `backup sync --repo` 或客户端「保存设置」写入；`enabled` 默认 false；`intervalMinutes` 为桌面自动同步节奏，0=关闭；只存口令文件路径，不存口令）。
- 测试：`test/offsite.test.mjs`、`test/offsite-sync.test.mjs`、`test/shard.test.mjs`、`test/migration-v25.test.mjs`。
- 验收：`scripts/verify-m57.mjs`、`verify-m58.mjs`、`verify-m59.mjs`、`verify-m61.mjs`、`verify-m62.mjs`（挂 `npm run verify:m57|m58|m59|m61|m62`）。`verify:m60` 不实现（M60 已砍）。
- 文档：本卡状态回写、`docs/README.md` 矩阵、`README.md` 备份与云端同步两节、`CHANGELOG.md`、`lens.config.example.json`。
- 纪律不变：patch-only；`git push` 须明确指令。

## 九、可复算验收

```bash
npm test                       # 全量回归（1135 项，2 skip）
npm run gate:fast              # 快速门禁
npm run verify:m57             # 加密往返 / 错口令 / 篡改 / 无残留明文
npm run verify:m58             # 分片导出内容摘要一致 / v25 设备归属 / 增量窗口
npm run verify:m59             # 合并幂等 / 冲突留痕 / 跳过表零改动 / dry-run 回滚
npm run verify:m61             # 密文外送 / 远端无明文 / 换机拉取解密 / keep 剪枝
npm run verify:m62             # 双机分片自动拉取合并推送 / 幂等 / 冲突 / 远端无明文
```

## 十、实施记录（2026-12-12）

- G1 通过后一次做完 M57–M59；M60 按砍线不实施，两条路线（保留 / 砍）的处置已在同一次交付里定完：**砍线优先**，原验收项原样留档待触发。
- 交付内容：加密信封 `backup seal|unseal|verify`；事实分片 `backup export|import|devices`；v25 设备归属迁移；三套验证脚本；三类单测（14 项）。
- 与原设计的差异（均已在此说明，不静默改口径）：唯一键不重建（见 M58）；「冲突保留双方」的可核对形态是本机行保留 + `merge_conflict` 存对端载荷；确定性按 `content_sha256` 判定。
- M61（2026-12-13）：把「快照 → 加密 → 私有仓」接成 `backup sync|pull|remote`；staging `.gitignore` + 提交前索引检查双保险，确保明文库不出本机；远端按设备保留 `keep`（默认 4）份密文；凭据完全交给 git。`verify:m61` 10 项 + 9 项单测通过。同日补入客户端自动同步（关闭 / 5 / 15 / 30 分钟 / 1 小时 / 1 天，链式定时器在桌面主进程），CLI 仍无常驻进程，`--interval` 只写配置。
- M62（2026-12-19）：把分片合并接进 `backup sync` 与桌面自动同步：`syncShards` 负责拉取-合并-导出-加密-推送，导出水位后置到 push 成功之后，每日至少一份全量分片补齐被剪枝的增量缺口，staging 旁文件锁防止并发，push 非 fast-forward 自动 rebase 重试。修复 `importShard` 事件表带入源机自增 `id` 导致跨机碰撞丢行的问题。`test/shard-sync.test.mjs` 5 项 + `test/shard.test.mjs` 回归 + `verify:m62` 9 项通过；`verify:m61` 的 M61-5 改为校验远端提交历史包含 snapshot 提交。
- 遗留：G4 真机演练已完成（`node scripts/restore-drill-offsite.mjs`，2026-12-13，11 项全绿，真实库 mtime 未变、serve 未中断）；**真实 Gitee/GitHub 往返仍未验证**——本机 GitHub 被 hosts 屏蔽、Gitee 凭据未配，传输环节用同机目录拷贝模拟，验的是字节不损坏而非网络与配额；`verify:m60` 留到 M60 触发时再建。

### 10.1 G4 演练补记（2026-12-13）

- 链路：只读 `VACUUM INTO` → `backup seal`（一次性口令文件）→ 目录拷贝模拟外送 → `backup verify --expect` → `backup unseal` → 临时 `LENS_HOME` 内 `restore --dry-run` → `restore --apply` → 独立 SQL 复算。
- 结果：11/11 通过；快照 7,004,160 B、信封开销 52 B；逐表计数差异 0；`usage_event` 5,885 行 / 906,038,139 tokens；`credit_event` 64 行 / 554.01；`device_id` 仍为 `local`；真实库 mtime 未变，serve 健康 200；临时目录残留 0。
- 脚本侧修掉两处口径错误（安全策略未放宽、断言未放宽）：暂存快照必须用合规命名；CLI dry-run 返回 `{applied:false, backup, current}` 而非桌面端 `previewOnly/canApply`。
- 详细记录见 `docs/restore-drill.md`「G4 外送通道恢复演练」。

▎ 排期不优化就是堆人日。这张卡的可砍项、门控与缓冲位置都写死了，评审只需回答两件事：G1 过不过、M60 砍不砍。**结论：G1 过，M60 砍；备份 + 合并已闭环。**