# Lens 真实快照恢复演练

- 日期：2026-11-27
- 版本：0.1.125
- 结论：通过。真实中心库快照恢复到临时目标库，完整性、schema、逐表计数、关键聚合与时间上界全部一致；真实中心库未被覆盖。

## 演练方式

使用真实库生成新的 `VACUUM INTO` 快照，再通过生产 CLI 同一套 `restoreBackup` 实现恢复到系统临时目录。临时库与真实库隔离，`dataDir` 也指向临时目录，因此不会读取或阻断真实 serve。

```bash
npm run verify:restore-drill
```

脚本内部步骤：

1. 对真实 `~/.lens/lens.db` 执行事务快照并独立 `integrity_check`。
2. 创建临时 `LENS_HOME` 与临时目标库。
3. 执行 `backup restore --apply`，恢复前自动生成安全快照。
4. 重新打开恢复库，复核 `integrity_check`、schema、逐表计数、`usage_event` / `credit_event` 聚合与最大时间。
5. 删除临时目录；真实备份保留在 `~/.lens/backups`。

## 实测结果

| 项目 | 结果 |
|---|---:|
| 快照文件 | `lens-2026-11-27-065322.db` |
| 快照字节 | 80,019,456 |
| 备份耗时 | 951 ms |
| 恢复与复核耗时 | 1,273 ms |
| `integrity_check` | ok |
| schema | v16 |
| 摘要一致 | true |
| 独立 SQL 复算一致 | true |
| `usage_event` | 89,474 |
| `credit_event` | 324 |
| `activity_session` | 213 |
| `source_state` | 14 |
| `usage_event.total_tokens` | 44,129,230,134 |
| `usage_event.credits` | 29,746.489868886885 |
| `usage_event.max_ts_utc` | `2026-11-26T22:53:11.691Z` |
| `credit_event.credits` | 3,188.29 |
| `credit_event.max_ts_utc` | `2026-11-26T22:11:59.072Z` |

## G4 外送通道恢复演练（2026-12-13）

- 版本：0.1.193 起可复跑（0.1.194/0.1.195 上同样通过），schema v25（含 `device_id` 与 `merge_state` / `merge_conflict`）。
- 结论：**通过**。真实中心库经「快照 → 加密 → 传输拷贝 → 校验 → 解密 → dry-run → apply → 独立复算」全链路恢复成功，11 项检查全绿；未向真实 `~/.lens` 写入任何文件，serve 未中断。
- 方式：`node scripts/restore-drill-offsite.mjs`（可复跑）。只在真实库上做一次只读 `VACUUM INTO`，之后所有读写都在临时目录，退出即清理（本次残留 0 个临时目录）。

```bash
node scripts/restore-drill-offsite.mjs
```

演练步骤（与 README「跨机备份与合并」的操作顺序一致）：

1. 只读连接对 `~/.lens/lens.db` 执行 `VACUUM INTO`，得到独立快照。
2. 用一次性口令文件 `backup seal` 加密，记录明文 SHA-256。
3. 复制到独立的 `download/` 目录模拟外送往返，比较密文 SHA-256 确认字节未变。
4. `backup verify --expect <明文 sha256>` 校验下载到的信封。
5. `backup unseal` 解密，比较与原始快照的 SHA-256。
6. 在临时 `LENS_HOME` 里 `backup restore --dry-run`（期望 `applied:false`、`integrity:ok`、`schemaVersion:25`、`needsMigration:false`）。
7. `backup restore --apply` 应用并复核。
8. 用独立 SQL 逐表计数、`usage_event` / `credit_event` 聚合与最大时间戳对比快照与恢复库。
9. 校验 `device_id` 归属在往返后仍为 `local`。
10. 前后比较真实 `~/.lens/backups` 的快照文件数，并确认恢复目标落在临时 `LENS_HOME` 内——这两条才是「演练没碰真实数据」的可证伪判据。真实库 mtime 只记录不断言：常驻采集器在演练期间照常写库，mtime 变化证明不了任何一方。

### 实测结果

> 下表是**演练时刻**的取样值：真实库持续采集，行数与聚合会随时间增长，复跑得到不同的绝对值属正常；要判定的是一致性（快照与恢复库逐项相等），不是某个固定数字。

| 项目 | 结果 |
|---|---|
| 快照字节 | 7,036,928 |
| 信封字节 / 开销 | 7,036,980 / 52 B |
| 密文传输后 SHA-256 一致 | true |
| 解密后与原始快照 SHA-256 一致 | true |
| dry-run `applied` | false |
| dry-run `integrity` / `schemaVersion` / `needsMigration` | ok / 25 / false |
| apply `verified` | true |
| 逐表计数差异 | 0 张表 |
| 聚合与最大时间一致 | true |
| `device_id` 分布 | `local` = 5,924 |
| 真实 `~/.lens/backups` 快照数（前 → 后） | 11 → 11（演练未往真实备份目录写） |
| 恢复目标位置 | 临时 `LENS_HOME` 内，不在 `~/.lens` 之下 |
| 真实库 mtime | 仅记录；采集器在跑，变化不作为判据 |
| 临时目录残留 | 0 |
| serve 健康 | 200 |

| 表 | 行数 |
|---|---:|
| `usage_event` | 5,924 |
| `credit_event` | 65 |
| `ingest_run` | 1,044 |
| `source_state` | 17 |
| `session` | 45 |
| `alert` | 45 |
| `recap_day` | 22 |
| `recap_session` | 19 |
| `project` | 18 |
| `recap_skill` | 2 |
| `calibration` | 1 |

| 聚合 | 值 |
|---|---|
| `usage_event.total_tokens` | 913,329,519 |
| `usage_event.max_ts_utc` | `2026-12-13T12:53:42.892Z` |
| `credit_event.credits` | 603.86 |
| `credit_event.max_ts_utc` | `2026-12-13T12:42:29.935Z` |

### 演练暴露并修掉的三处问题（都在脚本/文档侧，产品代码未改）

1. 恢复策略只接受 `lens-YYYY-MM-DD-HHmmss.db` / `lens-pre-restore-*.db` 命名，演练最初用了自定义名被 `backup_not_allowed` 拦下。**没有放宽策略**——它是防路径逃逸的安全边界，改的是演练暂存名。
2. 判据最初按桌面端 `previewRestore` 的 `previewOnly/canApply` 写，而 CLI `backup restore --dry-run` 返回的是 `restoreBackup({apply:false})` 的 `{applied:false, backup, current}`。按实际契约修正判据，不放宽断言。
3. 最初把「真实库 mtime 未变」当作判据，这在常驻采集器运行时是错的：采集器照常写库，mtime 变化既不能证明演练写了库、也不能证明没写。改成可证伪的两条——真实 `~/.lens/backups` 快照数前后不变，且恢复目标不在 `~/.lens` 之下；mtime 只作为记录项。

### 仍未覆盖的部分

- 真实 Gitee/GitHub 往返：本机 GitHub 被 hosts 屏蔽，Gitee 远端仓库尚未配置凭据，因此「传输」环节用同机目录拷贝模拟，验证的是**字节级不损坏**，不是网络链路与配额。这一条要等远端配好再补一次，不能算已覆盖。
- 90 天口径下的 80 MB 级快照未在本次重测（本次真实库为 7 MB 级）；体积相关的结论仍沿用 `docs/15` 里的外推标注。

## 人工恢复命令

```bash
# 1. 停掉 Lens serve 与桌面端
# 2. 只检查，不落盘
node src/cli.mjs backup restore --from <snapshot.db> --dry-run

# 3. 确认目标库路径后应用
node src/cli.mjs backup restore --from <snapshot.db> --apply
```

默认目标库由 `--db`、`--config` 或 `LENS_HOME` 决定。`--apply` 在以下情况拒绝执行：Lens serve 在线、目标库被写锁、另一恢复进程持锁、快照损坏、快照 schema 高于当前版本。

## 回滚

`--apply` 在覆盖前自动生成 `lens-pre-restore-YYYY-MM-DD-HHmmss.db`。若恢复后复核失败，实现会尝试用该安全快照回滚；人工回滚时停掉 serve，再以安全快照作为 `--from` 重新执行 `--apply`。不要直接复制带 WAL 的正在使用主库。

## S12 外键迁移演练（2026-11-30）

- 版本：0.1.148，schema v21。
- 方式：对真实中心库使用只读连接执行 `VACUUM INTO`，只在临时副本上运行 v20/v21 迁移；随后在副本上创建临时账号及两张子表记录，删除账号验证级联。
- 结果：真实源库 v19，`account_sync_state` / `account_audit` 各 0 行且孤儿各 0；副本升 v21 时 v21 实删 0/0，`foreign_keys=1`，`foreign_key_check` 返回 0 行；级联删除后两张子表临时记录均为 0；真实源库 mtime 未变。
- 非零删除与回滚由 `test/s12-foreign-keys.test.mjs` 覆盖：合成 v20 旧库两类孤儿各 1 条，迁移各删 1 条并保留合法子行；删除审计触发器中拒绝时整批回滚，schema 保持 v20。
