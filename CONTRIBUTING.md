# Contributing to OpenKnowledge

Thanks for helping make OpenKnowledge better! The best way to contribute is a [detailed issue](https://github.com/inkeep/openknowledge/issues/new/choose): tell us what you ran into or what you would like to do, and we will take it from there.

- **Found a bug or have an idea?** [Open an issue](https://github.com/inkeep/openknowledge/issues/new/choose), and see [Write an issue we can build from](#write-an-issue-we-can-build-from) for what helps.
- **Question or setup help?** Ask in [Discord](https://discord.gg/VRKk2EaGHN).
- **Want a translation updated or changed?** Include the language, the current text, and your suggested wording in the issue.

## Why issues come first

Reviewing an outside pull request takes us longer than building the same change from a clear issue. We have to read code written without our context, check it for security problems, and usually rework it to fit the codebase. A good issue skips that: it costs you less time, and we build, test and review the change in our normal process.

## Write an issue we can build from

Use the bug report or feature request form. The issues we can act on fastest:

- **Start with the problem, not the solution.** Say what you were doing, what happened, and why it matters to you.
- **For a bug,** tell us what you did, what you expected and what you saw instead. Then add the fewest steps that show it, ideally in a new brain; how often it happens; whether it worked in an earlier version; your version, platform and install method; and the full error text or logs, pasted as text.
- **For a feature,** describe the situation you are in and what you are trying to get done, how you handle it today, and what you would see if it worked.
- **One problem per issue.** Separate problems are easier to track and fix.
- **Anything else that helps is welcome,** such as code you suspect or your own ideas. None of it is required.

We read every issue, and a clear one gives your request the best chance. When a fix ships, we close your issue, and our release automation usually comments on it with the version it shipped in.

## How credit works

Issue authors are credited on the issue itself, which stays linked to the problem they found. Filing an issue does not require a Contributor License Agreement. Earlier code contributions keep their existing attribution.

## Development setup

Install Node.js 24.24.0, pnpm 12.18.0 via Corepack, and Rust 1.99.0 via [rustup](https://rustup.rs). Native modules also need Python and the build tools for your platform.

- **macOS** requires Xcode Command Line Tools, plus `pkg-config` and `xz` for the desktop package's native rebuild (for example `brew install pkg-config xz`).
- **Linux** requires `make` and a C/C++ compiler. Building RPM packages also requires `rpmbuild` (install the `rpm` package on Debian or Ubuntu).
- **Windows** requires Visual Studio's **Desktop development with C++** workload (MSVC) and [Git for Windows](https://gitforwindows.org). In Visual Studio Installer, add **C++ Spectre-mitigated libraries** from **Individual components** for your installed MSVC toolset and target architecture (for example, `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre` for x64). Rebuilding `node-pty` reports `MSB8040` if the matching libraries are missing. Run the commands below from Git Bash, and set pnpm's script shell to it: run `corepack enable pnpm`, then `pnpm config set --location=global script-shell 'C:/Program Files/Git/bin/bash.exe'`. On Windows on Arm, set `TSRS_BINARY` after installing dependencies and before running checks (see [Toolchain](#toolchain)).

Install dependencies and Playwright Chromium before running checks.

```bash
corepack enable pnpm  # make the pnpm commands below use the packageManager pin
pnpm install
pnpm --filter @inkeep/openknowledge-app exec playwright install --with-deps chromium  # browser for the uncached tier
pnpm run check        # lint, build, typecheck, and tests
```

Run the editor app (http://localhost:5173):

```bash
cd packages/app && pnpm run dev
```

For desktop development, set `OK_CLOUD_ORIGIN` in your shell to the origin of the Cloud server you sign in to, then run `pnpm --dir packages/desktop run dev`. Without a valid origin at build or launch time, the app exits before opening a window.

To package the desktop app, set `OK_CLOUD_ORIGIN` first, as for desktop development: `build:desktop` embeds it, and a package built without it exits at launch unless `OK_CLOUD_ORIGIN` is set when it starts. Each step below runs on the pinned Node.js through `pnpm run` or `pnpm exec`.

From the repository root, build the desktop app's workspace dependencies first. This builds the web app, the bundled CLI and the native addon for your machine.

```bash
pnpm exec turbo run build --filter='@inkeep/open-knowledge-desktop^...'
```

Run the installer command for your operating system from the same directory. Linux and Windows use the architecture of the Node.js process running the build (x64 or arm64). You can omit the CPU flag or pass the matching one, for example `pnpm --dir packages/desktop run build:linux -- --x64` on x64 Linux.

| Host | Command | Output in `packages/desktop/dist-desktop/` |
| --- | --- | --- |
| Linux | `pnpm --dir packages/desktop run build:linux` | One DEB and one RPM |
| Windows (Git Bash) | `pnpm --dir packages/desktop run build:win` | One NSIS installer |

For both Linux architectures, run the dependency build and `build:linux` on an x64 Linux host and again on an arm64 Linux host. Each needs its own native SQLite binding. For a Windows installer for another CPU, run both commands on a Windows machine with that CPU.

Run the docs site:

```bash
cd docs && pnpm run dev
```

See `.env.example` for optional settings (OpenTelemetry, a custom dev port).

### Toolchain

The repo pins **Node.js 24.24.0** in `.node-version` and in `package.json`'s `devEngines.runtime`, and the `packageManager` field selects the exact **pnpm 12** version. `pnpm install` downloads that Node.js into the pnpm store the first time, from the per-platform archives `pnpm-lock.yaml` pins by checksum, so the first install needs network access. After that, every command started through `pnpm run`, `pnpm exec` or a package script runs on it, whichever `node` is on your `PATH`, and `engineStrict` in `pnpm-workspace.yaml` checks the `engines.node` range against it. Keep the two pins equal, and run `pnpm install` after changing them so the commands, and the Turbo cache key the install writes, pick up the new version. The Node.js the server downloads to run `npx` agents is pinned a third time, in `packages/server/src/acp/runtime-pins.ts`: when you change the version, also update the archive filenames and SHA-256 digests there, taking each digest from the release's `SHASUMS256.txt` or from the `integrity` value of the same archive under `node@runtime` in `pnpm-lock.yaml`. The pins are lowercase hex, while a lockfile `integrity` value is `sha256-` followed by base64, so drop the prefix and convert the rest, for example with `node -p "Buffer.from('<base64>', 'base64').toString('hex')"`. `managed-runtime.uncached.test.ts` checks that version against `.node-version` and those digests against the lockfile. Corepack and npm both need a Node.js to provide pnpm, so install the `.node-version` release first with your Node version manager (for example `fnm install`), then run `corepack enable pnpm` once so the `pnpm` commands below use Corepack's shim, or install pnpm 12 with `npm install -g pnpm@12`. The standalone installer from [pnpm.io/installation](https://pnpm.io/installation) needs no Node.js. A pnpm 10 older than 10.34.5 on your `PATH` cannot switch itself to pnpm 12, so upgrade it or use Corepack. For a script you start with `node` directly, select `.node-version` first with your Node version manager, for example `fnm use`.

Rust is pinned to one exact release. `rust-toolchain.toml` at the repo root declares it, and rustup applies it to every `cargo` and `rustc` call inside the repository and installs that release on the first build, so that build needs network access once. Install rustup from [rustup.rs](https://rustup.rs). The native-config package's build script refuses any other compiler: a `RUSTUP_TOOLCHAIN` variable, a `+toolchain` argument, a `rustup override` set on the directory, or a `cargo` or `rustc` earlier on your `PATH` that rustup does not manage (a Homebrew, distribution or Nix install, for example). Its error names the compiler it found and the release the file declares.

TypeScript is pinned twice on purpose. `@typescript/native` is this repo's alias for `typescript@~7.0.2`, the Go compiler that builds and declaration emit run; it owns the `tsc` binary, so `node_modules/.bin/tsc --version` at the root reports 7. The root's own `typescript` stays on `~6.0.3` only to supply tsserver to your editor, because TypeScript 7 ships none. The split means 7.x-only lib typings or an unchecked side-effect import can red a gate your editor calls clean. Open your editor at the repo root, not inside a package, or its language server falls back to a machine-global TypeScript. The typecheck gates run `tsrs` instead of `tsc`: a Rust port of the TypeScript compiler, built from the TypeScript 7.1 beta, with native binaries for macOS, Linux and Windows x64. Each package that runs it declares an exact `tsrs` version, and the guard below checks that pin. On Windows on Arm, `tsrs` has no binary and stops with an error that names its `TSRS_BINARY` setting. Point that setting at the native executable of the TypeScript 7.0.2 Go compiler (tsgo), which `tsrs` then runs with the same arguments. From the repo root, in a Bash-compatible shell:

```bash
export TSRS_BINARY="$(node -p "const p=require('path'),r=require('module').createRequire(require.resolve('@typescript/native/package.json'));p.join(p.dirname(r.resolve('@typescript/typescript-'+process.platform+'-'+process.arch+'/package.json')),'lib',process.platform==='win32'?'tsc.exe':'tsc')")"
```

`turbo.json` passes `TSRS_BINARY` to every task that runs `tsrs` and includes it in those tasks' cache keys, so `pnpm run typecheck` and `pnpm run check` pick it up and never reuse a result from the other compiler. Local checks on that platform then run on TypeScript 7.0.2 instead of 7.1. CI runs the typecheck gate on Linux, with `tsrs`. Packages that run `tsc` declare `"typescript": "~7.0.2"` to stay on the 7.0 release line. Run `node scripts/check-typescript-resolution.mjs` directly to verify the installed versions in a standalone checkout.

The base `tsconfig.json` carries three settings that red a first build. `erasableSyntaxOnly: true` makes constructor parameter properties (`constructor(private foo: string)`) an error; write the assignment out. `verbatimModuleSyntax: true` makes a plain `import { SomeType }` an error; write `import type`. `types: []` turns off automatic `@types/*` inclusion, so a package that uses Node globals lists `"types": ["node"]` in its own `tsconfig.json` and `@types/node` in its own `package.json`.

Patched dependencies (listed under `patchedDependencies` in `pnpm-workspace.yaml`, with the diffs in `patches/`) are authored with pnpm: run `pnpm patch <name>@<version>`, edit the printed temp directory, then `pnpm patch-commit <temp-dir>` to write the patch file and register it. A patch that fails to apply stops the install.

### Spelling-language combobox

The spelling-language picker uses [shadcn Combobox multiple-selection chips](https://ui.shadcn.com/docs/components/radix/combobox#multiple-selection), backed by Base UI because [Radix Primitives does not provide a Combobox primitive](https://github.com/radix-ui/primitives/issues/3549#issuecomment-2895211522). Other controls, including the surrounding Settings dialog, remain Radix. Keep the popup portal inside that dialog's focus boundary and scope Escape interception to the open spelling combobox, not cmdk Settings search. The combobox inherits reduced-motion styling at the primitive level.

With the installed Base UI version, ArrowLeft from the empty search input moves focus onto a chip and closes the popup. Escape then dismisses Settings because no popup remains open. Keep this distinct from Escape in the expanded input, which closes only the popup first.

The four Floating UI overrides in `pnpm-workspace.yaml` satisfy Base UI's direct and transitive dependency floors, rather than the historical Radix dependency freeze. They are shared with Radix positioning and editor suggestion popups. Changes need regression coverage of Settings and CreateProjectDialog, not just the language picker. Use browser tests for keyboard selection and removal, popup-first Escape dismissal, empty search and reduced-motion styling.

New controls take shadcn's Base UI components, and so does any Radix-built control a change edits, wherever Base UI provides the primitive; they sit beside the Radix kit rather than in place of it. The OpenKnowledge Cloud web app is built this way, in `packages/app/src/components/ui/`: its sidebars from `base-sidebar`, `shell-sidebar`, `base-popover`, `base-dropdown-menu`, `base-tooltip`, `base-avatar` and `base-alert-dialog`, its settings pages from `base-field`, `base-select`, `base-switch` and `base-radio-group`, and its dialogs from `base-dialog`. `components.json` stays on the Radix preset, so `shadcn add` offers to overwrite the Radix file of the same name: decline it, because every existing import would change. To add a part, copy it from shadcn's `base-nova` registry into a `base-` file, narrow `className` to a string as the existing files do, and give its popup the reduced-motion triple from precedent #reduced-motion-on-overlays, as the overlay parts `base-popover`, `base-dropdown-menu`, `base-select`, `base-tooltip`, `base-alert-dialog` and `base-dialog` do. Add or update its story beside it (`base-<part>.stories.tsx`), so `pnpm storybook` in `packages/app` shows it in each theme. The settings kit in `packages/app/src/settings/kit/` has stories too: update a kit component's story in the same change as the component, and keep story-only support code beside the stories in a file not named `*.stories.tsx`, as `settings-kit-story.tsx` is. A story's play function is a demo that runs only in Storybook, so behaviour the part owns still needs a `*.browser.test.tsx`. A composite built on one Base UI primitive lives in that primitive's `base-` file, as the segmented and card radio groups live in `base-radio-group`. Same-named parts do not share a contract: Base UI's `AlertDialogAction` is a plain `Button` that does not close the dialog (close it with `AlertDialogCancel` or the dialog's own state), and Base UI parts compose with `render` and `onClick` where Radix parts use `asChild` and `onSelect`. Keep one library's overlay from opening inside the other's.

## Common commands

```bash
pnpm run format       # format (Biome)
pnpm run lint         # lint (oxlint and Biome)
pnpm run typecheck    # TypeScript
pnpm run test         # tests
env VITEST_CHROMIUM_GC_DISK_THRESHOLD_GB=100000 VITEST_CHROMIUM_GC_FORCE=1 pnpm --dir packages/app run test:browser  # app browser suite, separate from check
pnpm run build        # build workspace packages
pnpm run check        # lint + build + typecheck + test (including uncached tests)
pnpm run check:drift:guards  # generated files, tool and CLI contracts, toolchain pins (separate from `check`)
pnpm run knip         # unused files, deps and exports (not part of `check`)
```

`pnpm run check:drift:guards` checks that the Cloud tool snapshot matches the definitions in your checkout, then checks the local tools and CLI contract. To check just the Cloud tool snapshot, run `pnpm --dir packages/server run cloud-contract:check`. Both commands omit compatibility checks against past Cloud releases.

Run a single package's scripts from its directory, e.g. `cd packages/app && pnpm run test`. After you pull a change to `packages/core/openapi/*.v1.json`, first run `pnpm --dir packages/core run generate:openapi-modules` from the repository root. Git ignores the TypeScript modules it writes, so a direct package run would otherwise read the previous API document.

## Code comments

This repo does not use code comments, and `pnpm run lint` enforces that. It inverts the usual open-source norm, so it catches most first-time contributors by surprise. Put the explanation in a name, a type, a test, your commit message, or the PR body instead.

A short allowlist survives: directives a tool parses (`biome-ignore lint/style/noVar: reason`, `@ts-expect-error the fixture is deliberately malformed`, `@vitest-environment jsdom`, `/// <reference types="vite/client" />`, `SPDX-License-Identifier: GPL-3.0-or-later`), JSDoc carrying `@deprecated` (the audit-tag class is empty in this repo and admits nothing), and comments that BEGIN with one of three contract markers: `STOP: a cross-file contract a reader must not break`, `WARN: a sibling that silently drifts if this changes`, or `UPSTREAM(electron/electron#19920): a code shape forced on us from outside this repo`.

If lint stops you, the diagnostic names the class of comment, the fix, and links to [`lint-plugins/no-comments/README.md`](./lint-plugins/no-comments/README.md) for the full policy and allowed forms. Deleting it is usually the right answer.

## Pull requests

We build every change ourselves, from issues. If you have spotted something, the most helpful thing you can do is [open an issue](https://github.com/inkeep/openknowledge/issues/new/choose) describing it.

## License

By contributing, you agree that your work is licensed under the [GNU General Public License v3.0 or later](./LICENSE) (`GPL-3.0-or-later`), the same license as OpenKnowledge.
