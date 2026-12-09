# Security policy

## Supported versions

Lens is a local desktop application that is published as a versioned installer
and as source. Security fixes land on the latest `0.1.x` release; older
releases are not patched. The current line is **0.1.x**.

| Version | Supported |
|---|---|
| latest `0.1.x` | ✅ |
| older releases | ❌ |

## Reporting a vulnerability

Please **do not** open a public issue for a security problem.

- Preferred: open a private advisory at
  <https://github.com/XueQiang666/lens/security/advisories/new>.
- Alternative: email <mio@qq.com> with `[lens security]` in the subject.

Include what you can of the following — it shortens triage considerably:

- Lens version (Settings → About, or `lens --version`) and the installer type
  (NSIS install vs. `npm run desktop` from source).
- Operating system and version.
- The affected surface: the local HTTP/SSE server (`lens serve`), the MCP
  endpoint (`/mcp`), the renderer, the CLI, a specific collector adapter, or
  the backup/restore path.
- Reproduction steps, the observed behaviour, and the impact you believe it has.
- Any proof-of-concept, log excerpt or screenshot — **redacted**. Never paste
  real tokens, cookies, database files, or log lines that contain prompt text.

## What to expect

- Acknowledgement within **7 days**.
- An assessment (accepted / needs more info / out of scope) with reasoning.
- For accepted reports: a fix in the next patch release, plus credit in
  `CHANGELOG.md` unless you ask to stay anonymous. Please allow **90 days**
  before public disclosure; we will coordinate an earlier date with you if a
  fix ships sooner.

## Security model and scope

Lens reads usage metadata from other agent clients on the same machine and
stores it in a local SQLite database. The design assumes a **single trusted
local user**; it is not a multi-tenant service.

In scope:

- The local server binding, host/origin/fetch-metadata checks, the per-boot
  Bearer token, and the read-only `/report` credential.
- Authentication and authorization on `/api/*`, `/mcp` and the SSE stream.
- Credential storage for the account features (Windows DPAPI / OS keychain).
- Path handling in collectors and the backup/restore path (traversal, symlink
  escapes, writes outside the intended directory).
- Anything that would let a web page reach the loopback API, or let a renderer
  reach the network directly.
- Leaks of prompt text, conversation bodies or credentials into the central
  database, logs, exports or the MCP responses.
- The installer and auto-start behaviour.

Out of scope:

- Attacks that already require code execution as the local user, or
  administrative access to the machine.
- Anyone with read access to `~/.lens/` reading the database. Protect it with
  filesystem permissions; on Windows `chmod` does not map to NTFS ACLs.
- The accuracy of third-party clients' own usage numbers.
- Vulnerabilities in the agent clients Lens reads from — report those upstream.
- Deliberately running `lens serve` on a non-loopback interface: that is
  documented as unsupported and exposes the API to the network.

## Hardening notes for users

- Keep `realtime.host` at its default (`127.0.0.1`). Do not expose the port.
- The MCP token lives in `~/.lens/serve-auth.json` and rotates on every boot;
  never paste it into a URL, an issue or a shared config.
- Back up with `lens backup` (a consistent snapshot), never by copying
  `lens.db` while WAL mode is active.
- The app ships no telemetry and performs no automatic update check.

---

# 安全策略（中文）

## 支持的版本

只对最新的 `0.1.x` 发布提供安全修复，旧版本不再补丁。

## 报告漏洞

**不要**为安全问题开公开 issue。优先用 GitHub 私密安全公告
（<https://github.com/XueQiang666/lens/security/advisories/new>），或发邮件到
<mio@qq.com>，主题带 `[lens security]`。

请尽量附上：Lens 版本与安装形态、操作系统、受影响的入口（`lens serve` 的
HTTP/SSE、`/mcp`、渲染层、CLI、某个采集适配器、备份恢复）、复现步骤与实际
影响，以及**已脱敏**的证据。真实 token、cookie、数据库文件、含提示词正文的
日志一律不要贴。

## 响应预期

7 天内确认；给出受理/需补充/超范围的判断与理由。受理的问题在下一个补丁版
修复并在 `CHANGELOG.md` 致谢（可要求匿名）。公开披露请留 90 天，修复更早
发布时可与你商定提前。

## 安全模型与范围

设计前提是**单机、单一可信本地用户**，不是多租户服务。范围内：本地服务的
绑定与来源校验、每 boot 轮换的 Bearer token、`/report` 的只读凭据、
`/api/*` 与 `/mcp` 的鉴权、账号凭据存储、采集与备份恢复的路径处理、渲染层
不得直连网络、正文/凭据不得进入中心库或导出、安装器与开机自启行为。范围外：
已需本地用户或管理员权限的攻击、能读 `~/.lens/` 的人直接读库、第三方客户端
自身统计的准确性、第三方客户端自身的漏洞、以及自行把服务绑到非环回地址。
