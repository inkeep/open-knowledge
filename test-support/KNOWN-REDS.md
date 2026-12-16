# Known reds, quarantines and skips

Run `pnpm known-reds` for pins, quarantines and CI-keyed skips, `--all` for the other skips and gates, or `--json` for [the full feed](#the-listing). It scans test files, so a clean listing says nothing about which tests a job executed.

`scripts/known-reds.mjs` holds the scanner and owner list, `scripts/known-reds-allowlist.json` the temporary CI skips. Exit 1 means a violation and 2 means the scan could not run. The uncached guard `scripts/check-known-reds.uncached.test.mjs` applies the same checks.

## A known bug: pin it

Assert the correct behavior inside `expectKnownBug`. Use the observed failure as its signature. Replace the example issue, owner and date with the ones for this bug.

```ts
import { expectKnownBug } from '../../../test-support/known-bug.vitest.test-helper';

test(
  'hiding a file removes its sidebar row',
  {
    tags: ['known-bug'],
    meta: {
      issue: 'https://github.com/inkeep/openknowledge/issues/123',
      owner: 'known-reds',
      until: '2027-01-15',
    },
  },
  async () => {
    await expectKnownBug(/expected \[ 'notes\.md', 'draft\.md' \] to deeply equal/, async () => {
      expect(await sidebarRowNames()).toEqual(['notes.md']);
    });
  },
);
```

The pin passes only on that failure. If the assertion starts passing, the pin fails with “known bug appears fixed”. Any other error propagates.

**The signature** names the wrong outcome itself: the whole received value, or the Playwright call-log line that shows it. An assertion's name or a timeout alone is not enough, because a broken selector would match it too. The guard refuses a signature without at least 4 literal characters in a row, such as `/./`.

**Before you pin**, run the test several times at the revision you pin and state the count in the PR. Pin only the same wrong outcome on every run. Unskip a passing test. A failure that comes and goes is a [flake](#a-flake-quarantine-it).

**The three fields:**
- `issue` is a GitHub issue URL in the `inkeep` organization or a Linear issue URL in its `inkeep` workspace.
- `owner` is one of the owners listed in `scripts/known-reds.mjs`.
- `until` is a `YYYY-MM-DD` date no more than 90 days away.

Missing or malformed fields and dates beyond that horizon fail the check. Pins, quarantines and allowlist entries appear under “Expiring within 14 days”, then “Expired, reported and not failed” and `expired` in the feed. The owner fixes the bug or extends the date and records why on the issue.

**Where the tag and fields go:** in the details at the test's own declaration, written inline, as in the example. For a bug that shows only under a condition, such as on one product variant, write them, still inline, in one branch of a conditional there: `<condition> ? { <the tag, issue, owner and until> } : {}`. `pnpm known-reds` reads a pin or a quarantine only there, and refuses a known-bug or quarantine tag it finds in any other object, such as a named object passed to the test or spread into its details (`details-not-inline`).

**Never use** `test.fails`, `{ fails: true }` or Playwright's `test.fail()`. Each accepts any failure, including one that has nothing to do with the bug.

**Playwright pins** differ in four ways:
- they import `test-support/known-bug.test-helper`;
- they use the tag `'@known-bug'`;
- they carry the three fields as `annotation` entries, `{ type: 'issue' | 'owner' | 'until', description }`;
- they sit in a describe that calls `test.describe.configure({ retries: 0 })`, or, for a pin written as the true branch of `<condition> ? { tag: '@known-bug', annotation: [<issue, owner and until entries>] } : {}`, that runs `if (<condition>) test.describe.configure({ retries: 0 })` with the same condition, so that a retry cannot turn a changed failure into a flaky pass.

**When the bug is fixed,** keep the assertion, remove `expectKnownBug` and the tag, and close the issue.

## A limitation accepted by design

This is not a known red. Assert today's behaviour in an ordinary test whose title says what it is.

## A flake: quarantine it

Outside the uncached tier, declare the test with `.skip`, tag it `quarantine` (`@quarantine` in Playwright), and give it the same `issue`, `owner` and `until` fields. Never pin a flake. The [uncached tier](#a-test-that-cannot-run-here) requires every collected test to execute.

## A test that cannot run here

Outside the uncached tier, use the runner’s conditional skip and say why.
- Vitest supports `test.skipIf(condition)` or `ctx.skip(condition, note)`.
- Playwright uses `test.skip(condition, reason)`.

Never `return` early from a test body on an environment condition, such as the platform, an environment variable or a missing build: the runner reports that as a pass.

A test in the uncached tier (`*.uncached.test.*`) may not skip at all. That tier fails any run in which a collected test did not execute (including a conditional skip, `ctx.skip()`, a leftover `.only`, or a `-t` filter; narrow a run by file instead), and no `--reporter`, `--passWithNoTests`, or `--changed` flag removes the check (`test-support/uncached-tier-floor.ts`). A tier test must execute wherever the tier runs: if its subject is absent from the public mirror, name the file `<name>.private.uncached.test.ts` (dropped by the mirror's `**/*.private.*` exclusion together with its subject); never skip a test, or condition its definition or body (such as defining tests inside an `if`, an `.each` over an empty list beside other tests, or an early `return`), on a presence probe.

A skip in a desktop smoke spec (`packages/desktop/tests/smoke/`) that fires on a gating desktop smoke lane, `desktop-smoke` on macOS or `desktop-windows-terminal` on Windows, turns that lane red unless it is declared:
- A skip that a property of the lane causes, such as its platform, build variant or packaging, is declared by its reason under `laneSkipReasons` for that lane in the monorepo's `config/ok-never-runs-exclusions.json`, in the change that adds the skip. One entry covers every test that gives that reason on that lane.
- A quarantine, as defined above, needs no entry; the lane's skip count shows it as quarantined. The lane checks that the quarantine's `issue`, `owner` and `until` are present in its Playwright report, not what they hold: that is `pnpm known-reds`' to check, where it reads them. No other skip made at the test's own declaration or an enclosing describe's, such as `test.skip(title, fn)`, `test.fixme(title, fn)`, `test.describe.skip`, `test.describe.fixme` or an alias that chooses one of them, is declared by being made there.
- A conditional skip is written as `test.skip(condition, reason)` inside the test or describe, not as an alias that picks a skip at the declaration, such as `const maybe = COND ? test.skip : test`. The lanes check a skip's reason, and an alias's skip, made at the declaration, has none to check, so no declared reason covers it, even when its condition is a property of the lane.
- A test that no CI lane runs is covered by a never-runs exclusion in the same file.
- Whoever rewords or removes a declared reason in a spec updates or removes its entry in the same change: `check:gate-exceptions` fails until they do.
- A skip whose condition can come and go between runs of the lane, such as a missing build output, is not declared: the test has to run there.

Prefer a condition on the missing capability. A CI-keyed skip (`process.env.CI`, `IS_CI` and the like) fails the guard unless `scripts/known-reds-allowlist.json` matches its path and condition and supplies nonblank `issue`, `owner`, `until`, `reason` and `exit` (what removes it). Remove the matching entry with the skip. A stale entry fails. An expired date is reported.

The guard follows a condition through names declared in the same file: a renamed or destructured `process.env`, a destructured `CI`, a constant key, a helper that takes no arguments and whose body is a single return expression, and `isCI` from `ci-info`. Anything else, such as a helper imported from another file, a longer helper body, a rest element or a nested destructuring, is labelled `unknown` and listed under "Gates with a condition the scanner cannot read", where a reviewer has to check it.

## A test not written yet

Use `test.todo('title')` outside the uncached tier.

## The listing

- `pnpm known-reds` lists the pins, quarantines and CI-keyed skips.
- `--all` expands the counts for skip, fixme and todo, environment gates and conditions the scanner cannot read.
- `--json` prints the full feed (`schemaVersion` 4).

  Beyond the listing, it carries:
  - `expired` and `expiringSoon`: each pin, quarantine and allowlist entry past its `until`, or due within 14 days, with its owner and issue. An expired date is never a `violation`.
  - `atoms` on each CI skip and environment gate: the facts its condition reads, following each name to the declaration visible where the gate sits. Each is `{ kind, name, text }`, and `kind` is `platform`, `arch`, `uid`, `env`, `ci`, `fs`, `import`, `runtime` or `unknown`. `runtime` is a resolved read of `process.versions` or `process.release`, which keeps its full name, or of an `os` function with no narrower kind. `unknown` is anything the scanner cannot resolve, such as a helper imported from another file; the receiver and arguments of an unresolved call are still read, so `isTerminalPlatform(process.platform)` yields `unknown` and `platform`, and `process.env.DIR?.trim()` yields `unknown` and `env`.
  - `titles` on every pin and quarantine, and on each other entry scoped to a test or describe: the enclosing describe titles, ending with the entry's own declaration title, so a describe-scoped gate ends with its describe's title. A title that is not a string literal appears as `{ nonLiteral: <source> }`.
