# Architectural Precedents

The rules OpenKnowledge code cites as `precedent #<name>`, or as `precedent #<name>(<sub-rule>)` for one sub-rule, one line each. The comment lint checks every citation against this list.

## Convention & discipline

- `typed-transaction-origins`: Typed transaction origins.
- `shared-computation-per-surface-rendering`: Shared computation, per-surface rendering.
- `contract-first-mcp-tools`: Contract-first MCP tools.
- `remove-broken-capabilities`: Remove broken capabilities rather than shipping them.
- `identity-apart-from-session`: Separate long-lived identity from short-lived session concerns.

## CRDT bridge & schema

- `schema-is-add-only`: Schema is add-only forever.
- `opaque-content-bearing-nodes`: Opaque-but-content-bearing nodes for Y.Item identity.
- `minimal-crdt-mutation-in-bridges`: Minimize CRDT mutation in sync bridges. Sub-rules: `unchanged-content-keeps-items`, `diff3-dmp-merge`, `origin-aware-reconciliation`.
- `bridge-invariants-enforced`: Bridge invariants are auto-enforced and property-verified. Sub-rules: `watchers-enforce-invariants`, `settlement-based-propagation`, `races-tested-by-ordering`, `examples-are-a-floor`.
- `single-writer-cross-crdt-sync`: Cross-CRDT sync is single-writer, server-side.
- `direct-dispatch-for-nested-editors`: Direct PM dispatch for nested editors.
- `ytext-is-truth`: Y.Text-is-truth contract: Y.Text holds user-intended source-form bytes; XmlFragment derives via `parse(ytext)`.

## Markdown pipeline

- `idempotent-micromark-attachers`: Idempotent micromark-extension attachers.
- `phase-ordered-visitors`: Phase-ordered visitor dispatchers when passes consume each other's output.
- `byte-equivalence-validators`: Byte-for-byte equivalence validators gate high-risk refactors.

## UI / React patterns

- `activity-suspense-use-promise`: Hybrid Activity + Suspense + `use(promise)` for subscription-source async primitives. Sub-rules: `subscribe-once-boundary`, `warm-activity-cold-suspense`, `bounded-activity-mounts`, `module-promise-cache`, `error-boundary-pairing`, `deferred-navigation`.
- `mdast-canonical-clipboard`: Clipboard pipeline is mdast-canonical with per-view hook mechanisms. Sub-rules: `mdast-hub`, `wysiwyg-clipboard-hooks`, `source-dom-event-handlers`, `custom-nodes-as-mdast-types`, `vendor-cleanup-plugins`, `live-dom-walker`.
- `no-hidden-content`: All user content visible and editable (no hidden content).

## Testing, tooling, infra

- `e2e-test-conventions`: E2E test infrastructure conventions. Sub-rules: `condition-based-waits`, `dev-gated-test-hooks`, `data-state-attributes`, `helpers-barrel`, `ci-artifacts-on-failure`, `clock-after-sync`, `one-selector-per-banned-pattern`, `control-or-meta`, `insert-text-for-seeding`, `wait-for-function-options`.
- `socket-errors-caught-at-boundary`: Async socket errors on closing sockets are caught at the boundary, not pre-filtered in userspace.

## Actor identity & attribution

- `per-session-actor-identity`: Per-session actor identity at the CRDT origin layer. Sub-rules: `identity-at-entry`, `frozen-session-origin`, `transact-with-session-origin`, `principal-from-server`.
- `classified-writer-ids`: Classified writer IDs. Sub-rules: `writer-id-taxonomy`.

## Perf + V2 editor architecture

- `perf-instrumentation-first-class`: Perf instrumentation as first-class.
- `editor-cache-and-chunked-render`: V2 editor cache + InteractionLayer + cv-auto block-chunked render. Sub-rules: `editor-cache-reparent`, `size-aware-cache-gate`, `interaction-layer`, `mark-identity-plugin-state`, `no-disk-reads-in-fallbacks`, `hidden-mode-toggle`, `provider-prewarm`, `chip-orchestration`, `block-chunked-render`.

## Selection & chrome architecture

- `selection-as-plugin-state`: Selection state as typed PM PluginState.
- `data-attributes-over-classnames`: `data-*` attributes over className toggling for composable states in React-rendered NodeViews.
- `component-type-css-tokens`: CSS custom-property tokens scoped via `[data-component-type]` for per-block-type theming.
- `innermost-wins-chrome`: Innermost-wins visible chrome, ancestor propagation via state (not `:has()`).
- `floating-ui-positioning`: Floating UI is the canonical positioning primitive for selection-anchored overlays.
- `a11y-in-selection-plugin`: A11y codified in the selection plugin, not retrofitted per-block.
- `asset-clicks-via-interaction-layer`: Editor asset clicks go through the InteractionLayer, never a ProseMirror click handler.

## API surface discipline

- `problem-details-on-api-errors`: HTTP `/api` routes emit RFC 9457 problem details on errors and a flat success body keyed by HTTP status. Sub-rules: `error-response-only`, `closed-enum-urn`, `flat-success-body`, `validate-request-bodies`, `exhaustive-closed-enums`, `two-step-parse`, `telemetry`, `separate-urn-and-ipc-vocabularies`, `log-ipc-error`.

## Cross-process state mirroring

- `window-creation-state`: Main-process state the OS reads at window creation: show-gate dual signal and build-time token resolution. Sub-rules: `show-gate`, `build-time-tokens`.

## Connection-admission stacking

- `connection-admission-order`: Connection admission is one ordered check: local hosts consult the removal cache first, Cloud checks the claimed document ID.

## Custom lint enforcement

- `lint-rules-are-oxlint-plugins`: Custom lint enforcement is oxlint JS-plugin rules.

## Tier-3 React-runtime test substrate

- `no-new-jsdom-tests`: Tier-3 jsdom tests are retired; existing ones run in a dedicated Vitest project, never a global preload. Sub-rules: `filename-contract`, `layer-scope`, `invocation-contract`, `throw-injection`, `tiptap-mount-caveats`, `common-pitfalls`.

## Editor DOM-tree exclusivity + delete-then-recreate coordination

- `view-dom-exclusivity`: TipTap `view.dom` DOM-tree exclusivity is a load-bearing OK invariant. Sub-rules: `per-activity-portal-target`, `parking-nodes`, `delete-then-recreate`, `forced-unload`.

## JSX selection UX corrections

- `uniform-selection-halo-inset`: `--selection-halo-inset` is uniform across substrates; per-substrate inset overrides are precluded.
- `key-absence-for-required-props`: Customer-facing JSX descriptors with required string props key off key-absence, not empty-string, to surface the missing-decision state.
- `structural-keyboard-contract`: Block-level keyboard contract is structural, not mode-based; `KeyboardNav` is the canonical home.

## Electron host chrome safe area

- `titlebar-reserve-for-overlays`: In-window full-viewport overlays must reserve the macOS traffic-light footprint via `--ok-titlebar-reserve-left`.

## Project locality for LLM-functional resources

- `project-local-llm-resources`: Project locality for LLM-functional + reproducibility-sensitive resources. Sub-rules: `functional-dependency`, `clone-test`.
- `reduced-motion-on-overlays`: Every overlay primitive carries the reduced-motion opt-in on its own popup, the kit's only divergence from shadcn's upstream motion, and new or touched controls use the Base UI kit.

## Category-aware overlay placement — generic dialogs center, command/search palettes top-anchor

- `overlay-placement-by-category`: Overlay placement is category-aware: generic dialogs center from the dialog base, and the command palette's top anchor is an inline className on its category primitive (`CommandDialog`), the shape shadcn upstream uses.

## Structural lifecycle gates on mutating write spines

- `lifecycle-refusal-on-writes`: Lifecycle-state refusal on mutating write spines is structural, expressed via a single typed-throw class + a single HTTP-response helper.

## Content scope predicate symmetry

- `content-filter-decides-scope`: `ContentFilter` is the single source of truth for whether a path is in OK content scope; walkers may not augment it with local admission rules.

## Canonical link contract

- `internal-link-forms`: OK has two valid internal-link forms — relative (`./sibling.md`, `../folder/doc.md`) and root-absolute (`/folder/doc.md`, leading slash = content root) — and the substrate VALIDATES every outbound link at write time so a broken hybrid never ships silently.

## Per-write-path fidelity bar

- `fidelity-bar-at-intake`: Every write surface declares its fidelity bar at the intake layer — byte-sacred or construct-canonical — never inside the serializer.

## One-transaction menu insertions

- `one-transaction-menu-insert`: A menu that deletes its trigger range and then inserts content MUST land both in one transaction; the menu item contributes steps, never a dispatch of its own.

## Project and account scoping for renderer storage names

- `scoped-storage-names`: Client storage names carry a scope or an app-wide reason, and a person's Cloud data also carries the account.

## Native-handoff transport carries path and prompt only

- `native-handoff-payload`: A native-handoff deep link carries a short directive prompt and at most a folder or workspace path, never a `file=` attach param or whole-document bytes; the receiving agent reads the document through the OpenKnowledge MCP server.

## JSX prop renames

- `jsx-prop-renames`: Rename a JSX prop by listing its old spelling in the new prop's `legacyNames`; old spellings stay readable.

## Project scope moves as one unit

- `project-scope-as-one-unit`: On the shell (Cloud web and every desktop window) a brain switch happens in place, so per-brain client state moves with the brain as one unit: React state lives under the brain boundary, module state clears itself from a registered reset, and server data is keyed by its scope.

## Settings forms, writes and project actions

- `record-fields-one-write-helper`: A record's own fields save through one write helper, and each write declares once, beside its operation, its read, the reads it makes stale and what its failures mean.
- `settings-forms`: A settings section is a react-hook-form form built from the settings kit, fed from each setting's latest committed value; a switch or select saves at once and a text value saves from its edit dialog.
- `settings-permissions-from-capabilities`: Settings permissions come from the capabilities the server's reads carry, decided for each settings write and mapped action in one access module, never from a role or a separate access request.
- `brain-actions-through-runner`: Every brain action goes through an action runner, and each action declares once, beside its operation, how it is sent, how an unanswered send is confirmed and the reads it makes stale.

## Explicit state machines

- `explicit-state-machines`: A state machine made explicit takes one of two shapes, stepped or derived, and reports every transition through its area's one bounded telemetry helper.

## Keyed writes a client may resend

- `keyed-writes`: A write a client may send again after losing its answer takes an optional `idempotencyKey`, and a new keyed write runs through the brain runtime's one keyed-change engine.
