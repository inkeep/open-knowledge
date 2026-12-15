# Declaring test inputs (`ROUND_READS` and `READ_SCOPE`)

How file-scanning guards and filesystem-reading tests declare the repository files they read outside static imports, so targeted test selection can follow those dependencies and runtime observed-read checks can verify them where enabled.

## Per-test read declarations (`ROUND_READS`)

A file-scanning guard declares what it reads in a sibling module beside the test: `<stem>.reads.ts` or `<stem>.reads.mjs`, or `<stem>.private.reads.*` beside a `.private.` test so the public tree omits both. That module exports `ROUND_READS`:

```ts
export const ROUND_READS = {
  test: './my-guard.test.ts',
  reads: 'what this guard reads',
  include: ['packages/example/src/**'],
  exclude: ['packages/example/src/**/*.test.ts'],
  roots: ['scripts/helper-loaded-by-path.mjs'],
};
```

- **`test`** (required): path to the guard test, relative to the declaration module and starting with `./` or `../`.
- **`reads`** (required): non-empty summary of what the guard reads.
- **`include` / `exclude`**: globs relative to the OpenKnowledge workspace root. A declaration with no `roots` needs at least one `include` glob.
- **`roots`**: globs relative to the OpenKnowledge workspace root for modules the run loads dynamically by path (such as a spawned script or a module loaded with `createRequire`), not directories the guard scans (`include` covers scanned directories). Derived imports are traced from matched code and JSON files using the nearest `tsconfig.json`'s `paths`; non-JS/TS files such as shell or Python scripts cover only themselves, so files they read need their own entries.

**Authoring rules:**

- **Reuse scan roots:** a guard that walks directories should import its scan roots from its `.reads.*` module so what it scans and what it declares stay one value.
- **Glob syntax** ([`./read-declarations-match.ts`](./read-declarations-match.ts)): exact paths, `*`, `?`, `**`, and non-nested `{a,b}` brace alternation. Do not use negated globs, leading `/`, or `.` / `..` segments.
- **Erasable syntax:** declaration modules are loaded through Node's type stripping, so keep them to erasable TypeScript syntax and explicit import extensions.

**Worked example:** [`./shared-worker-timers.reads.mjs`](./shared-worker-timers.reads.mjs) declares both `roots` (shared timer setups and test-support helpers loaded by path) and `include` (`package.json`, `tsconfig.json`) for `./shared-worker-timers.uncached.test.ts`.

## Bundle guards

A guard that checks a bundle it builds with esbuild declares the bundle's package source roots in `include` / `exclude` (omitting test-only files) and asserts with `undeclaredBundleInputs` from [`./bundle-read-declaration.test-helper.ts`](./bundle-read-declaration.test-helper.ts) that its declaration covers every package file esbuild actually read:

- `undeclaredBundleInputs` evaluates `<dir>/**` and exact path globs in `include` (plus `<dir>/**/*<suffix>` in `exclude`) in the same way as the planner and throws on unsupported glob syntax.
- Inputs outside the package, under `node_modules/`, `<stdin>`, and package-wide `package.json` / `tsconfig.json` are excluded by the helper.
- Pass `inputsFromPackage: true` when the build's `absWorkingDir` is the package directory: esbuild's metafile input paths are then package-relative, and without the option the helper reads them as workspace-root paths, treats them as outside the package and skips them, so the check passes without checking them.

## Package read scopes (`READ_SCOPE`)

A read scope declares filesystem inputs shared by a group of tests inside one workspace package. Place `<name>.read-scope.ts` (or `<name>.read-scope.mjs`) inside the package directory it covers (`within`), exporting `READ_SCOPE` (validated by [`./read-scopes.ts`](./read-scopes.ts)):

```ts
export const READ_SCOPE = {
  within: 'packages/example',
  tests: ['src/**/*.test.ts'],
  except: ['src/other.test.ts'],
  reads: 'the fixture files these tests read',
  include: ['packages/example/fixtures/**'],
  exclude: ['packages/example/fixtures/README.md'],
};
```

- **`within`** (required): workspace-root-relative package directory (no leading `/`, `.`, or `..`). The scope module itself must lie under `within/`.
- **`tests`** (required) and **`except`** (optional): globs relative to the scope module's directory matching the covered tests. Uncached-tier tests (`*.uncached.test.*`) are never matched by a read scope.
- **`reads`** (required): non-empty summary of what the covered tests read.
- **`include`** (required, may be empty) and **`exclude`** (optional): globs relative to the workspace root, all under `within/`.
- **`via`** (optional): non-empty list of exact workspace-root-relative module paths under `within/` (no glob characters).

**Bounding scopes vs. `via` scopes:**

- **Without `via` (bounding scope):** selects every matched test under the scope's directory on the same changes as a `via` scope (below), and **bounds** its runtime reads under `within/`: each file outside `node_modules` that the test reads there, other than the test file and its declaration and scope modules, must be declared, net of `exclude`, by the test's own read declaration (reads derived from its `roots` included) or by any bounding scope that applies to the test. A git-ignored generated file read under `within/` must also be declared in `GENERATED_FILES` in [`./generated-files.ts`](./generated-files.ts) (or the test listed in `except`).
- **With `via` (helper-consumer scope):** selects only matched tests whose module graph reaches one of the named `via` modules when `include` matches a changed file, or a file generated from a changed file ([`./generated-files.ts`](./generated-files.ts)), or when the scope module itself changes, and **imposes no runtime read bound** (`scopeBounds` and `scopeBoundsReadsOf` in `./read-scopes.ts` return `false`). Consumers outside the package's collected test graphs (such as uncached-tier tests, Playwright specs, or other packages) are not covered by the scope.

**Worked example:** [`../packages/sqlite-storage/shipped-local-search.read-scope.ts`](../packages/sqlite-storage/shipped-local-search.read-scope.ts) is a bounding scope declaring the shipped local-search migration journal and SQL files read by three SQLite storage tests.

## Observed-read checking

In a plain public checkout, declaration and scope modules remain present and importable, and automatic observed-read checking is **off**: [`./read-declarations-lookup.ts`](./read-declarations-lookup.ts) drops declaration and scope candidates when its tree probe finds no upstream-only files.

Where observed-read checking is enabled:

- Every Node Vitest project loads [`./read-declarations.ts`](./read-declarations.ts) as a setup file, and `withSharedWorkers` in [`./vitest.base.ts`](./vitest.base.ts) isolates tests that have a matching declaration or bounding scope into their own workers so reads are charged to the test that makes them.
- A checked test can fail on an observed undeclared read whenever it runs, including on a pull request. The observer ([`./read-declarations-observer.ts`](./read-declarations-observer.ts)) records `node:fs`, `fs.promises`, and Node module-loader reads made by the test process and child Node processes it spawns.
- **Observer blind spots authors must still declare explicitly:** reads in the Vitest main process (including global setup), modules loaded through Vitest's module runner via computed `import()`, reads by non-Node tools (`git`, `bash`, `python3`) or native addons, worker threads or child processes that do not inherit the observer's environment variables, metadata-only calls (`stat`, `access`, `exists`, `realpath`, directory listings and directory membership), and module-resolution reads such as `package.json`.
