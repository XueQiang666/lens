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
