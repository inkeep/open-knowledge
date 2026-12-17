# native-config packaged-load smoke — runbook

**Purpose.** Verify that the prebuilt `native-config` (`toml_edit`) addon loads and round-trips from the built CLI and the CLI bundled in the packaged macOS `.app`/`.dmg`. Check the app's own native writer through live registration.

**What is committable + automated vs. deferred.**

| Check | Fidelity | Where |
|---|---|---|
| Driver maps `.dmg`/`.app`/directory inputs and exit codes | Unit tests with injected dependencies | `packages/desktop/tests/unit/verify-native-config-driver.test.mjs` |
| Built CLI addon loads and round-trips (parse / upsert / symlink) | Real addon under Node | Step 1 and the built-bundle case in the same test file |
| Required packaged native files are present | Build-time check of packaged paths | `afterPack` calls `packages/desktop/scripts/assert-packaged-bundle.mjs` |
| Packaged CLI addon loads and round-trips | Real addon under Node from a built artifact | Step 2 |
| Live Electron main process registers OpenKnowledge in an existing Codex config | Packaged app with Codex installed | Step 3 |

---

## Step 1 — Pre-package (creds-free, runs in CI)

```bash
pnpm build                                       # turbo builds native-config -> cli; copies into dist/native
node scripts/verify-native-config-in-packaged-dmg.mjs packages/cli/dist
# Expect: "verify-native-config: OK — backend=native nativeDir=.../dist/native durationMs=N" and exit 0
```

`verify-native-config-driver.test.mjs` runs the same load when `packages/cli/dist/native/index.js` exists and skips that case when the loader is absent. Run the built-CLI smoke above to check presence and loadability together.

The driver exits with one of these codes.

- `0` means the addon loaded and passed the round-trip probes.
- `1` means the addon failed to load or round-trip, or the driver hit an error such as a failed DMG mount. Read stderr for the cause.
- `2` means invalid invocation arguments.
- `3` means the driver found no bundled `dist/native/index.js` loader.

---

## Step 2 — Packaged artifact (a built `.app` or `.dmg`)

After an unsigned or signed build, point the driver at the artifact:

```bash
pnpm --dir packages/desktop run build:mac:unsigned
node scripts/verify-native-config-in-packaged-dmg.mjs \
  packages/desktop/dist-desktop/OpenKnowledge-arm64.dmg
# Expect: "verify-native-config: OK — backend=native ..." and exit 0
```

For a DMG, the driver mounts it read-only, copies the first `.app`, and detaches. The driver loads `Contents/Resources/cli/dist/native/index.js` under Node for either input. For exit `3`, check the CLI build output and electron-builder's `extraResources` mapping for `cli/dist`.

The afterPack guard checks the required loaders and target `.node` files in the packaged Resources tree, including the bundled CLI and the unpacked library used by Electron main.

---

## Step 3 — In-Electron-process confirmation (quick check on any built `.app`; Codex round-trip deferred to signed-DMG QA)

The Node-load checks above do not exercise the Electron main process's own resolution path. To confirm the addon loads in-process inside the packaged app:

1. Launch the packaged app from `/Applications/`.
2. Open **Settings → Agent connections**.
3. Register OpenKnowledge in a test Codex `~/.codex/config.toml` containing a comment and a 64-bit integer. Confirm that registration adds the MCP entry and preserves the comment and the integer's exact value. The JS fallback declines edits to nonblank TOML with `no-native-writer`. If you see that reason, investigate the main process's loader and `.node` under `app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/native/`.

A quick probe loads the packaged library copy in the Electron binary's Node mode. The expected output is `native`. Output of `undefined` means the library did not select the native backend in that probe. An import or process failure has its own diagnostic. Use the registration above to exercise the live main process.

```bash
R="/Applications/OpenKnowledge.app/Contents/Resources"
ELECTRON_RUN_AS_NODE=1 "$R/../MacOS/OpenKnowledge" -e "import('$R/app.asar/node_modules/@inkeep/openknowledge/dist/index.mjs').then((m) => console.log(m.getNativeTomlMcpEditor()?.backend))"
# Expect: native
```

Run the live Codex round-trip during signed-DMG release QA.

---

## Related

- [`scripts/verify-native-config-in-packaged-dmg.mjs`](../../../../scripts/verify-native-config-in-packaged-dmg.mjs) — the driver.
- [`packages/desktop/tests/unit/electron-builder-cli-native-deps.test.ts`](../unit/electron-builder-cli-native-deps.test.ts) — asserts the bundle + per-package copies ship.
