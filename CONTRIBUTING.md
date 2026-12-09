# Contributing to Lens

Thanks for taking the time to contribute. Lens is a local-first desktop app
that collects token-usage metadata from other agent clients; the bar for a
change is that it keeps the numbers trustworthy and the local data untouched.

This document covers the development loop, the conventions this repository
enforces, and the two things most contributions touch: a new collector adapter
and a new UI view.

## Before you start

- **Bugs and feature requests** → open a GitHub issue. Search first; the issue
  template asks for the version, OS, affected source and repro steps.
- **Security problems** → never a public issue. Follow [SECURITY.md](SECURITY.md).
- **Large changes** (new data source, schema change, new dependency) → open an
  issue to agree on the approach before writing the patch. Lens has a
  deliberately small surface: no web framework, no chart CDN, no runtime
  dependencies beyond the MCP SDK.

## Environment

| Item | Requirement |
|---|---|
| Node.js | **≥ 22.16.0** (24.x recommended). Built-in `node:sqlite` (including `DatabaseSync.isTransaction`) and `zlib.zstdDecompressSync` are required; the dsh source needs zstd. |
| OS | Windows 10/11 x64 is the primary target (installer, tray, autostart, DPAPI). The CLI, collectors and HTTP surface are cross-platform; macOS/Linux are best-effort. |
| npm | Bundled with Node. Used for Electron and electron-builder only. |

```bash
git clone https://github.com/XueQiang666/lens.git
cd lens
npm ci                 # Electron + electron-builder (dev only)
node src/cli.mjs init  # creates ~/.lens/lens.db
npm test               # node:test, no framework
```

Set `LENS_HOME` to keep experiments out of your real `~/.lens`:

```bash
# PowerShell
$env:LENS_HOME="$env:TEMP\lens-dev"; node src/cli.mjs init
```

## Repository layout

| Path | What lives there |
|---|---|
| `src/adapters/` | One collector per client. Read-only, incremental, no writes to the source. |
| `src/store/` | Normalisation, ingest pipeline, cursor/checkpoint bookkeeping. |
| `src/db/` | Schema and append-only migrations (`CURRENT_SCHEMA_VERSION`). |
| `src/report/` | The single reporting engine shared by the CLI, the HTTP API and the UI. |
| `src/realtime/` | Local HTTP + SSE server, auth, ring buffer. |
| `src/mcp/` | Read-only MCP tools (`usage_report`, `usage_query`). |
| `desktop/` | Electron main process and the renderer (vanilla HTML/CSS/JS). |
| `test/` | `node:test` suites, one per module or feature. |
| `scripts/` | `verify:*` acceptance scripts and the release gate. |
| `docs/` | Specs, ADRs, defect ledger, roadmaps. Entry point: `docs/README.md`. |
| `pricing/` | Model price tables used by the cost view. |

## Conventions

These are enforced by review, and several by `npm run gate`:

- **No runtime dependencies.** Everything except `@modelcontextprotocol/sdk`
  must come from the Node standard library. The renderer ships its own chart
  library; nothing loads from a CDN.
- **ES modules only**, `.mjs`, no build step for `src/`.
- **Tests use `node:test` + `node:assert/strict`.** No test framework, no
  mocking library. Use `makeTempHome()` from `test/helpers.mjs` for anything
  that needs a database, and pin clocks explicitly (`clock: () => …`) rather
  than depending on the wall clock.
- **Never hard-code a personal path** in `src/` or `test/`. Fixtures use
  synthetic paths (`D:\\workspace\\demo`), and the acceptance scripts resolve
  the repo root through `scripts/script-paths.mjs`.
- **Assertions carry a message**, especially in the acceptance scripts, so a
  failure names the invariant instead of dumping two objects.
- **The database is append-only.** Never rewrite a migration that has shipped;
  add a new one and bump `CURRENT_SCHEMA_VERSION`.
- **Prompt text never reaches the central database.** Only counts, timings,
  identifiers and quality labels.
- **Commits** are English conventional commits: `fix: …`, `feat: …`,
  `docs: …`, `test: …`, `chore: …`, with the module as the scope when useful
  (`fix(qoder): …`). One logical change per commit.
- **Versioning**: patch bumps only (`0.1.x`), driven by the maintainer. Each
  release adds a `## 0.1.x — YYYY-MM-DD` section to `CHANGELOG.md`.

## Checks before you open a pull request

```bash
npm test              # full unit suite
npm run gate:fast     # release consistency + unit tests + the fast verify:* set
```

`npm run gate` additionally runs the long Electron performance and packaged
matrix checks; it is what CI runs on a release candidate. A pull request should
leave `gate:fast` green.

If you touched the README's release line, the roadmap baselines, the example
config's source list, or the MCP tool surface, run the gate — it cross-checks
all of them:

```bash
node scripts/gate.mjs   # prints a JSON report of every consistency check
```

## Adding a collector adapter

This is the most common contribution. The shape is fixed:

1. Create `src/adapters/<source>.mjs` exporting an adapter via
   `defineAdapter({ id, label, discover, readIncremental, normalize })`.
2. **Read-only.** Open the client's files read-only, never modify them, never
   migrate them. `test/` asserts that source mtimes are unchanged.
3. **Incremental.** Return a `cursor` that lets the next run resume; handle
   rotation, truncation and torn lines (see `src/adapters/file-incremental/`).
4. **Normalise honestly.** Fill `token_quality` / `timing_quality` with
   `recorded` or `estimated` — never present an estimate as billing truth.
   `normalizeEvent` rejects negative counts.
5. Register it in `defaultConfig().sources` (`src/config.mjs`), add it to
   `lens.config.example.json` (the gate compares the two sets), and add a row
   to the README's data-source table.
6. Add `test/<source>.test.mjs` covering: happy path, bad lines, incremental
   tail, rotation, and the field mapping (input/output/cache folding).
7. Prefer a `fixture`-style synthetic source for tests over a snapshot of a
   real client database.

## Adding a UI view

- The renderer is plain HTML/CSS/JS: `desktop/renderer/dashboard.html` plus the
  modules next to it. No bundler, no framework.
- The renderer talks to the local server **only** through the preload bridge
  (`window.lens.api(...)`); it must not open network connections itself. The
  `dns-rebinding` test enforces this.
- Every number on screen must come from the shared report engine, so the UI,
  the CLI and `/api/report` can never disagree.
- Follow the existing visual language (dark theme, sidebar groups, filter bar
  on the left, cards with a reading and a sub-line). Add a screenshot to the
  pull request when the layout changes.

## Docs

`docs/README.md` holds the authority matrix: which document owns which fact.
When code and docs disagree, fix the authoritative entry rather than adding a
third description. The terminology lives in `CONTEXT.md`; decisions live in
`docs/adr/`.

## License

By contributing you agree that your contribution is licensed under the MIT
license (see [LICENSE](LICENSE)).
