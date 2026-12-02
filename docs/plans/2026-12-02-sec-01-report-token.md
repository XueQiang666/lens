# SEC-01 评审：`/report` 向公开端点下发主认证 token

- 基线：`60a5669`（0.1.175）
- 关联：`docs/plans/2026-12-02-a16-a17-code-review.md` B.1 / C / E（P1）
- 状态：**已采纳 A**（0.1.176 落地，见 §7）

## 1. 事实链

| 环节 | 位置 | 事实 |
|---|---|---|
| 公开 | `src/realtime/http-router.mjs:43-45` | `isPublicUrl()` 对原始 URL 精确匹配，`/report` 不需要 token |
| 下发 | `src/realtime/handlers/live.mjs:54` | 响应头 `Set-Cookie: lens_auth=<bootToken>; HttpOnly; SameSite=Strict; Max-Age=3600` |
| 接受 | `src/realtime/http-auth.mjs:41` | `requestAuthenticated()` 同时接受 `Authorization: Bearer` 与该 cookie，二者等值 |
| 权限 | `src/realtime/server/routes/index.mjs:24` | cookie 与主 token 同权，可 POST `/api/collectors/interval`（**写配置并落盘**，`handlers/writes.mjs:172-180` → `mutations.setIdleInterval`） |
| 落盘 | `src/realtime/auth-token.mjs:16-19` | 主 token 另存 `<dataDir>/serve-auth.json`，`mode 0600` |

所以：**任何能对 loopback 发起 TCP 连接的一方，都能从一个无需认证的端点领取 1 小时有效的主凭据，并获得写权限。**

## 2. 威胁模型：这条链路真正扩大了什么

关键前提是主 token 本来就在磁盘上（`serve-auth.json`，0600）。因此要按“谁能读文件”与“谁能连 loopback”两个圈层比较：

| 攻击者 | 读 0600 文件 | 连 loopback | 现状 | `/report` 带来的增量 |
|---|---|---|---|---|
| 同一 OS 用户的普通进程 | 可以 | 可以 | 已持有 token | **无**（更省事，但边界没变） |
| 同机其他 OS 用户 | 不可以 | 可以 | 被文件权限挡住 | **被绕过**：拿 cookie 即可读写 |
| 沙箱/低完整性进程、容器内进程（无法读用户目录） | 不可以 | 可以 | 被挡住 | **被绕过** |
| 浏览器扩展（有 `127.0.0.1` host 权限） | 不可以 | 可以 | 被挡住 | **可能被绕过**：`Sec-Fetch-Site` 缺失时 `trustedLoopbackSource` 放行，扩展可读 `Set-Cookie` |
| 普通网页（跨源 fetch / iframe / img） | 不可以 | 可以 | 挡得住 | 挡得住：无 CORS 响应头、`Origin`/`Sec-Fetch-Site` 检查、端口随机 |

`trustedLoopbackSource`（`http-auth.mjs:14-28`）校验 `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`、`Origin` 同源、`Sec-Fetch-Site !== cross-site`。这挡住了 DNS rebinding 与浏览器跨站读取，但**挡不住非浏览器客户端**——它们可以任意设置 `Host`。同理，端口随机（`listen(0)`）只是提高门槛，本机端口扫描成本极低。

补充事实：`Max-Age=3600` 只约束浏览器侧；服务端没有会话表，cookie 值就是 token 本身，无法单独吊销，进程重启才失效（`D35 a restarted server invalidates the previous boot token`）。

**结论：不是“公网可利用”，而是“本机信任边界从「同一 OS 用户的文件读权限」退化为「能连 loopback」”。** 对单用户桌面机影响有限；对共享开发机、多用户机器、以及带 `127.0.0.1` 权限的浏览器扩展是真实缺口。

## 3. 为什么会有这个设计

报表页 `src/realtime/report-page.mjs` 是服务端渲染的独立页面，浏览器里没有任何途径拿到 Bearer token，所以只能靠 `Set-Cookie` 给同源后续请求（`/api/report`、`/api/collectors`、`/api/perf`）带上凭据。这个诉求成立，问题在于**发的是主 token**。

页面当前会发的请求（`report-page.mjs:212-230`）：

- 读：`GET /api/collectors`、`/api/perf`、`/api/report`×4
- 写：`POST /api/collectors/interval`（改空闲采集间隔，**写配置**）

即：报表页其实只需要“读 + 一个运维旋钮”，却拿到了全套写权限。

## 4. 方案

### A（推荐）报表页发独立只读凭据

- 每个 boot 生成 `reportToken = randomBytes(32)`，只存在内存，**永不等于主 token**；`/report` 改为 `Set-Cookie: lens_report=…`。
- `credentialScope()` 返回 `master | report | null`；`report` 作用域只放行只读 GET（`/api/report`、`/api/query`、`/api/dimensions`、`/api/collectors`、`/api/perf`、`/snapshot`、`/health`、`/events`）。写接口一律 `403 insufficient_scope`。
- 报表页移除“空闲采集”下拉（`report-page.mjs:88-98, 187-196, 226-234, 271-277`）；该能力仍在桌面端设置页与 CLI。
- 成本：`http-auth` + 路由作用域约 35 行，页面删约 30 行；用例 3-4 条。
- 代价：报表页少一个旋钮；`/report` 仍可匿名打开，但拿到的凭据只能读。
- 残留风险：匿名者仍可读报表数据（当前行为，不在本条范围）。

### B 报表页要求主 token，从 URL fragment 注入

- `/report` 退出公开列表；桌面端用 `#t=<token>` 打开，页面读 fragment 后转 Bearer 并从地址栏抹掉。
- 优点：不新增凭据类型，浏览器不落 cookie。
- 代价：**页面无法手输地址访问**（目前没有桌面入口，等于废掉这个页面）；token 会短暂进入浏览器历史；仍要处理刷新丢失。

### C 接受现状，只补文档与最小缓解

- 在 `SECURITY`/`CONTEXT.md` 写明“loopback 服务按单用户机器信任”，保留 cookie；可选把 `Max-Age` 从 3600 降到 600。
- 零代码风险，但评审结论（B.1 已确认）就变成“已知并接受”，需要明确记录接受人。

## 5. 建议

选 **A**。它把“公开页面”与“主凭据”解耦，代价只是报表页少一个写旋钮；同时顺手让报表页变成真正的只读视图（现在它拿着主 token 改配置，这个组合本身也不该存在）。

若选 A，验证清单：

1. `/report` 的 cookie 名为 `lens_report`，且该值作 Bearer 使用返回 401（不是主 token）。
2. cookie 可 `GET /api/report` / `/api/collectors` / `/api/perf`；`POST /api/collectors/interval`、`/api/alerts/mute`、`/api/prices` 返回 403 `insufficient_scope`。
3. 主 Bearer 仍可写；`/api/*` 未认证仍是 401。
4. 报表页无 `post(` 调用，页面加载不再产生写请求。
5. `D35 report page issues an HttpOnly cookie` 用例改写为断言新语义。

## 6. 待确认

- 报表页是否还有外部使用者（文档、脚本、个人书签）。仓库内没有任何链接或文档指向 `http://127.0.0.1:<port>/report`，若外部也无固定用法，A 的“少一个旋钮”无实际影响。
- 是否需要保留匿名只读（当前是匿名可读 + 可写）。若要求“打开报表也要凭据”，A 之上再加一步即可，但会破坏“浏览器打不开”的现状。

## 7. 落地（0.1.176）

按 A 实施：

| 文件 | 改动 |
|---|---|
| `src/realtime/http-auth.mjs` | 新增 `createReportToken()`；`requestAuthenticated()` 只认 Bearer（不再接受 `lens_auth` cookie）；新增 `credentialScope(req, token, reportToken)` 返回 `master / report / null` |
| `src/realtime/server.mjs` | 每个 boot 生成 `reportToken`（仅内存，不落盘），注入 live handlers 与 router |
| `src/realtime/handlers/live.mjs` | `/report` 改发 `lens_report=<reportToken>`，注释写明只读语义 |
| `src/realtime/http-router.mjs` | 默认鉴权换成 `credentialScope`；`scope === 'report'` 且非 GET → `403 insufficient_scope` |
| `src/realtime/report-page.mjs` | 删除 `post()`、`collector-idle` 下拉及其同步/监听、对应 CSS，`ops-controls` 整块移除；页面不再产生写请求 |

回归：

- `test/stepcode.test.mjs` 新增 `DATA-01 … rotation restores the workspace`（还原旧表达式即红，实测断言在 `cwd` 处失败）。
- `test/server-auth.test.mjs` 的 D35 用例改写：cookie 名 `lens_report`、值 ≠ boot token、读 200、四类写 403 `insufficient_scope`、cookie 当 Bearer 401、boot token 当 cookie 401。
- `test/report-page.test.mjs`：断言页面不含 `id="collector-idle"`、不含 `/api/collectors/interval`、不出现 `method: 'POST'`。

残留（未在 A 内处理）：

- `/report` 仍可匿名打开；匿名者拿到的是只读凭据，但报表数据本身仍对 loopback 可读。若要把“打开页面”也纳入认证，需要一次性 code 换取，属另一张卡。
- boot token 仍以 `0600` 落盘（`serve-auth.json`），供 `lens mcp` 读取；这是既有设计，不在本条范围。

