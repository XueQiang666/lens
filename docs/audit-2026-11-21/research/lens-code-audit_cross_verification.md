# lens 审计 · 交叉验证

Route: C（File-only）
Evidence Budget: 通读 src 31 模块 + desktop 10 模块 + pricing/docs/conventions；运行时实验 E1–E19（临时库/合成源）；真实库只读统计 6 组；npm test 基线 1 次。无外部检索（Route C 禁止）。

## 问题地图（question → support → finding → status）

| 问题 | 需要的证据 | 来源 | 发现与限制 | 状态 |
|---|---|---|---|---|
| 增量采集是否丢请求 | 跨块/跨帧复现 | E16/E8 + 代码 | raccoon 跨 chunk 丢失、dsh torn 补全跳过，均复现 | verified |
| badFrames 为何测试失败 | 运行时解压行为 | E19 + Node 版本 | Node 24.15 torn 帧返回空串不抛错 | verified |
| 口径是否被强制 | 入库/计价复现 | E4/E3b + conventions | total 透传、cacheWrite 双计潜伏 | verified |
| 下钻是否漏行 | 合并+下钻复现 | E2 + 真实库 | 3 对键 3004 条受影响 | verified |
| recap 窗口是否正确 | parseRange 复现 | E10 | 14d 落 all | verified |
| 快照跨日是否正确 | 代码路径断言 | E12/E5 | day 固化不滚动 | verified |
| 缓存失效链路是否正确 | data_version 复现 | E7/E6 | 正确（自写不敏感/外部写敏感/参数序无关） | verified |
| 资源规模 | 真实库 dbstat | 只读统计 | ingest_run 25.7MB 占 32% | verified |
| 并发写冲突 | busy_timeout 检索 | grep + 代码 | 无 busy_timeout，机制确证未复现 | verified(medium) |
| 边界防护 | days 复现 | E17/E18 | 非整数/超大未防护 | verified |

## High Confidence（直接代码 + 运行时复现 / 真实库统计）

- F1.1 raccoon 跨 chunk 丢失（E16）
- F1.2 dsh torn 补全跳过（E8）
- F1.3 badFrames 计数失效（E19，npm test 失败根因）
- F2.1 短名合并下钻漏行（E2 + 真实库 3004 条）
- F2.2 cacheWrite 双计潜伏（E3b + 真实库 17 行）
- F2.3 recap 窗口错位（E10）
- F1.6 total 透传/负数（E4/E15，现行数据无影响）
- F3.3 ingest_run 无保留（真实库 219645 行/25.7MB）
- F4.1 快照午夜不滚动（E12 静态断言）
- F4.2 recap days 边界（E17/E18）
- F3.1 采集三处重复（代码比对）
- F2.4 sessions 重复计数（E11）
- F3.4 workbuddy O(n²) 游标（代码 + 241.6KB）

## Medium Confidence（机制确证，未构造复现）

- F3.5 busy_timeout 缺失（grep 全仓无匹配，node:sqlite 默认 0；未做并发写实验）
- F1.4 qoder 读失败无隔离（代码对照确证，未故障注入）
- F3.6 SSE 重连无 Last-Event-ID（代码直读）
- F4.3 idleSkip 重启误判（代码推理，概率低）
- F1.5 zcode 无 rebuild（代码直读，源库重建场景未复现）

## Low Confidence / 未覆盖

- F2.5/F2.6 报表全量拉行性能（静态复杂度，未压测）
- F3.7 isTrustedSenderUrl includes（攻击面极小，语义偏宽）
- F3.8 POST body 内存放大（回环+桥已限，实际风险低）
- verify 脚本内部正确性、test 全量覆盖度、Electron 真窗视觉、打包产物：未审计（见 file_analysis Gaps）

## Conflict Zones

- 无来源冲突（单一仓库证据）。唯一"冲突"是 conventions.md:39 的 total 复算约定与 events.mjs 实际行为不一致——属代码偏离文档，已归 F1.6。
- npm test 失败用例与源码均为已提交状态（git log 确认 test/dsh.test.mjs 最后修改 0166724），非本地未提交改动引入；根因是 Node 运行时行为（E19），非测试写错。

## Validation Updates

- 所有 verified 行均有运行时复现脚本（.box-agent-scratch/audit-e*.mjs）或真实库只读查询支撑，证据绑定到具体文件行号。
- medium 行明确标注"未复现"，不升级为 verified 结论。
- 实时层正确机制（E6/E7/E13/E14）单独记录，避免修复时误伤。