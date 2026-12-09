---
name: New data source
about: Add a collector for another agent client
title: '[source] '
labels: needs-triage
assignees: ''
---

## Client

| item | value |
| --- | --- |
| Product name | |
| Vendor / distribution | <!-- e.g. CN build vs international build --> |
| Version observed | |

## Where the data lives

<!-- Absolute path template, e.g. %APPDATA%\Vendor\Product\User Data\...\*.jsonl.
     Use placeholders, never your real home directory. -->

```
%APPDATA%\<Vendor>\<Product>\...
```

## Record shape

<!-- One redacted sample line per record type that carries usage. Replace model
     names, ids and prompts; keep the field names. -->

```jsonl
{ "type": "...", "usage": { "input_tokens": 0, "output_tokens": 0 } }
```

## Caliber

- [ ] Token counts are recorded by the client (exact).
- [ ] Token counts must be estimated (say how).
- [ ] The client also records credits or billing amounts.
- [ ] The client records timing (TTFT / duration).

## Rotation and identity

<!-- Does the client rotate or compact its log? Does a record carry a stable id
     that survives rotation? Both decide whether a rebuild rescan is safe. -->

## Before you open the issue

- [ ] I read `CONTRIBUTING.md` → "Adding a data source" and the seven steps
      listed there.
- [ ] I am willing to open the PR, or I am only reporting the format.
