# kom 退役与记忆迁移（M36，2026-11-22 追加卡）

> 状态：方案定稿（2026-11-22 用户拍板“逐渐退役 kom、转向 lens”，命中 07 卡重启触发器“外部记忆数据批量迁移”；M35 编号已被智能体接入页占用，本卡顺延 M36）。原则：**先立后破**——lens 侧能力先验证，kom 数据全程只读不删，每阶段有 gate 与回滚。本卡只管方案与阶段，开工另候用户令。

## 一、迁移对象盘点（2026-11-22 实测）

- **全局层** `~/.keep-one-memory/`（非 git 仓库，动手前必须整目录备份）：`profile.md`（40 行）、`coding-style.md`（27 行）、`toolchain.md`、`projects.md`、`editors.json`、`local/`、`run/`。
- **项目层** 7 个项目（随各仓库 git 提交）：Jarvis（日志 24 份）、keep-one-memory（7）、lens（6）、LiveThink CN（1）、mingchao-yuetan（7）、novel-selector（21，另有 decisions-archive）、novel-store（6），合计日志 72 份。
- 每项目层标配：INDEX / conventions / decisions / glossary / open-loops(+archive) / log/。

## 二、数据映射

| kom 来源 | scope | kind | project_key | trust | 备注 |
|---|---|---|---|---|---|
| profile.md 内联偏好 | global | preference | 空 | trusted | 逐条拆，一偏好一条 |
| coding-style.md | global | preference | 空 | trusted | 逐条拆 |
| toolchain.md | global | tool | 空 | trusted | 逐条拆 |
| projects.md | project | overview | 各项目键 | trusted | 每项目一条 |
| conventions.md | project | convention | 各项目键 | trusted | 逐条拆 |
| decisions.md（含 archive） | project | decision | 各项目键 | trusted | 逐条拆，保留日期前缀 |
| glossary.md | project | term | 各项目键 | trusted | 逐条拆 |
| INDEX.md 定位段 | project | overview | 各项目键 | trusted | 每项目一条总述 |
| open-loops.md 焦点+下一步 | project | relay | 各项目键 | trusted | pinned，每项目一条接力棒 |
| log/*.md 共 72 份 | — | — | — | — | 默认不迁，冻结只读；LESSON 行脚本抽取为 lesson 条目 |
| batches/ / owners.md / local/ / 归档 | — | — | — | — | 不迁，原样冻结 |

- 统一 tag：`kom-import`（回滚锚点与来源识别），另按条目语义加业务 tags。
- LESSON 抽取：trust=reported（代理归纳非用户原文定稿），tag 另加 `lesson`。

## 三、关键机制（拍板项，代理自行拍板）

1. **接力棒约定替代 kom log/focus**：每项目一条 pinned 记忆（kind=relay，tag=relay），收尾用 `memory_update` 更新正文（焦点+下一步），开场 `memory_context` 因 pinned 优先自然注入。纯约定零新功能；多条 open-loop 独立追踪等真实需求出现再立卡。
2. **导入器 `scripts/kom-import.mjs`**：直调 `src/memory/store.mjs` 的 saveMemory（source=`import`），不经 MCP；markdown 按 `##` 与列表项分节拆条，一事实一条；幂等靠 content_hash 唯一索引（重跑=跳过）；冲突走既有 `conflicted_with` 标记人工处置；默认 `--dry-run` 出清单，`--apply` 才写库。
3. **trust 口径**：知识层 trusted（用户现行约定）；LESSON 抽取 reported。
4. **注入面零改动**：迁移入主后 SessionStart hook `lens memory recall` 自然携带，agents.mjs 不动。

## 四、阶段与 gate

| 阶段 | 内容 | gate | 回滚 |
|---|---|---|---|
| P0 导入器与 dry-run | kom-import.mjs 交付，产出迁移清单（条数/拆分/冲突预览） | 清单人工过目，冲突量级符合预期 | 未写库，无回滚面 |
| P1 知识层导入 | 全局 profile/coding-style/toolchain + lens 项目知识层 | memory_stats 条数对清单；抽查 10 条关键事实（引号规范、卡编号、闸门口径）memory_search 全命中；hook 注入可见 | 按 tag=kom-import 批量归档 |
| P2 接力棒切换（lens 项目试点） | open-loops→pinned relay 条目；AGENTS.md lens 规则块改写收尾约定；本会话起停 kom 写盘 | 一次真实收尾→下次开场 hook 接力到位 | relay 弃用，恢复 kom log |
| P3 其余 6 项目导入 + 编辑器接线 | 七项目知识层批量导入；agents.mjs 三件套（MCP/规则/hook）应用到 claude/codex/qoder（codebuddy/dsh 按既有口径） | 每项目抽查 3 条命中；智能体页健康度与真实名单对账 | 同 P1 |
| P4 kom 退役 | 移除 8 处 AGENTS.md kom 块（全局 1 + 项目 7）；停用 keep-one-memory skill；项目层 .keep-memory 转冻结档案（git 保留）；全局层备份后可删 | 连续 2 个真实会话（不同编辑器）无 kom 正常接力；任何指令不再引用 kom | 还原 kom 块（git/备份） |

- **动手前置备份**：全局层整目录 zip（非 git 仓库，删了就没了）；导前 copy `memory.db`。
- **排期建议**：2026-11-25 起、11-28 收官，合计约 3.5–4.5 人日（导入器 1 人日 + 每阶段 0.5–1）；P3 依赖 M35 智能体页验收。

## 五、风险

| 风险 | 处置 |
|---|---|
| 中文短句检索弱（两字词 trigram 0 命中，07 卡实测） | P1 后跑 eval 报告；低于阈值触发 07 卡“重排策略”重启触发器 |
| 过渡期双写污染 | P2–P4 禁止同一事实 kom log 与 memory_save 双写；导入条目 kom-import tag 识别来源 |
| LESSON 漏检 | 只认“LESSON”标记行，漏检接受——冻结日志仍可 grep，非硬损失 |
| 接力棒断档 | 约定 relay 条目禁 delete 只 update；误归档可 restore |

## 六、明确不做

- 不迁 72 份日志全文（冻结只读，检索靠 LESSON 抽取 + 原文件 grep）。
- 不改 kom 仓库与脚本（kom 停止演进，原样保持可用）。
- 不做 kom↔lens 持续双向同步（一次性单向迁移）。
- 不做跨机同步（07 卡边界不变）。

## 七、落地修订（P0–P2 实施拍板，2026-11-22，用户未否决）

1. **project_key 全链路规范化**（偏离卡上“注入面零改动”的字面）：hook 传来的 `$PWD` / `${ZCODE_PROJECT_DIR}` 是原始路径且各编辑器斜杠风格不一，精确匹配必失配——新增 `src/memory/project-key.mjs`，saveMemory 写入与三处过滤边界（buildMemoryFilter / listMemory / searchHybrid boost）统一归一（Windows 反斜杠先翻正斜杠），存储键与用量域同口径（`d-workspace-lens`）。hook 命令本身未动。
2. **recall 并入全局条目**：带 `--project` 的过滤原语义会排除全局记忆，用户级偏好永远进不了开场注入——`buildRecallContext` 默认 `includeGlobals`（`project_key IS ? OR IS NULL`）；`memory_search` 严格过滤语义不变。单测 `test/memory-project-key.test.mjs`（4 项）。
3. **projects.md / editors.json 不迁**：kom 内部登记（wire 状态、编辑器指针），退役后失效；项目定位信息已由各项目 INDEX 的 overview 条目覆盖。
4. **INDEX 的模块地图与记忆导航节不迁**：模块地图随代码过时（职责可从源码与 git 检索），记忆导航是 kom 文件指针退役即死链；M30 编号等排期事实的权威在 docs/07。
5. **relay 幂等语义**：同文复跑走 content_hash 去重（existing-dupe，跳过）；正文变化时按 title 定位既有 relay 条目走 `updateMemory` 更新，不新建、不制造同名 conflict 标记。
6. **嵌入不自动 drain**：导入只落 `embedding_status=pending`，由常驻 serve 的 worker（5s tick）自动补齐；导入器不对疑似死端点烧 attempts。
7. **LESSON 标题截断规则**：全角冒号/分号/句号截断；半角冒号仅后跟空白才截（`node:sqlite`、URL 不截断）。
8. **实测记录**：dry-run 全量 533 解析 / 527 可写 / 6 组内部重复 / 0 冲突 0 拦截；P1 落库 157 条（global 27 + lens 130，报告 `.keep-memory/local/kom-import-apply.json`）；P2 lens 接力棒 1 条（id=159，pinned）。幂等实证：临时库二跑 174 条全部 existing-dupe、created=0。P1 gate：条数对账 158；抽查 10 条 9 命中 + 1 条属拍板跳过节（M30 事实权威在 docs/07）；hook 注入实证（原始路径过滤 + 全局并入 + relay recall 排名第一）。
9. **双备份**：全局层 `~/.lens/backups/kom-global-backup-20261122.tar.gz`；记忆库 `~/.lens/backups/memory-pre-kom-import-20261122.db`；规则块重应用自动备份 `~/.lens/backups/editor-configs/`。
10. **dsh 三件套补全（0.1.74，P4 收尾时用户实证追加）**：用户提供 dsh 钩子桥插件（dsh-hooks-claude-code 按 configPath 读 Claude 格式 hooks JSON）与原生 MCP client（cordis.patch.yml insert 行、streamable-http）实证——M35“dsh 只保留规则目标”口径就此补全：`dsh-cordis` 文本节切片（钩子桥行 + MCP 行同块管理，正斜杠 POSIX 路径防 YAML 非法转义）+ `dsh-hooks` 独占文件；`lens memory recall` 增 `--hook-format=claude`（hookSpecificOutput 形态，kom boot 同形态实测注入成立）。
11. **P4 漏项补记**：dsh 的 kom 钩子残留（cordis.patch.yml 的 kom-hooks-claude-code insert 行 + 两份 kom-hooks.json）在 P4 盘点时漏网（当时只扫了 AGENTS.md/CLAUDE.md/QWEN.md 指令文件）——本次接线时一并清除（备份 `~/.lens/backups/kom-retire-20261122/dsh-*.bak`）。教训：退役盘点要按“钩子/接线面”扫，不能只扫指令文件。
12. **项目层 .keep-memory 冻结（2026-11-23，用户令）**：目录新增 `FROZEN.md`（冻结声明 + 替代通道表 + 只读规则），`open-loops.md` 顶部加冻结标记；此后 log / open-loops / INDEX 一律停写，记忆、决策与接力棒全走 lens-memory MCP（relay 只 update）。据此收敛 P4 gate 第二条件「任何指令不再引用 kom」：文件内残留的 kom 时代措辞保留原文供追溯，但已声明不生效——执行任何收尾动作前先读这一行，不要顺着旧措辞写盘。触发本次冻结的直接证据：2026-11-23 复审收尾时仍按旧路径写了 open-loops 焦点与当日 log，且与 `memory_save` 构成同事实双写（违反同卡风险表「P2–P4 禁止双写」）。
13. **keep-one-memory skill 停用（2026-11-23，用户令）**：该 skill 由 magpie 投递给 12 个 agent（claude / codebuddy / codex / dsh / kimi / mimocode / pi / qoder / qoder-cn / workbuddy / workbuddy-ai / zcode），源目录 `D:\workspace\keep-one-memory`，入口是 `~/.codebuddy/skills/keep-one-memory` 之类指向 magpie library 的 junction。停用走管理器正规入口、不删链接：`magpie library skill agents keep-one-memory none` → `~/.config/magpie/library.json` 的 `agents` 置空、`applied` 整块消失；实测 `.codebuddy` / `.claude` / `.codex` / `.qoder-cn` / `.zcode` / `.dsh` / `.agents` / `.workbuddy` / `.kimi` / `.mimocode` 下均无残留。源仓库未删未改，库内条目保留（`magpie library skill rm keep-one-memory` 才是连库删除，会进 magpie 备份）。恢复：`magpie library skill agents keep-one-memory <a,b…>`。
14. **AGENTS.md kom 块与钩子清理（2026-11-23，用户令）**：按卡原口径应清 8 处 AGENTS.md，实测只剩 2 处仍带 kom 块——`~/.kimi-code/AGENTS.md` 与 `D:\workspace\new-books\AGENTS.md`；其余 6 处（claude / codex / dsh / zcode / qoder / qoder-cn 的 AGENTS.md）此前已被 lens 规则块覆盖。**真正漏网的是钩子面**（第 11 条教训第二次复现）：复扫配置后发现 7 个文件仍挂 kom 钩子——`~/.codebuddy/settings.json`、`~/.qoder/settings.json`、`~/.qoder-cn/settings.json`、`~/.workbuddy/settings.json`、`~/.workbuddy-ai/settings.json`（均为 SessionStart `kom boot` + SessionEnd `kom capture`）、`~/.kimi-code/config.toml`（同）、`~/.trae-cn/hooks.json`（SessionStart boot）。全部移除；CodeBuddy 只删 kom 组，其 lens recall 组原样保留；6 个 JSON 改后逐个过 `ConvertFrom-Json` 校验。备份 `~/.lens/backups/kom-retire-20261123/*.bak`（9 个文件）。终扫口径：16 个编辑器根下的 AGENTS.md / CLAUDE.md / QWEN.md / settings.json / hooks.json / config.toml / cordis.patch.yml / mcp.json，排除 plugins / skills / cache / storages / artifacts / sessions / user-data → `kom = 0`。生效条件：各编辑器重启（SessionStart 在启动时读取）。

## 八、反向校验：lens 并非在所有维度优于 kom（2026-11-23）

> 起因：迁移完成后用户反问“lens mcp 就一定比 kom 好么”。结论：不是替换关系，是**写面与读面的分工**——lens 在几个维度确实弱于 kom，且两者腐坏方式不同。本节留在卡里，防止后续只讲单边叙事。

| 维度 | lens（memory.db + MCP） | kom（markdown + grep） | 谁更强 |
|---|---|---|---|
| 关键词精确定位 | 混合检索 R@8 91.2%，但词中断形态仅 70%、两字词靠 LIKE 兜底 | grep 子串几乎必然命中，但没有排序与摘要 | **kom**（“我记得那句话”场景） |
| 语义模糊回忆 | 向量腿贡献 +26pp（纯关键词 64.7% → 混合 91.2%） | 需要人先想起关键词 | **lens** |
| 人读与 diff | `memory export` 只出 JSON（`store.mjs:522`），进 git 不可读 | 纯 markdown，天然可读、可 diff、可 review | **kom** |
| 抗腐坏 | 依赖 serve + sqlite + embedding 服务；db 坏了只能靠快照回滚 | 纯文本，服务全挂也能 grep | **kom** |
| 结构化 | kind / scope / trust / tags / pin / 审计 / 去重 / 冲突 | 无 | **lens** |
| 自动注入 | hook recall 按 project 过滤 + token 预算 + pinned relay 保底 | kom boot 同形态注入 | 平 |
| 跨编辑器共享 | 一库 12 客户端读写同一 memory.db | `~/.keep-one-memory` + junction，也是共享 | 平 |
| 备份 | M39 双库定时快照（lens.db + memory.db） | 全局层非 git 仓库，只能整目录 zip | **lens** |
| 维护成本 | worker 自动采集，但 M37 首跑 0 候选，产量未证明 | 靠人手写，不写就腐化（2026-11-23 前 open-loops 堆积数十条过期条目即证据） | 各有各的腐坏 |
| 双轨并存 | 两套路径行为分叉（2026-11-23 复审收尾误按 kom 路径写盘并与 memory_save 双写） | 同上 | 并存时两边都差 |

**退回判据（触发即重新评估，不是永久结论）：**

1. 候选放行率连续 2 周 < 30%，或周产量长期为 0——抽取质量不足以支撑“自动生长”（与 M48 门槛同口径）。
2. 真实查询落空在中高频出现（需真实反馈样本；34 条标注集不构成判据）。
3. serve 无法常驻（权限或机器约束）——注入面与检索面同时失效，退回文件 + grep 更稳。

**补强项（成本低，直接拿回 kom 的优点）：**

- `lens memory export --format md`：按 kind / 项目分组落人读 markdown，周频进 git——把可读与可 diff 拿回来，不恢复手工维护。归 M45 门禁还是单列小卡，待拍板。

**口径：** “退役 kom” 退的是**双轨写入与手工维护**，不是纯文本可读性。lens 若长期没有人读快照，等于用抗腐坏换结构化——这笔交易尚未结清，不应在文档里写成一边倒。
