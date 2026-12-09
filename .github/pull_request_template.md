## What this changes

<!-- One paragraph. Link the issue if there is one: "Closes #12". -->

## Caliber and data impact

<!-- Delete the lines that do not apply. This project's whole value is that a
     number means one thing, so a PR that moves a number has to say so. -->

- [ ] No stored schema change.
- [ ] Schema change: migration added as a new file in `src/db/migrations/`,
      previous migrations untouched.
- [ ] Report/aggregation semantics change — say which view or CLI output moves
      and by how much on the sample data.
- [ ] New or changed data source: parser version bumped so existing cursors
      rescan.
- [ ] UI only.

## Checks

- [ ] `npm test` passes locally (paste the tail: `# tests … # pass … # fail 0`).
- [ ] `npm run gate:fast` passes, or the failing item is explained below.
- [ ] New behaviour has a test that fails without the change.
- [ ] No personal absolute paths, real usage numbers, or credentials in code,
      fixtures, docs or commit messages.

## Notes for the reviewer

<!-- Tradeoffs you took, alternatives you rejected and why. -->
