---
name: Bug report
about: Something is wrong — wrong numbers, a crashed view, or a collector that reports nothing
title: ''
labels: needs-triage
assignees: ''
---

<!--
If this report involves a token, a credential, or data exposure, stop and read
SECURITY.md: those go through GitHub private advisories, not public issues.
-->

## What happened

<!-- One or two sentences. If a number looks wrong, say which number and where
     you saw it (view, card, CLI command). -->

## Expected

<!-- What you expected instead, and why (the source app's own usage page, a
     manual recount, the vendor's console). -->

## How to reproduce

1.
2.
3.

## Environment

| item | value |
| --- | --- |
| Lens version | <!-- desktop: 设置 → 关于; source: `node src/cli.mjs status --json` --> |
| Install form | <!-- NSIS installer / `npm run desktop` from source --> |
| Windows version | <!-- winver --> |
| Node.js (source only) | <!-- `node --version` --> |
| Data sources involved | <!-- qoder / codebuddy / workbuddy / dsh / ... --> |

## Evidence

<!-- Paste the relevant output of `node src/cli.mjs status`, `node src/cli.mjs
     report ... --json`, or a screenshot. Redact your home directory and any
     token. `node src/cli.mjs serve` logs land in %LENS_HOME%\logs. -->
