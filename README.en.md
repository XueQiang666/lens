<div align="center">

# lens

**Every AI coding client keeps its own usage log. lens puts them in one local ledger.**

See what the request you just made actually cost — tokens, time-to-first-token, output speed — and slice it afterwards by time, source, model, project or session.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/installer-Windows%20x64-lightgrey.svg)](https://github.com/XueQiang666/lens/releases)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-brightgreen.svg)](.nvmrc)

Current release: **0.1.190**

[Download](https://github.com/XueQiang666/lens/releases) · [Docs (Chinese)](docs/README.md) · [Glossary](CONTEXT.md) · [Changelog](CHANGELOG.md)

</div>

![Overview](docs/screenshots/overview.png)

---

## What it does

You switch between WorkBuddy, Qoder, DSH, CodeBuddy, Raccoon, ZCode and friends; each keeps its usage in its own private log. lens does three things:

1. **Read-only collection** — reads the logs, SQLite files and JSONL sessions those clients already write. It never modifies, migrates or uploads them.
2. **One consistent caliber** — tokens, cache, credits and latency stay separate; every number is labelled recorded or estimated; values from different sources are never blindly summed.
3. **Local presentation** — an Electron app with 11 views, an always-on-top floating card, and a read-only MCP server so the agent inside your editor can query its own usage.

All data stays in `~/.lens/lens.db` on your machine. No account, no cloud.

## Screens

Three groups: Observe (overview / time / recap / project archive), Analyze (distribution / cost / billing / credits / quality), Pipeline (collectors / live). Filters apply immediately; clicking a row drills down to individual requests.

<table>
<tr>
<td width="50%"><img src="docs/screenshots/time.png" alt="Time"></td>
<td width="50%"><img src="docs/screenshots/distribution.png" alt="Distribution"></td>
</tr>
<tr>
<td align="center"><sub>Time — daily trend, breakdown table, heatmap</sub></td>
<td align="center"><sub>Distribution — by editor, model, role or project</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/cost.png" alt="Cost"></td>
<td width="50%"><img src="docs/screenshots/credits.png" alt="Credits"></td>
</tr>
<tr>
<td align="center"><sub>Cost — estimated from a local price table; unpriced models listed separately</sub></td>
<td align="center"><sub>Credits — real per-unit ledgers, never converted to money</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/collectors.png" alt="Collectors"></td>
<td width="50%"><img src="docs/screenshots/quality.png" alt="Quality"></td>
</tr>
<tr>
<td align="center"><sub>Collectors — health, increments and last event per source</sub></td>
<td align="center"><sub>Quality — status × editor matrix, truncation and error attribution</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/projects.png" alt="Projects"></td>
<td width="50%"><img src="docs/screenshots/recap.png" alt="Recap"></td>
</tr>
<tr>
<td align="center"><sub>Project archive — usage, cost, recap and todos in one window</sub></td>
<td align="center"><sub>Recap — structural facts and todo quotes only, no transcript bodies</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/live.png" alt="Live"></td>
</tr>
<tr>
<td colspan="2" align="center"><sub>Live — today's totals and the most recent sessions, refreshed seconds after each request</sub></td>
</tr>
</table>

<p align="center">
<img src="docs/screenshots/float.png" alt="Floating card" width="300">
<br>
<sub>The floating card — always on top, optional click-through, numbers only</sub>
</p>

> Screenshots use synthetic data (invented project names, random token counts). No real user data.

## Supported sources

19 adapters; 17 enabled by default (`fixture` is a synthetic acceptance source, `doubaowork` is opt-in).

| Source | Precision | What it reads |
|---|---|---|
| **WorkBuddy** (CN / intl) | Most complete | `~/.workbuddy/logs/**/*.log`, `~/.workbuddy-ai/logs/**/*.log`; `qua.end` lines carry TTFT, duration and token counts; `credit consumed` lines are joined by `messageId` |
| **ZCode** | Exact | `model_usage` in `~/.zcode/cli/db/db.sqlite`, with first-token time, four token classes, errors and sub-agents |
| **Qoder CN** | Estimated tokens + real credits | Older session JSONL `usage.credits`; 0.5.12+ reads `turn_credits` from the local `main.sqlite` |
| **Qoder Desktop** | Same as above | Session JSONL under `~/.qoder/projects/**` |
| **Raccoon** (office-raccoon) | Exact tokens, approximate timing | Server-side counts in `~/.office-raccoon/agent/sessions/**/session.jsonl`; timing derived from stream chunks |
| **dsh** (DeepSeek Harness) | Most complete | Multi-frame zstd in `~/.dsh/sessions/**/session.v4.jsonl.zstd`; per-request `usage` with cacheRead/cacheWrite |
| **CodeBuddy** | Exact tokens + real credits | Session journals at `~/.codebuddy/projects/<dir>/<session>.jsonl` (layout since 3.10, with `credit` / `ttft` / `duration`); older builds are read from `notifyStepEnd` lines under `%LOCALAPPDATA%\CodeBuddyExtension\Logs\...` — both layouts share one parser and one cursor |
| **MiniMax Code** | Exact | `<data root>/.minimax/v2/sessions/**/messages.jsonl` (every data parent MiniMax recorded is scanned); `input` excludes cache and is folded on ingest |
| **CodeArts** | Exact | `~/.codearts/kernel/sessions/**/history.jsonl`; `prompt_tokens` includes cache, `reasoning_tokens` is a subset of output |
| **Miaoshou** | Exact + request duration | `model_usage` inside `%APPDATA%\catpaw-moon\conversation-appserver-v3\conversation-*.db` |
| **Step Code** | Exact | `~/.stepcode/agent/sessions/**/*.jsonl`; workspace from the session header `cwd` |
| **Claude Code** | Exact tokens | assistant records in `~/.claude/projects/**/*.jsonl`; the per-block records of one `message.id` count once, `isSidechain` lands under the subagent role; no timing anchor, so timing stays unknown |
| **Pi** | Exact | assistant messages plus `usage` / `compaction` / `branch_summary` / nested tool usage in `~/.pi/agent/sessions/**/*.jsonl`; `input` excludes cache and is folded on ingest; workspace from the session header `cwd`; no timing anchor, so timing stays unknown |
| **Pi Desktop** | Exact | per-operation rows in `turns.usage_json` of `~/.pi-desktop/pi.sqlite` (falls back to turn summary columns when operations are absent); running turns wait until they finish; workspace joined through `sessions`/`projects` |
| **Codex** | Exact tokens, approx timing | per-call `token_usage_record` in `~/.codex/sessions/**/rollout-*.jsonl` and `~/.codex/archived_sessions/*.jsonl`; model from `turn_context`, ttft/duration anchored on `task_started`; the cumulative `token_count` form is not ingested |
| **DoubaoWork** | Activity estimate only | Session-level transcript replay estimate; **excluded** from request counts, tokens, credits and billing; off by default |

See [analysis report §6–§7](docs/01-token-usage-analysis.md) and the [glossary](CONTEXT.md) for caliber details. Tokens, credits and money are never summed across sources.

Not supported: Trae (encrypted session store, no usage fields in logs), Qoder intl (no local data here; adapter slot reserved).

## Quick start

### Installer (recommended)

Download `Lens Setup x.y.z.exe` from [Releases](https://github.com/XueQiang666/lens/releases) and launch it from the Start menu. The packaged app ships its own Node runtime.

On first launch it creates the database, starts the resident collector and shows source health in the app.

### From source

Requires **Node.js ≥ 22.16** (24.x recommended; needs built-in `node:sqlite`, `DatabaseSync.isTransaction` and `zlib.zstdDecompressSync`).

```bash
git clone https://github.com/XueQiang666/lens.git
cd lens
npm install                 # Electron and dev tooling only; the collector has zero third-party runtime deps
node src/cli.mjs init       # creates ~/.lens/lens.db
node src/cli.mjs ingest     # one incremental, idempotent pass
```

The UI does not collect data itself — start the resident collector first:

```bash
# terminal 1
node src/cli.mjs serve      # 127.0.0.1:8787 by default

# terminal 2
npm run desktop             # main window + floating card
```

Override the data directory with `LENS_HOME` (PowerShell: `$env:LENS_HOME="..."`).

### CLI only

```bash
node src/cli.mjs report daily --range 7d
node src/cli.mjs report source --range 7d
node src/cli.mjs report latency
node src/cli.mjs recap --days 7
node src/cli.mjs status
```

## Where the data lives, and backups

| Layer | Location | Notes |
|---|---|---|
| **Central database** (single source of truth) | `~/.lens/lens.db` (`LENS_HOME` overrides) | A copy of what was collected; UI, reports and API all read from it. Clearing a client's logs does not lose history |
| Repository | this directory | **Code only**; `*.db`, `data/` and `.lens/` are ignored. A fresh clone starts empty and needs a new collection pass |
| Client sources | each client's own logs and DBs | **Read-only**, touched only during collection |

So: **deleting a source loses nothing; deleting the database loses everything.** `~/.lens/` is the unit to back up.

Back up with a transaction snapshot — **do not copy the main database file**: under WAL, committed data may still live in `lens.db-wal`, and a plain copy yields an empty or torn database.

```bash
npm run backup                                            # into ~/.lens/backups, keeps 7 by default
node src/cli.mjs backup --keep 30
node src/cli.mjs backup --list
node src/cli.mjs backup restore --from <file> --dry-run    # inspect first
node src/cli.mjs backup restore --from <file> --apply      # then apply
```

`--apply` refuses to run while serve is online or the database is locked, keeps a `lens-pre-restore-*` safety snapshot, and re-verifies integrity, event counts and key aggregates. See [docs/restore-drill.md](docs/restore-drill.md).

## Usage MCP

`lens serve` exposes an MCP Streamable HTTP endpoint at `http://127.0.0.1:8787/mcp` (loopback only; validates Host / Origin / Sec-Fetch-Site and requires a per-boot random Bearer token). Two read-only tools: `usage_report` (aggregate by project / model / editor / period) and `usage_query` (drill into individual requests). Both share the same report engine as `/api/report` and the CLI, so the numbers always match.

Wire it through the stdio proxy so the token never lands in a URL, log or export:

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

For Claude Code:

```bash
claude mcp add lens-usage -- lens mcp --port 8787
```

Run `lens serve` first; the token rotates on every restart. Direct `/mcp` connections work too, but the client must read `~/.lens/serve-auth.json` and send `Authorization: Bearer`.

## Hard rules

- **Read-only** — never writes to, migrates or deletes a client's data files.
- **No transcript bodies** — the database stores usage and identifiers only; recaps keep message counts, tool calls, touched files and short todo quotes.
- **No mixed calibers** — `recorded` / `estimated` / `mixed` and `exact` / `approx` / `unknown` are always explicit; estimates never masquerade as billed amounts.
- **Credits stay credits** — vendor credit units are reported per unit, never converted to money or merged with tokens.
- **Zero runtime dependencies** — apart from the MCP SDK, collection and reporting use only Node built-ins.
- **Realtime means "seconds after a request finishes"**, not per-token streaming (that would need network interception).

## Development

```bash
npm test                 # unit tests (1040 today)
npm run gate:fast        # tests + release consistency + main acceptance suites
npm run gate             # full gate
npm run dist             # NSIS installer into dist/
```

Acceptance scripts are named after milestones (`npm run verify:m9`, `verify:m18`, …), each with reproducible evidence. Adapter conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

The project's authoritative documentation is written in Chinese.

| Entry | Contents |
|---|---|
| [docs/README.md](docs/README.md) | Documentation map and authority matrix |
| [CONTEXT.md](CONTEXT.md) | Single source of truth for domain terms |
| [docs/adr/](docs/adr/) | Architecture decision records |
| [docs/01-token-usage-analysis.md](docs/01-token-usage-analysis.md) | Cross-agent token usage analysis |
| [CHANGELOG.md](CHANGELOG.md) | Changelog |

## Contributing

Issues and PRs are welcome — read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) first. For security issues, **do not** open a public issue; follow [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 mio

Third-party components and fonts are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) (ECharts is Apache-2.0; JetBrains Mono and Space Grotesk are OFL-1.1; charts and fonts are bundled locally, never loaded from a CDN).
