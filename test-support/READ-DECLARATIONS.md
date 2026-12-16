# Declaring test inputs (`ROUND_READS` and `READ_SCOPE`)

Declare repository reads outside static imports so a change to an input selects the tests that read it. Use `ROUND_READS` for a single guard or `READ_SCOPE` for tests sharing inputs in one package. [Observed-read checking](#observed-read-checking) covers only some reads.

## Per-test read declarations (`ROUND_READS`)

Use `<stem>.reads.ts` or `<stem>.reads.mjs` beside the test. The runtime lookup matches a sibling stem followed by a dot in the test name, then checks `test`. For example, `my-guard.reads.ts` can describe `my-guard.test.ts`. Name the sibling `<stem>.private.reads.*` for a `.private.` test so the public tree omits both. Export `ROUND_READS`.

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
- **`roots`**: workspace-root-relative globs for modules loaded by path, including spawned scripts and `createRequire` targets. Use `include` for scanned directories. Imports from matched code and JSON files follow the nearest `tsconfig.json`’s `paths`. A shell or Python script covers only itself, so declare the files it reads separately.

**Authoring rules:**

- **Reuse scan roots:** a guard that walks directories should import its scan roots from its `.reads.*` module so what it scans and what it declares stay one value.
- **Glob syntax** ([`./read-declarations-match.ts`](./read-declarations-match.ts)): exact paths, `*`, `?`, `**`, and non-nested `{a,b}` brace alternation. Do not use negated globs, leading `/`, or `.` / `..` segments.
- **Erasable syntax:** declaration modules are loaded through Node's type stripping, so keep them to erasable TypeScript syntax and explicit import extensions.

**Worked example:** [`./shared-worker-timers.reads.mjs`](./shared-worker-timers.reads.mjs) declares both `roots` (shared timer setups and test-support helpers loaded by path) and `include` (`package.json`, `tsconfig.json`) for `./shared-worker-timers.uncached.test.ts`.

## Bundle guards

For an esbuild guard, declare package sources in `include` and omit test-only files with `exclude`. Assert that [`undeclaredBundleInputs`](./bundle-read-declaration.test-helper.ts) returns no missing inputs.

- Use exact paths or `<dir>/**`. Only `exclude` also accepts `<dir>/**/*<suffix>`. Unsupported globs throw.
- The helper ignores paths outside the package, its `node_modules/`, `<stdin>` and package-wide `package.json` and `tsconfig.json`. Namespaced inputs count as undeclared unless their namespace is listed in `inertNamespaces`.
- Set `inputsFromPackage: true` when `absWorkingDir` is the package directory. Otherwise the helper treats package-relative paths as workspace-relative and can skip every input.

## Package read scopes (`READ_SCOPE`)

Export `READ_SCOPE` from `<name>.read-scope.ts` or `<name>.read-scope.mjs` in the package it covers. [`read-scopes.ts`](./read-scopes.ts) validates the declaration.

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
- **`via`** (optional) is a nonempty list of exact workspace-root-relative paths under `within/`. Each must name an existing source module. Globs are invalid.

The scope selects tests when the scope module changes or an input matches after exclusions, including an output [generated from a changed file](./generated-files.ts).

- **Without `via`**, every matching test is selected. Its observed reads under `within/` outside `node_modules` must be covered by its own declaration (including derived `roots` reads) or any applicable bounding scope, after exclusions. The test itself and its declaration and bounding scope modules are exempt. Also register git-ignored generated inputs in `GENERATED_FILES` in [`generated-files.ts`](./generated-files.ts), or list the test in `except`.
- **With `via`**, only matching tests whose module graphs reach a listed module are selected. This scope adds no runtime read bound. It cannot cover consumers outside the package’s collected test graphs, such as uncached-tier tests, Playwright specs or tests in another package.

**Worked example:** [`../packages/sqlite-storage/shipped-local-search.read-scope.ts`](../packages/sqlite-storage/shipped-local-search.read-scope.ts) is a bounding scope declaring the shipped local-search migration journal and SQL files read by three SQLite storage tests.

## Observed-read checking

In a plain public checkout the remaining modules are importable but automatic checking is off. [`read-declarations-lookup.ts`](./read-declarations-lookup.ts) ignores candidates when its tree probe finds no upstream-only files.

Where observed-read checking is enabled:

- Every Node Vitest project loads [`./read-declarations.ts`](./read-declarations.ts) as a setup file, and `withSharedWorkers` in [`./vitest.base.ts`](./vitest.base.ts) isolates tests that have a matching declaration or bounding scope into their own workers so reads are charged to the test that makes them.
- A checked test can fail on an observed undeclared read whenever it runs, including on a pull request. The observer ([`./read-declarations-observer.ts`](./read-declarations-observer.ts)) records `node:fs`, `fs.promises`, and Node module-loader reads made by the test process and child Node processes it spawns.
- **Observer blind spots authors must still declare explicitly:** reads in the Vitest main process (including global setup), modules loaded through Vitest's module runner via computed `import()`, reads by non-Node tools (`git`, `bash`, `python3`) or native addons, worker threads or child processes that do not inherit the observer's environment variables, metadata-only calls (`stat`, `access`, `exists`, `realpath`, directory listings and directory membership), and module-resolution reads such as `package.json`.
