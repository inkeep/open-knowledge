# The `ok` oxlint rules

Custom lint rules for this workspace. Each rule is a module under `rules/`, composed into the single `ok` plugin by [`index.mjs`](index.mjs) and switched on in [`oxlint.config.ts`](../../oxlint.config.ts) as `ok/<rule-name>`. A rule that only applies to a subset of files carries its globs in [`scope.mjs`](scope.mjs) rather than in config — see [Scope it, if it is not workspace-wide](#3-scope-it-if-it-is-not-workspace-wide) below.

Rules surface as lint diagnostics during `pnpm run lint:oxlint` (i.e. `pnpm lint` and `pnpm check`), which runs with `--max-warnings 0` and so fails on a warning as well as an error, and as inline editor squiggles via the oxc LSP.

One plugin holding every rule is deliberate: oxlint walks the AST once and dispatches every registered visitor, so rules amortize. Measured on this tree, 12 synthetic probe rules added 0.17s and all 24 real rules cost nothing detectable against a no-rule baseline. The GritQL plugins these replaced cost about 3.3s each because every plugin re-traversed.

## Convention

**All custom lint enforcement uses oxlint JS-plugin rules** — [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement). Add a module under `rules/` + a fixture-file test. The fixture-file test is non-negotiable: it preserves the mutation-self-test property by asserting the exact position of every diagnostic, filtered by the rule's own code, on a fixture pairing positive cases with negative cases.

**Rule modules carry no prose comments.** Most are `.mjs` files and a few are `.ts` files, and the [no-comments policy](../no-comments/README.md) applies to both — unlike the `.grit` files they replaced, which sat outside it and carried long rationale headers. That rationale lives here instead, in the rule's section below. When you write a rule, budget for writing its README section in the same change; there is nowhere else for the reasoning to go.

**A rule can be TypeScript.** oxlint loads a `.ts` rule module under the pinned Node, which strips its types, so `index.mjs` imports it by its full `.ts` path. Type it with a type-only import of oxlint's own rule typings, as `no-empty-jsx-expression.ts` does. Its fixture test is then `<rule>.uncached.test.ts`. `pnpm run typecheck:lint-plugins` checks the `.ts` rules and tests with `lint-plugins/ok-rules/tsconfig.json`, and `turbo run typecheck` runs it.

**Diagnostic messages name the fix and link the docs.** Every message has two load-bearing pieces: (a) a noun-phrase or action verb-phrase that names what to do to fix the violation (the fix-noun — readers see this and know the next move without leaving the editor); (b) a trailing `See <docs-URL>` pointing at the rule's section in this README so the message stays self-documenting. Process metadata (decision markers like `D19:`, spec-section refs) does NOT belong in the diagnostic — it rots the same way it rots in source comments. The fixture test asserts both pieces are present (substring match for the fix-noun + URL regex) so the convention survives drift.

## Rules

A scoped rule's section carries an `Included:` line transcribed by hand from its scope entry in `scope.mjs`. Nothing generates or drift-checks the two, so `scope.mjs` is what the linter reads and the line is a copy that can fall behind it. Most scoped sections restate those globs again in their surrounding prose, which is a second copy on top of the first. `require-utf8-multipart-parser` is the one written the other way round on purpose: its prose argues the rationale and leaves the globs to that line alone. That is the intended shape for new sections; converting the remaining ones is deferred rather than forgotten.

### `microcopy-ellipsis`

Flags U+2026 (`…`) in two JSX surfaces:
- **JSX text children** — `<span>Loading…</span>`
- **JSX attribute string values** for `placeholder | label | title | aria-label | description | tooltip`

The codebase reserves `…` for two cases only:
1. **macOS native menu items** (rendered via `Menu.buildFromTemplate` in `packages/desktop/src/main/menu.ts`). Native-OS convention for "opens a new surface" (Apple/Windows/GTK HIG).
2. **Truncation indicators** — where `…` literally means "I cut text here" (graph labels, breadcrumb collapse, search snippets, sha256 prefixes, token-prefix elisions).

The rule does NOT catch:
- Object-literal menu templates (`{ label: 'Settings…' }`) — naturally skipped because they're not JSX, which is correct (Electron menus belong to case #1).
- `…` in plain `.ts` files — naturally skipped because they're not JSX (graph-label-utils, etc. — these are all case #2 truncation utilities).
- `…` in CLI strings (`process.stderr.write('Cloning…')`) — uncaught gap; review discipline covers the small CLI surface.
- `…` in JSX expression-child string literals (`<span>{'Loading…'}</span>`) — uncaught gap; zero occurrences in the codebase today (developers write `<span>Loading…</span>` directly). If a realistic case emerges, add a `jsx_expression` pattern matching `string` literal children rather than retrofit ad-hoc.

Rule: [`lint-plugins/ok-rules/rules/microcopy-ellipsis.mjs`](rules/microcopy-ellipsis.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/microcopy-ellipsis.fixture.tsx`](__fixtures__/microcopy-ellipsis.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/microcopy-ellipsis.uncached.test.mjs`](tests/microcopy-ellipsis.uncached.test.mjs).

### `microcopy-length`

Settings microcopy budgets, from the settings design guidelines: a field description (helper text) is a phrase of at most 10 words with no closing period, and a tooltip holds at most 2 sentences, pointing at the docs ("Learn more") when more detail is needed. The `ok-front-end-dev` skill's settings layout reference (`settings-layout.md`) states the two budgets. Copy lives in the Lingui catalogs, but a length budget cannot be checked there: the catalog does not record whether a message is a label, helper text or body copy. The rule checks it where the role is known, at the surface that renders the copy.

Surfaces and budgets:

- **Field description**: the `description` prop of the settings kit rows (`SettingsRowLabel`, `SettingsReadOnlyRow`, `SettingsViewOnlyRow`, `SettingsFieldRow`, `SettingsChoiceField`, `SettingsSwitchRow`, `SettingsSelectRow`, `SettingsTextEditRow`, `SettingsMeterRow`), `SettingsTextEditRow`'s `fieldDescription`, and the children of `FieldDescription` and of the kit's `SettingsRowDescription`. At most 10 words, and no closing period.
- **Tooltip**: the children of `TooltipContent`. At most 2 sentences.

Each breach is its own diagnostic (too many words, a closing period, too many sentences), reported at the copy with the measured count in the message.

**What it measures.** The rule reads the copy as written in source and measures it as a Lingui message: a string literal, an untagged template literal, a `` t`…` `` or `` msg`…` `` template (including `t` renamed by `const { t: translate } = useLingui()`), `t({ message })`, `msg({ message })`, `` t(msg`…`) ``, `<Trans>` children, the `other` branch of a `plural`, `select` or `selectOrdinal` call and of a `<Plural>` or `<SelectOrdinal>` element, both branches of a conditional, the right side of `&&`, both sides of `||` and `??`, an identifier bound by a same-file `const`, and, one level deep, the `return` values of a same-file function (a function declaration, or a `const` bound to an arrow or function expression) called directly or through such a `const`. Copy returned from a followed function is reported where it is written inside that function, once, however many surfaces call it. A placeholder counts as one word, `#` in a plural branch counts as one word, and elements contribute their text. Words are whitespace-separated tokens holding a letter or digit; sentences end at `.`, `!`, `?` or `…` followed by whitespace or the end, except after `e.g.`, `i.e.`, `etc.` and `vs.`. The measuring lives in [`copy-measure.mjs`](copy-measure.mjs), which takes a message string and knows nothing of the AST, and [`copy-text.mjs`](copy-text.mjs), which turns JSX and Lingui calls into those strings.

The rule does NOT catch:

- copy it cannot read statically: a prop or parameter, an imported constant or function, a member read (such as `row.note`), an object property (such as a `SettingsChoice`'s `description`), or a `let` binding. Unmeasurable copy never fires.
- copy a followed function does not return itself: a `return` inside a callback nested in it, or the result of another call it makes. Functions are followed one level only.
- section-level descriptions (`SettingsSection`, `SettingsSectionLayout`, `SettingsCard`), which are not field descriptions, and labels and titles, which the guidelines budget by judgement rather than by count.
- tooltips written through a `title` attribute or a component other than `TooltipContent`.
- the rest of the microcopy guidance, which needs a reader: whether a field needs a description at all (most fields have none, as the `ok-front-end-dev` skill's settings layout reference says), no duplication, customer-facing terms and context-aware labels.

For copy the rule cannot see, `pnpm run report:long-strings` lists every message in the English catalog over the same budgets, longest first, with the `file:line` of each use. `--words <n>` and `--sentences <n>` change the budgets, `--path <prefix>` keeps the messages used under one directory, given relative to `packages/app` (`--path src/settings`), and `--json` prints them for another tool. A `--path` that no message is used under exits 2 instead of printing an empty report.

Included: `packages/app/src/cloud-web/**/*.tsx`, `packages/app/src/routes/**/*.tsx`, `packages/app/src/settings/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/microcopy-length.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`. That is the Cloud web UI. Its folders are `CLOUD_WEB_UI_FOLDERS` in [`scope.mjs`](scope.mjs), the same list `oxlint.config.ts` builds `CLOUD_WEB_UI_FILES` from for the shadcn rules; the other settings rules below share it, except [`primary-sibling-variant`](#primary-sibling-variant), which covers the whole app.

Rule: [`microcopy-length.mjs`](rules/microcopy-length.mjs). Fixture: [`microcopy-length.fixture.tsx`](__fixtures__/microcopy-length.fixture.tsx). Test: [`microcopy-length.uncached.test.mjs`](tests/microcopy-length.uncached.test.mjs).

### `no-adjacent-primary-buttons`

From the settings design guidelines, as the `ok-front-end-dev` skill's settings layout reference (`settings-layout.md`) states them: there should never be two primary buttons next to each other. Among the children of one JSX element or fragment, the rule flags a primary button whose previous sibling is also a primary button, and reports the second. Whitespace-only text and comment-only braces between them are skipped; any other text, element or expression between them breaks the pair.

A primary button is a `Button`, `DialogAction` or `AlertDialogAction` whose `variant` is missing or the literal `default`. `buttonVariants` defaults to `default`, which is the filled `bg-primary` treatment, and `DialogAction` and `AlertDialogAction` render a `Button` with the variant they are given, so they are primary on the same terms. The fix is to keep one primary action and give the other a variant a button beside a primary takes under [`primary-sibling-variant`](#primary-sibling-variant): `outline-mono` or `ghost-mono`, or `destructive` for a Delete, Remove or Revoke action.

The rule does NOT catch:

- a button whose variant is not a literal (`variant={tone}`), or one that spreads props and sets no variant: the variant is unknown, so it is never counted as primary.
- a primary rendered through an expression, such as `{saving && <Button>…</Button>}` or either branch of a ternary: only a button written directly as a child counts, so two conditional primaries side by side pass.
- primaries that are visually adjacent but sit in different parents (each wrapped in its own element), or are rendered by a child component.
- other components that render a primary button, such as `ConfirmationAction` with `variant="default"`.

Included: `packages/app/src/cloud-web/**/*.tsx`, `packages/app/src/routes/**/*.tsx`, `packages/app/src/settings/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-adjacent-primary-buttons.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`.

Rule: [`no-adjacent-primary-buttons.mjs`](rules/no-adjacent-primary-buttons.mjs). Fixture: [`no-adjacent-primary-buttons.fixture.tsx`](__fixtures__/no-adjacent-primary-buttons.fixture.tsx). Test: [`no-adjacent-primary-buttons.uncached.test.mjs`](tests/no-adjacent-primary-buttons.uncached.test.mjs).

### `primary-sibling-variant`

From the settings design guidelines, as the `ok-front-end-dev` skill's settings layout reference (`settings-layout.md`) states them, held across the whole app, as [`packages/app/DESIGN.md`](../../packages/app/DESIGN.md#buttons-beside-a-primary) states it: a text button beside a primary button takes the primary's monospace capitals, as `outline-mono` or `ghost-mono`, or as `destructive` for a Delete, Remove or Revoke action. Among the buttons one JSX element or fragment renders, the rule flags a text button whose variant is any other literal when a primary button renders beside it, and reports it where its variant is written. A button is primary on the variant test [`no-adjacent-primary-buttons`](#no-adjacent-primary-buttons) uses, but this rule finds more of them than that one does: it also counts a primary rendered through `&&`, a ternary or a same-file component.

A row's buttons are the element's children, read through `&&`, both branches of a ternary, nested fragments, and one level of a component defined in the same file, whose returned button is reported inside that component. The two branches of one ternary never render together, and neither do two returns of one component, so a primary on one side does not count against a text button on the other. An icon-only button, one with an `icon` size or with nothing inside but elements whose names end in `Icon`, is exempt: the `ok-front-end-dev` skill's settings layout reference (`settings-layout.md`) keeps an icon-only action a `ghost` button. A row written inside a `DialogFooter` or `AlertDialogFooter`, at any depth, is exempt, because the footer sets every button inside it in monospace capitals itself. A footer reached under another name, such as a `Surface.Footer` that stands for either one, is read as an ordinary element, so its rows are checked. A row that a same-file component returns is still checked where the component is written, even when a footer renders it: that code does not show the footer, and a monospace variant looks the same inside one.

A row whose primary sets regular type itself, with `normal-case` or `font-sans` in a literal `className`, is exempt too: the agent permission prompts set their primary in regular type on purpose, and the buttons beside it match it. A class name the rule cannot read, such as a template literal with an expression in it or a `cn(...)` call, does not exempt its row.

The type rides on the variant written at the call site, rather than on the `Button` reading its neighbours on the page, so a button looks like the variant its code names, and a row that keeps regular type on purpose says so where it is written.

The rule does NOT catch:

- a row assembled from values rather than written as children: a button kept in a variable or passed in as a prop, as in `{action}{changePlan}`, or rendered through a `render` prop, as in `DialogTrigger render={<Button variant="outline" />}`.
- a button whose variant is not a literal, as in `variant={choosePrimary ? 'default' : 'outline'}`: its variant is unknown, so it is neither counted as a primary nor reported.
- a button inside a component defined in another file, or more than one component deep.
- a button under another name or inside a wrapper, whatever variant its call site sets: only `Button`, `DialogAction` and `AlertDialogAction` count as buttons. A button imported as `Button as BaseButton` is never read, and a same-file wrapper such as `<SessionButton variant="outline">` is followed only to the `Button` inside it, whose `variant={variant}` is not a literal. Nor is a link styled with `buttonVariants(...)` rather than written as a `Button`.
- a text button nested inside another element of the row, such as a `Tooltip` around it: that element's children form a row of their own, which has no primary.
- buttons rendered from a list, as in `items.map(...)`.

Included: `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/primary-sibling-variant.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`.

Rule: [`primary-sibling-variant.mjs`](rules/primary-sibling-variant.mjs). Fixture: [`primary-sibling-variant.fixture.tsx`](__fixtures__/primary-sibling-variant.fixture.tsx). Test: [`primary-sibling-variant.uncached.test.mjs`](tests/primary-sibling-variant.uncached.test.mjs).

### `no-nested-card`

From the settings design guidelines, as the `ok-front-end-dev` skill's settings layout reference (`settings-layout.md`) states them: cards should never be nested inside cards. The rule flags a card element that has a card ancestor in the same file, and reports the inner one. Ancestry runs through props as well as children, so a card passed as `action` to a row inside a card is nested too.

A card is one of:

- `Card`, and the settings kit's bordered containers: `SettingsActionGroup` (`rounded-lg border`), `SettingsCard` (`rounded-xl border`), and `SettingsTable` and `SettingsMembersTable`, whose table sits in a `rounded-lg border` box.
- an intrinsic element whose static `className` holds a `border` token and a `rounded-lg`, `rounded-xl` or `rounded-2xl` token, the hand-rolled card the Cloud settings pages write.

Content inside `DialogContent`, `AlertDialogContent`, `PopoverContent`, `DropdownMenuContent`, `SheetContent`, `SelectContent` or `TooltipContent` renders in a portal, outside the card it is written in, so a card there is not nested.

The rule does NOT catch:

- nesting across components: a card rendered by a component that is itself used inside a card in another file, or in the same file through a component call.
- a hand-rolled card whose classes are not a static string (`cn(...)`, a template with expressions, a variable), or whose border is spelled another way (`border-2`, `ring-1`).
- a bordered chip or divider: `rounded-md border`, `border-b`, `border-dashed` without `border`, and a rounded fill without a border are not cards.

Included: `packages/app/src/cloud-web/**/*.tsx`, `packages/app/src/routes/**/*.tsx`, `packages/app/src/settings/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-nested-card.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`.

Rule: [`no-nested-card.mjs`](rules/no-nested-card.mjs). Fixture: [`no-nested-card.fixture.tsx`](__fixtures__/no-nested-card.fixture.tsx). Test: [`no-nested-card.uncached.test.mjs`](tests/no-nested-card.uncached.test.mjs).

### `destructive-action-variant`

From the settings design guidelines, as the `ok-front-end-dev` skill's settings layout reference (`settings-layout.md`) states them: destructive actions use the destructive variant of the button component. The rule reads an action's visible label and, when it begins with Delete, Remove or Revoke, requires the destructive treatment:

- a `Button`, `DialogAction` or `AlertDialogAction` whose children's first piece of copy begins with one of the verbs must set `variant="destructive"`. A missing variant counts as the primary default.
- a `ConfirmationAction` whose `label` begins with one of the verbs must set `variant="destructive"`.
- a `ConfirmationDialog` or `ConfirmationDialogContent` whose `action` begins with one of the verbs must set `destructive` (it picks the confirm button's variant from that prop).

The label is read with the same extraction as `microcopy-length`, so a `` t`…` `` template, `<Trans>` children, either branch of a conditional and a same-file `const` all count; an icon or spinner before the copy is skipped. "Leave" is deliberately not one of the verbs: Cloud's Leave buttons use `outline-mono`, and the confirmation step after them is the destructive one.

The rule does NOT catch:

- a variant or flag that is not a literal (`variant={tone}`, `destructive={isOwner}`), or a spread that may carry one: the value is unknown, so the element is skipped.
- icon-only buttons, which have no visible label, even with an `aria-label` that names a destructive verb.
- destructive wording beyond the three verbs (Discard, Erase, Clear, Cancel subscription), and labels in another component.

Included: `packages/app/src/cloud-web/**/*.tsx`, `packages/app/src/routes/**/*.tsx`, `packages/app/src/settings/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/destructive-action-variant.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`.

Rule: [`destructive-action-variant.mjs`](rules/destructive-action-variant.mjs). Fixture: [`destructive-action-variant.fixture.tsx`](__fixtures__/destructive-action-variant.fixture.tsx). Test: [`destructive-action-variant.uncached.test.mjs`](tests/destructive-action-variant.uncached.test.mjs).

### `no-inline-settings-text-input`

From the settings design guidelines: a text setting is laid out in two columns, the label and description on the left and the value on the right, with an edit button that opens a dialog holding the input and its Save and Cancel buttons. The `ok-front-end-dev` skill states the dialog edit (`SKILL.md`), and the settings kit implements the row as `SettingsTextEditRow`. The rule flags a text input whose ancestor in the same file is a `SettingsActionRow` or `SettingsActionGroup` (through props as well as children), unless a `Dialog`, `DialogContent`, `AlertDialog` or `AlertDialogContent` sits between them. A popover or other non-dialog overlay is not a boundary: only a dialog gives the edit its Save and Cancel step.

Text inputs are `Input`, `Textarea`, Base UI's `FieldControl` (which renders an `Input`), `InputGroupInput` and `InputGroupTextarea`, unless a literal `type` makes the input something other than a text field (`checkbox`, `radio`, `file`, `hidden`, `range`, `color`, `button`, `submit`, `reset`, `image`).

The rule does NOT catch:

- an input rendered by a component that is itself placed in a settings row, in this file or another.
- a raw `<input>`, which `no-raw-html-interactive-element` already rejects.

Included: `packages/app/src/cloud-web/**/*.tsx`, `packages/app/src/routes/**/*.tsx`, `packages/app/src/settings/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-inline-settings-text-input.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`.

Rule: [`no-inline-settings-text-input.mjs`](rules/no-inline-settings-text-input.mjs). Fixture: [`no-inline-settings-text-input.fixture.tsx`](__fixtures__/no-inline-settings-text-input.fixture.tsx). Test: [`no-inline-settings-text-input.uncached.test.mjs`](tests/no-inline-settings-text-input.uncached.test.mjs).

### `settings-nav-button`

On the settings and management screens, a button that goes to another page shows its label followed by a right chevron and is a TanStack Router link, so people can Cmd-click it into a new tab, while a button that opens a dialog has no icon. The settings kit renders that shape as `SettingsNavButton`, which takes the link through `render` and adds the chevron. Its optional `variant` and `size` match the other buttons in a row, such as the primary Resolve link in the folder sync issues. The rule flags three shapes that bypass it:

- a `Link` whose `className` calls `buttonVariants`, or an `a` that does the same and whose `href` is an app path (a string or template that starts with one `/`), which is a link styled as a button with no chevron;
- a `Button` that renders a `Link`, through `render={<Link />}` or through `asChild` with a `Link` child, which is the same link with no chevron;
- a `Button` whose inline `onClick` handler calls `navigate(...)` or `<object>.navigate(...)`, which is navigation done in JavaScript instead of with a link.

The rule does NOT catch:

- a handler passed by name, such as `onClick={openPeople}`, or one that navigates through a helper.
- `window.location.assign` and other full-page loads, which settings use for an outside page such as checkout or a sign-out redirect.
- an `a` whose `href` is an outside URL, a `//` URL or a variable, such as Install, Release notes and the billing portal links. These open an outside page and end in an up-right arrow, not the chevron.
- links styled with plain classes, such as the underlined text links to terms or docs.
- icon-only buttons, which have no label to put a chevron after.

**Scope** (`RULE_SCOPES['settings-nav-button']` in [`scope.mjs`](scope.mjs)): the settings and management screens only. The empty-state and error-page links elsewhere in the Cloud web app, such as Go to Home, are not covered.

Included: `packages/app/src/settings/**/*.tsx`, `packages/app/src/cloud-web/Settings*.tsx`, `packages/app/src/cloud-web/Billing*.tsx`, `lint-plugins/ok-rules/__fixtures__/settings-nav-button.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`, `**/*.stories.tsx`.

Rule: [`settings-nav-button.ts`](rules/settings-nav-button.ts). Fixture: [`settings-nav-button.fixture.tsx`](__fixtures__/settings-nav-button.fixture.tsx). Test: [`settings-nav-button.uncached.test.ts`](tests/settings-nav-button.uncached.test.ts).

### `no-raw-html-interactive-element`

UI primitives discipline. Forbids raw JSX `<button>`, `<input>`, `<textarea>`, `<select>` inside production `.tsx` under `packages/{app,desktop,plugin}/src/**`. Consumers must use the shadcn primitives (`Button`, `Input`, `Textarea`, `Select`) from `@/components/ui/*`; if the primitive isn't installed yet, add it via `pnpm dlx shadcn@latest add <name>` from `packages/app` first. The rule also applies when the file already imports the matching primitive.

**Scoped** (see the rule's `RULE_SCOPES` entry in [`scope.mjs`](scope.mjs)) to `packages/{app,desktop,plugin}/src/**/*.tsx`. Exemptions are the leading-`!` globs in that same entry:

- `!packages/app/src/editor/**` — ProseMirror NodeViews + editor chrome legitimately render raw HTML for measurement / PM-managed DOM. The exemption matches the existing `a11y/useSemanticElements` suppressions scattered through the editor subtree.
- `!packages/app/src/components/ui/**` — these files ARE the shadcn primitive wrappers; they MUST render raw HTML by definition.
- `!**/*.test.tsx` + `!**/*.dom.test.tsx` + `!**/*.test-helper.tsx` — test fixtures and shared test doubles aren't user-facing UI.

**Pre-rule backlog (ratchet pattern).** Files that pre-date the rule and use raw `<button>` / `<input>` / `<textarea>` carry a file-level `// oxlint-disable ok/no-raw-html-interactive-element -- pre-rule backlog — ...` comment at the top of the file. The comment list across the codebase IS the visible migration backlog — review treats each `oxlint-disable` file header as a backlog marker, not a free pass. Drain by migrating the file to shadcn primitives, then deleting the suppression header (the rule starts firing again immediately, so a partial migration that misses a raw `<button>` fails the gate). Reference migration: `packages/app/src/components/NavigatorApp.tsx` (three raw `<button>` → shadcn `<Button variant="ghost|outline|link">`).

The rule does NOT catch:
- PascalCase composite components whose name starts with `Button` / `Input` (e.g. `<ButtonGroup>`, `<InputGroup>`) — pattern scopes to lowercase JSX tag names only.
- Raw HTML in `.ts` files (e.g. dangerouslySetInnerHTML strings, template literals).
- Raw `<a>` used as an action — anchor-as-button is governed by Biome's built-in `a11y/useSemanticElements` + the codebase's existing button-vs-anchor conventions.
- Other interactive primitives (`<dialog>`, `<details>`, `<summary>`) where the team hasn't yet committed to a shadcn-only contract.

**Scope** (`RULE_SCOPES['no-raw-html-interactive-element']` in [`scope.mjs`](scope.mjs)). Scoped to packages/{app,desktop,plugin}/src/**/*.tsx — production UI surfaces. Exemptions: - packages/app/src/editor/** — ProseMirror NodeViews + chrome legitimately render raw HTML for measurement / PM-managed DOM (matches the existing a11y/useSemanticElements suppressions in editor/*). - packages/app/src/components/ui/** — these ARE the shadcn primitive wrappers; they must render raw HTML by definition. - *.test.tsx / *.dom.test.tsx / *.test-helper.tsx — test fixtures and shared test doubles aren't user-facing UI. Pre-rule backlog (files outside the exemptions that pre-date the rule) is annotated via `// oxlint-disable ok/no-raw-html-interactive-element --` at the top of each offender file — the comment list is the visible migration backlog. New files cannot opt out: PR review treats the suppression header as a backlog marker, not a free pass.

Included: `packages/app/src/**/*.tsx`, `packages/desktop/src/**/*.tsx`, `packages/plugin/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-raw-html-interactive-element.fixture.tsx`. Excluded: `packages/app/src/editor/**`, `packages/app/src/components/ui/**`, `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`.

Rule: [`lint-plugins/ok-rules/rules/no-raw-html-interactive-element.mjs`](rules/no-raw-html-interactive-element.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-raw-html-interactive-element.fixture.tsx`](__fixtures__/no-raw-html-interactive-element.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-raw-html-interactive-element.uncached.test.mjs`](tests/no-raw-html-interactive-element.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-themeless-pierre-diff`

`@pierre/diffs` render contract. Every `<MultiFileDiff>` construction site under `packages/app/src/**/*.tsx` (both the self-closing and the child-bearing JSX form) must pass an explicit `theme` and must set `diffStyle: 'unified'`. `new UnresolvedFile(...)` and `new PierreFile(...)` are covered by the `theme` half only — the constructor surfaces take no `diffStyle`.

The `theme` check reads the `options` object, not the whole prop list, so a `theme` token elsewhere on the element (`data-theme="dark"`, a title string, a variable named `theme` passed to an unrelated prop) cannot suppress the diagnostic. The fixture pins that with a decoy case.

Both halves are load-bearing. A themeless renderer falls back to pierre's `pierre-dark` and `pierre-light` themes, and the app's web, desktop and browser-test builds resolve `@pierre/theming/themes` to [`pierre-theming-themes-shim.ts`](../../packages/app/src/lib/pierre-theming-themes-shim.ts), which ships no theme. Pierre's theme resolution then rejects with `No valid theme loader registered for "pierre-dark"` and the pane renders empty, so a themeless call site shows no diff at all. And `diffStyle: 'split'` renders the two sides as separate DOM subtrees, so the change-stepper's DOM-order adjacency grouping counts roughly 2x the real groups — the displayed denominator desyncs from the anchors the stepper can actually reach.

This rule replaces a `readFileSync` + regex meta-test that asserted the same invariant over source text. That test violated the AGENTS.md rule against asserting raw source text for props ("Source guards need proof runtime coverage is impossible" — it wasn't), and it carried a tautological self-test that ran a regex over its own string literals. The per-component half of its intent now lives in runtime assertions in `ActivityPanelDiffView.dom.test.tsx` (`pre[data-diff-type="single"]` for unified; the injected `:host` token block for theme). Lint is the right layer for the codebase-wide "no call site omits it" half — [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement).

The rule does NOT catch:
- a `@pierre/diffs` constructor called by a name other than `UnresolvedFile` or `PierreFile`: `new File(...)` under its own name, or any other alias. The rule matches the identifier as written, so the `File as PierreFile` import in [`ConflictFilePreview.tsx`](../../packages/app/src/components/ConflictFilePreview.tsx) is covered and a different alias is not
- a renamed `MultiFileDiff` import, for the same reason
- the other `@pierre/diffs/react` renderers, `<File>`, `<FileDiff>`, `<PatchDiff>`, `<UnresolvedFile>` and `<CodeView>`: the JSX half looks at `MultiFileDiff` only. `ActivityPanelDiffView.tsx` renders `<FileDiff>`, which the runtime complement below guards instead
- a theme reaching the renderer through a spread or a variable (`options={{ ...baseOptions }}`, `options={opts}`) — the check reads the object literal, and there is no occurrence today

Runtime complement: `packages/app/src/components/ActivityPanelDiffView.dom.test.tsx` asserts the rendered result on the one surface this migration adds — `pre[data-diff-type="single"]` for unified, and the injected `:host` token block for theme.

**Scope** (`RULE_SCOPES['no-themeless-pierre-diff']` in [`scope.mjs`](scope.mjs)). @pierre/diffs render contract. Every construction site passes an explicit theme and renders unified. Scoped to production .tsx under packages/app/src; the fixture is opted in so its deliberate violations are what the rule's fixture test counts.

Included: `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-themeless-pierre-diff.fixture.tsx`. Excluded: `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.tsx`.

Rule: [`lint-plugins/ok-rules/rules/no-themeless-pierre-diff.mjs`](rules/no-themeless-pierre-diff.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-themeless-pierre-diff.fixture.tsx`](__fixtures__/no-themeless-pierre-diff.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-themeless-pierre-diff.uncached.test.mjs`](tests/no-themeless-pierre-diff.uncached.test.mjs).

### `no-split-suggestion-dispatch`

One-transaction suggestion insertion ([PRECEDENTS.md #one-transaction-menu-insert](../../PRECEDENTS.md#one-transaction-menu-insertions)). Inside a `@tiptap/suggestion` `Suggestion({ ... })` config, a trigger-range delete dispatched on its own (separate from the content insert) opens a re-entrant-dispatch window: anything fired synchronously during the delete's own `updateState` (a plugin `appendTransaction`, a view/NodeView update, the y-prosemirror binding reacting to the delete) can remap the selection onto an adjacent `selectable: true` node, and the follow-up insert then silently REPLACES that node. The fix is one chain (`.deleteRange(range).insertContent(...).run()`) or an `applySlashCommandItem`-style boundary (`packages/app/src/editor/slash-command/apply-item.ts`) for items needing post-commit work.

Detection patterns (scoped to `Suggestion($config)` call sites, so delete-only surfaces outside suggestion configs — e.g. a mention chip's remove button — never fire):
- a chain whose `.run()` receiver is the `deleteRange(...)` call itself (`....deleteRange(range).run()` — a compliant atomic chain always continues past the delete before `.run()`)
- `$editor.commands.deleteRange($range)` — the `commands.*` form dispatches immediately, always a standalone delete transaction

**Unscoped** (workspace-wide, like `microcopy-ellipsis` — it carries no `RULE_SCOPES` entry and sits in `UNSCOPED_RULES`): the pattern self-scopes to `Suggestion(...)` calls, and a future suggestion surface in any package must be covered without a scope-table edit.

The rule does NOT catch:
- a split whose delete chain carries a non-content step after `deleteRange` and before `.run()` (e.g. `.deleteRange(r).focus().run()`) — the `.run()` receiver is then not the `deleteRange` call
- a second dispatch made inside a delegated item body (`item.command(editor)` running its own `editor.chain().run()`) — lint can't see through delegation
- raw `view.dispatch(tr.delete(...))` inside a Suggestion config — no occurrence today

Runtime complement: `packages/app/src/editor/extensions/suggestion-atomicity.dom.test.tsx` + `slash-command-atomicity.dom.test.tsx` drive every registered suggestion surface through a real Enter and assert exactly one doc-changing transaction — they catch the delegated-dispatch shapes the lint can't.

Rule: [`lint-plugins/ok-rules/rules/no-split-suggestion-dispatch.mjs`](rules/no-split-suggestion-dispatch.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-split-suggestion-dispatch.fixture.tsx`](__fixtures__/no-split-suggestion-dispatch.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-split-suggestion-dispatch.uncached.test.mjs`](tests/no-split-suggestion-dispatch.uncached.test.mjs).

### `no-app-core-barrel-import`

OpenKnowledge app production source imports core through package subpaths, never through the bare `@inkeep/openknowledge-core` barrel. The barrel re-exports every core facility, so one bare import puts all of it into the editor's first-page module graph and into the graph each app test loads. Core exports one subpath per module the app uses (`@inkeep/openknowledge-core/<module>`, the module path relative to `packages/core/src` without its extension or a terminal `/index`, declared in [`packages/core/package.json`](../../packages/core/package.json) `exports`), and every entry builds into the same emitted runtime, so a subpath and the barrel hand out identical bindings. The fix for a diagnostic is to import each binding from the subpath of the module that exports it; `packages/core/src/index.ts` shows which module that is.

When that module has no subpath yet, register one in four places. Add its `exports` block in `packages/core/package.json`, with the `@inkeep/source`, `development`, `types` and `default` conditions in that order. Add its entry to the shared map in `packages/core/tsdown.config.ts`, keyed by the flat `dist` file name its `default` target names, so both build passes emit it; core's `build` fails in `verify:exports` when a declared target is missing. Import it and add its row to `MODULE_SUBPATHS` in `packages/core/tests/contract/module-subpaths.test.ts`, whose key test fails when a new `exports` key is missing from that map. Re-export its types from `packages/core/tests/contract/subpath-types/consumer.ts`, which core's `typecheck` compiles against source and its `check:dts` compiles against the emitted declarations. A stylesheet subpath, such as `./editor-content.css`, is the one exception. It names one `.css` file under `src` with only the `@inkeep/source` and `default` conditions, and it needs no tsdown entry, no `MODULE_SUBPATHS` row and no types.

The rule matches module specifiers, not text. It compares each specifier with any `?query` or `#hash` suffix removed, because a bundler resolves `@inkeep/openknowledge-core?v=1` to the same barrel, so a suffix cannot slip one past the rule; that includes `?raw` of the bare barrel, whose remedy is a subpath too. It fires at the specifier of a static import of any shape (value, `import type`, mixed, namespace, default, side-effect), a TypeScript `import x = require(...)`, a named, type, star or star-as re-export, a `typeof import(...)` or `import(...).Name` type, a dynamic `import()` whose argument is a string or a template literal with no expressions, and a call to the `require` builtin with such an argument. It does NOT fire on a declared subpath, on a sibling package whose name shares the prefix (`@inkeep/openknowledge`, `@inkeep/openknowledge-server`, a longer `@inkeep/openknowledge-core-*` name), on the barrel name inside an ordinary string, template or comment, on a computed `import()` argument, or on a member call such as `loader.require(...)`. Those last two are deliberate holes: the specifier is not knowable from the syntax. Two more are known limitations: the comparison is case-sensitive, so a case variant such as `@Inkeep/open-knowledge-core` does not fire, and a computed specifier built from a variable or a template with expressions does not either.

Other packages (docs, its generator, md-conformance, server, CLI, desktop) keep the barrel, and so do app tests: a test that imports the barrel loads it into its own graph only, and a test mock has to follow the module production imports, which the barrel no longer is. The scope therefore covers app source by extension pattern, so a file added in a new directory is covered without an edit here, and subtracts every suffix the shared test-only classifier [`isTestOnlySourceFile`](../../test-support/test-only-source-file.mjs) recognizes. The self-test fails if that classifier gains a suffix this scope does not exclude. The dev-server adapter `packages/app/src/server/hocuspocus-plugin.ts` is production source and is in scope.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `packages/app/src/**/*.mts`, `packages/app/src/**/*.cts`, `packages/app/src/**/*.js`, `packages/app/src/**/*.jsx`, `packages/app/src/**/*.mjs`, `packages/app/src/**/*.cjs`, `lint-plugins/ok-rules/__fixtures__/no-app-core-barrel-import.fixture.tsx`. Excluded: `**/*.test.ts`, `**/*.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`, `**/*.type-tests.ts`, `**/*.type-tests.tsx`, `**/*.e2e.ts`.

Beyond the fixture positions, the self-test copies the repository's own `oxlint.config.ts`, the `lint-plugins` directory and the files its modules read into a temporary directory outside the repository, plants a bare import in a production-shaped file and a test-only sibling under that copy's `packages/app/src`, and expects exactly one diagnostic, on the production file; the subpath form of the same import must lint clean. The copy keeps the probe files out of the shared source tree, where a concurrent test collection, lint or typecheck would read them.

Rule: [`lint-plugins/ok-rules/rules/no-app-core-barrel-import.mjs`](rules/no-app-core-barrel-import.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-app-core-barrel-import.fixture.tsx`](__fixtures__/no-app-core-barrel-import.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-app-core-barrel-import.uncached.test.mjs`](tests/no-app-core-barrel-import.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-runtime-profile-capability-proxy`

The runtime profile module records whether a window has a brain runtime. A Desktop editor or note window has one from its window mode, the navigator and terminal windows have none, and a browser tab learns it when its server answers. The wire's `runtimeProfile`, `store-backed`, names the same kind of host. Both name the window and the host it talks to, not what that host serves. Branching a feature on them hides the feature on a host that serves it and shows it on one that does not: the folder host is store-backed, yet serves the link graph, and a Cloud project is store-backed and serves no local files. Servers advertise what they serve in `serves` on `GET /v1/brains/{brainId}/server` (`history`, `search`, `linkGraph`, `agentThreads`, `trash`, `deleteUndo`) and their local files and folder sync on `GET /v1/brains/{brainId}/server/status`, and the app reads those through [`brain-capabilities.ts`](../../packages/app/src/lib/brain-capabilities.ts) and the per-feature capability stores. This rule stops new code from going back to the profile.

Which reader a site uses depends on its question. `hasLocalFs` gates local files and `hasLinkGraph` the link graph; both follow the advertisement, and on Desktop `hasLocalFs` follows the window's config. `serverServesSearch` gates the search entry points and follows the advertisement. When a server omits it, search stays on; a Desktop window decides by its config instead, so a window with neither local files nor a Cloud project assumes no search. The in-app agents (the agents pane, the thread socket, the agent catalog and models, the installed-agent probes, the Ask AI passage cards, the composer) use `serverServesAgentThreads`. When a server omits the field, it defaults to on for local hosts and off for Cloud hosts. A Cloud window whose Desktop runs the agents itself adds `desktopHostsAgents()`. Reading a folder's config (the folder page's properties and templates, the New dialog's template picker) uses `serverServesFolderConfig`, and reading the project template list uses `serverServesFolderTemplates`; both follow the advertisement and, before a server answers, read on a local host and not on a Cloud one. They are separate fields because they have separate conditions: the template list needs only the runtime's templates, while the folder config also needs its folder metadata. The Cloud worker's runtime gets neither, so a Cloud project serves neither. Undoing a delete through the Cloud trash uses `useDeleteUndo`, which follows `deleteUndo`. Only the folder host, which keeps a brain's trash on the computer, answers `trashRetentionDays` on `GET /v1/brains/{brainId}/server` with the number of days the trash keeps an entry. With it the app also records renames, moves and new files for undo, and the delete confirmation names those days; a Cloud server advertises `deleteUndo` alone, so there the app records only a delete into the trash for undo, and the confirmation names no number of days.

It fires on an import of any name from the runtime profile module other than its setter `setBrainRuntime`, so a reader added to the module later is caught without editing the rule. It also fires on a namespace or default import of the module, a named re-export of anything but the setter, a star re-export, and a dynamic `import()` of it. Comparisons count too: it fires on an equality comparison (`==`, `===`, `!=`, `!==`) with the literal `'store-backed'`, a comparison of any string literal with an operand named `runtimeProfile` (an identifier or a member such as `config.runtimeProfile`), a `switch` on such an operand, and a `case 'store-backed':`. It does not fire on the setter, on an assignment of the literal, or on a comparison of any other string, such as `'standard'`, with an operand of another name. A reader passed through a local alias or a profile value copied into a differently named variable is a known hole: the rule reads syntax, and the import of the reader is what it catches first.

Files that still need the profile are listed in [`runtime-profile-capability-allowlist.mjs`](runtime-profile-capability-allowlist.mjs), a map from file path to a reason. A reason names the ticket that owns the advertisement the file is waiting for, or the host-kind need that makes the profile the right input: the raw `/api` fetch in `brain-api-fetch.ts` for a window with no brain runtime, readiness gates, the Cloud window that re-asserts its brain runtime, and the window-kind decisions for the Desktop agents host and the machine skills. Reasons live in that module, never in source comments. The scope subtracts every allowlisted path, so a new file fails, and the self-test fails when an entry names a missing file, carries no reason, or no longer branches on the profile, so the list shrinks as features gain advertised fields.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `packages/desktop/src/**/*.ts`, `packages/desktop/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-runtime-profile-capability-proxy.fixture.tsx`. Excluded: `**/*.test.ts`, `**/*.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`, `**/*.type-tests.ts`, `**/*.type-tests.tsx`, `**/*.e2e.ts`, and every path in the allowlist.

Beyond the fixture positions, the self-test copies the repository's lint configuration into a temporary directory, plants a new file that reads the profile and copies of every allowlisted file, and expects the rule to fire on the planted file only; then it empties the copied allowlist and expects the rule to fire on every allowlisted file.

Rule: [`lint-plugins/ok-rules/rules/no-runtime-profile-capability-proxy.mjs`](rules/no-runtime-profile-capability-proxy.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-runtime-profile-capability-proxy.fixture.tsx`](__fixtures__/no-runtime-profile-capability-proxy.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-runtime-profile-capability-proxy.uncached.test.mjs`](tests/no-runtime-profile-capability-proxy.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `path-conditional-map-driven-origin`

Observer A origin discipline. Inside `packages/server/src/server-observers.ts`, every `Y.Doc.transact()` call MUST pass the sanctioned origin `OBSERVER_SYNC_ORIGIN` as its second argument (`doc.transact(fn, OBSERVER_SYNC_ORIGIN)`). Bare `doc.transact(fn)` - or a wrong origin - routes the write to `openknowledge-service` and breaks per-session UndoManager attribution (the `trackedOrigins` Set-identity match skips the transaction).

**Scoped** (see the rule's `RULE_SCOPES` entry in [`scope.mjs`](scope.mjs)) to `packages/server/src/server-observers.ts`. Other server files routing through `session.dc.document.transact(fn, session.origin)` are out of scope - that contract is enforced by `paired-write-enforcement.test.ts`.

The rule checks the **argument position** (the second argument node), not whether the call subtree contains the identifier somewhere. It matches every `transact(...)` call, then excludes the two sanctioned shapes (`transact($_, OBSERVER_SYNC_ORIGIN)` and the 3-arg `transact($_, OBSERVER_SYNC_ORIGIN, $...)`). A callback body that mentions `OBSERVER_SYNC_ORIGIN` for an unrelated reason therefore neither clears a bare/wrong call nor trips a correct one - the prior `contains`-based shape was falsely cleared by such a mention.

The rule does NOT catch:
- Transact calls outside `server-observers.ts` (scoped to the one observer-dispatch file)
- An origin passed in a position other than the second argument (the contract is second-argument placement; no real call site does otherwise)

**Scope** (`RULE_SCOPES['path-conditional-map-driven-origin']` in [`scope.mjs`](scope.mjs)). Observer A origin discipline. Scoped to the one file that owns the observer-cross-CRDT transact spine. Inside this file every `doc.transact(fn, origin)` must pass `OBSERVER_SYNC_ORIGIN` as the second argument; bare `doc.transact(fn)` (or a wrong origin) routes the write to `openknowledge-service` and breaks per-session UndoManager attribution. Other server files routing through `session.dc.document.transact(fn, session.origin)` are out of scope - that contract is enforced by `paired-write-enforcement.test.ts`.

Included: `packages/server/src/server-observers.ts`, `lint-plugins/ok-rules/__fixtures__/path-conditional-map-driven-origin.fixture.tsx`.

Rule: [`lint-plugins/ok-rules/rules/path-conditional-map-driven-origin.mjs`](rules/path-conditional-map-driven-origin.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/path-conditional-map-driven-origin.fixture.tsx`](__fixtures__/path-conditional-map-driven-origin.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/path-conditional-map-driven-origin.uncached.test.mjs`](tests/path-conditional-map-driven-origin.uncached.test.mjs).

### Playwright fixed waits

Oxlint rejects member calls to `waitForTimeout` in `packages/**/*.e2e.ts`. Wait for the UI state, event or request that the test needs. A fixed delay can expire before that state arrives under load.

Outside `packages/app/tests/stress` and `packages/app/tests/a11y`, keep a duration that the test requires with a [line directive](#suppression) immediately above the wait. Give the reason the test needs that duration.

[Oxlint config](../../oxlint.config.ts) · [Self-test](../oxlint-config-bans.uncached.test.mjs)

### `playwright-prefer-to-have-count`

A direct `expect(await locator.count())` reads the DOM once. The rule matches that shape regardless of the following matcher. For eventual equality, use `await expect(locator).toHaveCount(n)`. For an eventual range, keep the original comparison in a retrying assertion such as `await expect.poll(() => locator.count()).toBeGreaterThanOrEqual(n)`.

The rule does NOT catch:
- `expect.soft(await locator.count())` — different callee node shape; zero occurrences today.
- A count read assigned to a variable and asserted later (`const n = await loc.count(); expect(n).toBe(2)`) — two statements; the rule cannot correlate them. Add a selector to the Playwright overrides in `oxlint.config.ts` if the split form ever recurs.
- oxlint JS-plugin diagnostics are diagnostic-only — the rewrite is named in the message but not auto-applied.

Included: `packages/app/tests/stress/**/*.e2e.ts`, `packages/app/tests/a11y/**/*.e2e.ts`, `lint-plugins/ok-rules/__fixtures__/playwright-prefer-to-have-count.fixture.tsx`.

Rule: [`lint-plugins/ok-rules/rules/playwright-prefer-to-have-count.mjs`](rules/playwright-prefer-to-have-count.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/playwright-prefer-to-have-count.fixture.tsx`](__fixtures__/playwright-prefer-to-have-count.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/playwright-prefer-to-have-count.uncached.test.mjs`](tests/playwright-prefer-to-have-count.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-hand-rolled-spinner`

Flags `animate-spin` in any `className` / `*ClassName` attribute value. Loading spinners come from the `Spinner` primitive so reduced-motion support and the accessible name are inherited rather than remembered per call site.

`animate-spin` applied by hand keeps spinning through `prefers-reduced-motion` (a vestibular trigger) and carries no role or label unless the author adds them. `Spinner` bakes in `motion-reduce:animate-none`, `role="status"`, and a localized `aria-label`. Pass `icon` when the glyph shape carries meaning (`RefreshCw` for syncing, `Undo2` for reverting), and `aria-hidden="true"` when a wrapper or enclosing control already names the loading state.

Suppress a legitimately non-`Spinner` spin (a decorative flourish, a non-loading rotation) with `// oxlint-disable-next-line ok/no-hand-rolled-spinner -- <reason>` on the line above the class attribute; the attribute must be on its own line for the suppression to attach.

Unscoped, like the other rules in `UNSCOPED_RULES` — it applies wherever a class string can appear.

The `\b` delimiter is asymmetric in a way that is easy to misread: `animate-spinner` does NOT fire (the trailing boundary fails against a word character) but `animate-spin-slow` DOES (`-` is a boundary). That is the retired pattern's behaviour, kept deliberately — a slowed hand-rolled spin is still hand-rolled — and both halves are pinned in the fixture.

Rule: [`lint-plugins/ok-rules/rules/no-hand-rolled-spinner.mjs`](rules/no-hand-rolled-spinner.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-hand-rolled-spinner.fixture.tsx`](__fixtures__/no-hand-rolled-spinner.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-hand-rolled-spinner.uncached.test.mjs`](tests/no-hand-rolled-spinner.uncached.test.mjs).

### `no-bare-text-beside-conditional`

Keeps React away from text nodes that browser page translation replaces. Chrome's built-in translate and translation extensions swap each text node for `<font><font>translated</font></font>` and drop the original, which React still holds. React then crashes with `NotFoundError` on its next DOM edit against that node, and the app falls to its error screen. Three shapes reach that edit, and the rule reports each with its own message:

- **Text right after a conditional element.** `{busy ? <Spinner /> : null}<Trans>Save</Trans>`: when `busy` turns on, React calls `insertBefore(spinner, textNode)`. The same holds for an element swapped for another type (`{open ? <ChevronDown /> : <ChevronRight />}`), and through further conditionals between the two, since React skips any that render nothing.
- **A conditional that removes bare text.** `{error && <Trans>Failed</Trans>}`, text swapped for an element, or text inside a fragment branch (`{busy ? <><Spinner /><Trans>Saving</Trans></> : null}`): React calls `removeChild(textNode)`.
- **A string swapped for a Lingui component.** ``{busy ? t`Saving` : <Trans>Save</Trans>}``: a string is a text node of its own and `<Trans>` is a component, so React removes one and inserts the other, even inside a `<span>`. The same holds when each branch wraps its text in an element of the same tag with no `key`: React reuses the wrapper and swaps the text inside it.

The fix for the first two is to give the text its own element, `<span><Trans>Save</Trans></span>`, which translation leaves in place. The fix for the third is to render every branch the same way, all `<Trans>` or all `t`, or to give each branch's wrapper its own `key`, which makes React replace the wrapper whole. Every Lingui JSX macro (`Trans`, `Plural`, `Select`, `SelectOrdinal`) compiles to the same runtime `Trans`, so swapping between them does not crash.

A sentence with an optional tail (``{t`Captured before this dialog.`}{marked && <> <Trans>The pointer is marked.</Trans></>}``) is best written as keyed branches that each hold the whole sentence (`marked ? <span key="marked">…</span> : <span key="plain">…</span>`). The sentence then stays one run of text, and React swaps whole elements.

Text means JSX text, a string or template literal, a `t` macro call, and `Trans`, `Plural`, `Select` or `SelectOrdinal` when imported from `@lingui/react` or `@lingui/react/macro` (so shadcn's `Select` is an element). A conditional element is a ternary or logical expression with a JSX element or fragment in some branch whose branches React cannot update in place: one renders nothing, one is a fragment, or two differ in tag or `key`.

It does not fire on:

- text before a conditional, since React appends after it;
- a static element between the conditional and the text, since that element is React's reference node;
- an element swapped for one of the same tag and `key` (`{open ? <Spinner /> : <Spinner data-closed />}`), since React updates it in place and inserts nothing. Fragments are the exception: a fragment has no DOM node, so a fragment swapped for a fragment inserts its new children against the next node, and the rule still reports text after it;
- text swapped for text of the same kind (``{busy ? t`Saving` : t`Save`}``, or `<Trans>` for `<Plural>`), since React updates the node it holds. That does not crash, but React writes the new text into a node translation has already detached, so a translated reader keeps seeing the old text. Key the text's wrapper by state where that matters;
- a string branch that is its parent's only child (``<p>{error ? t`Failed` : null}</p>``), since React writes the host's `textContent` and keeps no text node. A `<Trans>` branch fires even there: it is a component, and its text is a node.

It cannot see through a variable or call: `{busy ? icon : null}` with `icon` an element, `{label}` with `label` a string, and `.map()` lists are all missed. Nor can it see into a component: one that returns bare text (`function SaveLabel() { return <Trans>Save</Trans>; }`) is an element to the rule, though React gives it a text node beside its siblings, so a label component returns its text inside its own `<span>`. A component that places its `children` beside elements of its own can also reintroduce the crash, and a string that is an only child of a component is assumed to reach a host element alone. Reusing one element across two branches whose children differ is the other source of this crash, fixed by keying the element per branch; the rule detects it only where each branch's wrapper holds a single child and those children swap a string for a Lingui component.

`translateTextLikeChrome` in [`packages/app/src/test-utils/browser-translation.test-helper.ts`](../../packages/app/src/test-utils/browser-translation.test-helper.ts) reproduces Chrome's edit in a browser test, and is how each reported shape was confirmed to crash and each negative one to survive.

Unscoped, like the other rules in `UNSCOPED_RULES`.

Rule: [`lint-plugins/ok-rules/rules/no-bare-text-beside-conditional.mjs`](rules/no-bare-text-beside-conditional.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-bare-text-beside-conditional.fixture.tsx`](__fixtures__/no-bare-text-beside-conditional.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-bare-text-beside-conditional.uncached.test.mjs`](tests/no-bare-text-beside-conditional.uncached.test.mjs).

### `require-windowshide-on-spawn`

Windows console-flash prevention. Every hand-rolled `node:child_process` process-spawn (`spawn` / `spawnSync` / `execSync` / `execFile` / `execFileSync`, plus the repo aliases `nodeSpawn` and `execFileAsync`, any other local name a file imports one of those five under from `node:child_process`, and any name bound to `promisify(...)` of such an import) must hide the Windows console it would otherwise pop — either by wrapping its options in `withHiddenWindowsConsole(...)` (from `@inkeep/openknowledge-server`, the preferred form shared with the server package) or by an inline `windowsHide: true`. An options object that sets `windowsHide` to anything other than `true` fires too.

**Why.** On Windows, `windowsHide` defaults to `false`. When a console-LESS parent — the OK server auto-started by an MCP host with `stdio: 'ignore'`, or spawned detached — spawns a console-subsystem binary like `git.exe`, Windows creates a new console window that flashes on screen and vanishes, once per spawn. During an editing / agent-write session the per-edit `git` reads produce a steady stream of these. Hiding the console fixes it. The flag is a **no-op on both macOS and Linux** (neither allocates a console for child processes), so it is applied uniformly regardless of the command's target platform.

For example, [`readBrainGit`](../../packages/server/src/brain-git.ts) wraps the options it passes to `execFileAsync` in `withHiddenWindowsConsole(...)` when it runs Git.

**Scoped** (see the rule's `RULE_SCOPES` entry in [`scope.mjs`](scope.mjs)) to `packages/{server,cli,desktop}/src/**/*.ts` (the packages that spawn processes at runtime on Windows), with `!**/*.test.ts` + `!**/*.test-helper.ts` excluded.

**Opting out (macOS/Linux-only spawns).** For a spawn that only ever runs on macOS and/or Linux — `codesign`, `sw_vers`, an `open(1)` launch — hiding a console is meaningless. Either add the flag anyway (a harmless no-op that keeps the rule uniform) or suppress that one call with a reason:

```ts
// oxlint-disable-next-line ok/require-windowshide-on-spawn -- macOS-only (never spawned on Windows)
const r = spawnSync('codesign', [...], { ... });
```

Reference opt-out in the tree: [`packages/cli/src/commands/diagnose-health-checks/macos-codesig.ts`](../../packages/cli/src/commands/diagnose-health-checks/macos-codesig.ts).

**Exception: starting a GUI app whose window must show.** On Windows, `windowsHide: true` reaches the child as `SW_HIDE` in its startup info, and a GUI-subsystem program applies that to its first window, so it starts with no visible window ([electron/electron#15467](https://github.com/electron/electron/issues/15467)). Such a program has no console to hide. Start it through `spawnDetachedScrubbed` / `spawnDetachedScrubbedAndWait` in [`packages/cli/src/utils/detached-spawn.ts`](../../packages/cli/src/utils/detached-spawn.ts) with `startsGuiApp: true`, which sets `windowsHide: false`; at a direct spawn site, set `windowsHide: false` under the suppression above with a reason naming the GUI executable.

Same-named wrapper false positives (a local `const spawn = deps.spawnDetached ?? …`, or an injected `spawn` param) use the same suppression with a "not node:child_process" reason.

The rule does NOT catch: bare `exec(...)` (the identifier is too commonly shadowed); member calls (`deps.spawn(...)` — a different AST, so the real impl behind the injection is the enforced site); a `windowsHide` / `withHiddenWindowsConsole` written inside a spawn's callback body (would spuriously satisfy the check — no realistic occurrence).

**Scope** (see `RULE_SCOPES['require-windowshide-on-spawn']` in [`scope.mjs`](scope.mjs)).

Included: `packages/server/src/**/*.ts`, `packages/cli/src/**/*.ts`, `packages/desktop/src/**/*.ts`, `lint-plugins/ok-rules/__fixtures__/require-windowshide-on-spawn.fixture.tsx`. Excluded: `**/*.test.ts`, `**/*.test-helper.ts`.

Rule: [`lint-plugins/ok-rules/rules/require-windowshide-on-spawn.mjs`](rules/require-windowshide-on-spawn.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/require-windowshide-on-spawn.fixture.tsx`](__fixtures__/require-windowshide-on-spawn.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/require-windowshide-on-spawn.uncached.test.mjs`](tests/require-windowshide-on-spawn.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `require-utf8-multipart-parser`

Multipart filename charset correctness. `busboy(...)` may only be constructed inside [`packages/server/src/multipart.ts`](../../packages/server/src/multipart.ts); every other multipart body is parsed through its `createMultipartParser(req, limits)` factory, which hardcodes `defParamCharset: 'utf8'`.

**Why.** busboy defaults `defParamCharset` to `latin1` — an inheritance from `Content-Disposition`'s original MIME/email definition, not from the `multipart/form-data` rules. RFC 7578 governs this surface instead. It issues no receiver mandate — section 5.1.3 is explicit that a parser cannot assume any particular charset was used — so the default is ours to choose, and UTF-8 is the only defensible choice: section 4.2 records that "the encoding used for the file names is typically UTF-8", and the sender-side form-charset ladder in section 5.1.2 terminates at UTF-8. Browsers and Node/undici both put the name on the wire as raw UTF-8 bytes in the plain `filename=` parameter, so at the default every multi-byte sequence is read back as one mojibake code point per byte: `café.png` arrives as `cafÃ©.png`, `会議メモ.pdf` loses essentially all of its information. The damage lands at the transport-decode boundary, before any sanitizer or storage layer sees it, and it is not invertible there — the mojibake is indistinguishable from a filename the user legitimately owns.

The omission is invisible in review: `busboy({ headers, limits })` reads as complete unless you happen to know the default. It shipped at two construction sites for exactly that reason, the second copied from the first along with its `limits` shape, which is why this is a mechanical gate rather than a review convention.

**Presence match, not absence match.** The sibling `require-windowshide-on-spawn` rule is shaped as "the call must contain `windowsHide`", because there the option's only correct value is `true`. That shape is too weak here: "the call must contain `defParamCharset:`" is satisfied by `defParamCharset: 'latin1'`, which passes lint and reintroduces the bug. The factory takes no charset parameter, so routing through it removes the value hole entirely and reduces this rule to a plain presence check on the constructor. Both the wrong-value and the right-value-wrong-place cases are pinned as must-fire fixtures.

**Scoped** (see [`scope.mjs`](scope.mjs)) repo-wide rather than per-package: server owns the only busboy dependency today, and that is exactly the state a new dependency elsewhere would change, silently. The sanctioned construction site and the test families are excluded. The `Included:` / `Excluded:` line below carries both halves, transcribed from `scope.mjs`, which is the entry the linter actually reads; this prose argues why the scope is shaped that way rather than restating it. Tests are excluded because a parser built in a test never decodes a user's filename.

**Opting out.** There is no legitimate second construction site. A caller that needs different parser options (`preservePath`, `highWaterMark`, …) should widen the factory — that keeps the charset decision in one place, and forces the path-traversal reasoning `preservePath` demands rather than letting it be set in passing. If you genuinely must construct in place, suppress the one call with a reason:

```ts
// oxlint-disable-next-line ok/require-utf8-multipart-parser -- <reason>
const bb = busboy({ headers, defParamCharset: 'utf8' });
```

The rule does NOT catch: member calls (`parsers.busboy(...)` — a different AST); a call through a renamed binding (`import bb from 'busboy'; bb(...)`). Both are defeatable on purpose rather than by accident. A `ReturnType<typeof busboy>` type annotation is not a call expression and correctly does not fire; it is pinned as a negative fixture so a future pattern change cannot silently start flagging type positions. No production code constructs busboy today: uploads arrive through the `/v1` upload family, which carries the file name in a JSON body.

**Scope** (`RULE_SCOPES['require-utf8-multipart-parser']` in [`scope.mjs`](scope.mjs)). Multipart filename charset: busboy may only be constructed inside `multipart.ts`, whose factory hardcodes `defParamCharset: 'utf8'`. busboy defaults that option to `latin1`, which mojibakes every non-ASCII filename at the transport-decode boundary, irreversibly and invisibly in review. Repo-wide rather than server-scoped: server owns the only busboy dependency today, and that is exactly the state a new dependency in another package would change, silently. The factory itself is excluded so it can make the one sanctioned call. Tests are excluded because a parser built in a test never decodes a user's filename. The `.mts` extension in the include list matches one file today, `docs/vitest.real-source.config.mts`, and is carried mainly as forward coverage: this gate exists because the defect spread by copy-paste, so an extension it cannot see is a hole by construction.

Included: `**/*.ts`, `**/*.tsx`, `**/*.mts`, `lint-plugins/ok-rules/__fixtures__/require-utf8-multipart-parser.fixture.tsx`. Excluded: `**/node_modules/**`, `**/dist/**`, `**/*.test.ts`, `**/*.test.tsx`, `**/*.test.mts`, `**/*.test-helper.ts`, `packages/server/src/multipart.ts`.

Rule: [`lint-plugins/ok-rules/rules/require-utf8-multipart-parser.mjs`](rules/require-utf8-multipart-parser.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/require-utf8-multipart-parser.fixture.tsx`](__fixtures__/require-utf8-multipart-parser.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/require-utf8-multipart-parser.uncached.test.mjs`](tests/require-utf8-multipart-parser.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-unwrapped-user-facing-string`

Localization discipline. Makes a hardcoded user-facing string a **build-visible defect** rather than a convention someone has to remember — the gap that let the app accumulate residual English while the `en` catalog grew past 2,800 entries. Four surfaces:

- **Toast arguments.** The app's `lib/toast` binding uses `toast.show({ title, description })`. The rule checks string literals in those inline fields, including one-word messages such as `Saved`. Outside the editor subtree it also flags a literal first argument on any member call on an identifier named `toast`.
- **JSX text children** — `<span>No documents match your search</span>`.
- **UI-facing attributes** — `aria-label`, `placeholder`, `title`, `alt` with a string-literal value.
- **UI-facing object properties** — `{ label: 'Delete table' }`, `{ description: 'Link to a page or external URL' }`. Same six names as the attribute branch plus `label` and `description`.

The wrapped forms — `<Trans>…</Trans>`, `` t`…` `` from `useLingui()` / `@lingui/core/macro` — are not literals in the positions above and never fire.

**Why object position needed its own branch.** `{ title: '…' }` renders the same words `title="…"` renders, but the attribute branch cannot see it, and that shape was where the residual English actually was: a sweep found 50 of them (menu items, picker entries, hover-preview panels, user-shown error envelopes) against zero the other three branches could reach. The name scope is what keeps it usable — the same measurement that produced the JSX prose test applies here, since an unscoped literal rule fires on every `className`, `data-testid`, and identifier in the tree. With the six names and the prose test, the branch found **1 hit in `packages/app/src`** after the migration landed, and that one is a deliberate non-copy label carrying a `biome-ignore`.

**Implementation note.** The object-property branch visits `Property` nodes directly and keys on the property name, so the branch is written as the code snippet `` `$name: $value` ``. That binds to JS object-literal pairs only: a TypeScript member such as `label: 'left' | 'right'` inside a `type` or `interface` is a different node and is structurally out of reach, which is what keeps string-literal union types from firing.

**Where a `msg` descriptor is the fix instead of `t`.** When the object is module scope — a `const` array of menu items, a severity table, a language list — a `t` call in it resolves once at import and then keeps whatever language was active then, however correctly it is wrapped. `I18nProvider` re-renders context *consumers*, not the whole tree, so nothing corrects it later. Hold a `msg` descriptor in the object and resolve it with `t(descriptor)` at render, in a component that calls `useLingui()`; that hook call is also what subscribes the component to the locale change. `BlockTypeSelector.tsx` and `editor/utils/severity.ts` are the reference shapes.

**The prose test, and why the branches differ.** The two JSX branches require **two letter-words separated by whitespace**; the toast branch takes any literal. That asymmetry is measured, not stylistic: a toast argument is unambiguously user-facing, whereas raw JSX text in this codebase is overwhelmingly *not* prose. Firing on every JSX literal produced 53 hits across the product tree of which **zero** were genuine copy — keyboard-shortcut tokens (`Ctrl+Shift+N`), code identifiers (`openknowledge`), sample paths (`notes / release-plan.md`), and brand marks (`OpenKnowledge`). With the prose test the same sweep produced **4 hits, all real** (two `aria-label`s and one banner sentence in `ConflictsSection.tsx`, one toast in `FileTree.tsx`), which is the signal-to-noise ratio that makes a lint rule worth obeying. Note the two-word test also excludes tokens joined by punctuation, since `notes / release-plan.md` has no letter–space–letter run.

`<Brand> icon` is exempt in-pattern: it is the accessible name of a third-party mark, and translating it renames the product.

In `packages/app/src/editor/**`, only string literals in the bound adapter’s inline `toast.show({ title, description })` are checked. These appear in the app’s notification tray. The editor’s own JSX, attributes and other properties keep their exemption for ProseMirror and CodeMirror views.

`packages/desktop/src/main/**` is excluded because `lingui extract` reads `packages/app/src` only, so a `t` macro written there reaches no catalog; main's one translated surface, the native menus, goes through `main-i18n.ts`, which looks its labels up by hash against the renderer's compiled catalogs. The object-property branch fires on 20 of main's `dialog.showMessageBox` templates and OTel metric descriptions, and asking for a fix that does not exist is how a rule earns a blanket suppression. Main's four sibling dirs (`preload` / `renderer` / `shared` / `utility`) stay in scope.

The rule does NOT catch:

- **Single-word JSX copy** — `<Button>Save</Button>`. The known cost of the prose test; nothing statically separates `Save` from `Discord`. The backstop is the Simplified-Chinese coverage sweep, where residual English is unmissable against Han script.
- **Object properties outside the six scoped names** — `{ message: 'Server returned…' }`, `{ error: '…' }`, `{ detail: '…' }`. Measured rather than assumed: those three names are dominated by log lines and developer diagnostics (`{ detail: 'copilot is terminal-only; launch via requestTerminalLaunch' }`), so scoping them in would make the rule's first act a demand to translate something no reader ever sees. The user-shown members of that set were wrapped by hand.
- **Module-const strings** — `const TOAST = '…'`. Not a property; a separate shape, and one where a `t` at module scope would be a freeze rather than a fix.
- **A ternary or call in property position** — `{ error: e instanceof Error ? e.message : 'Unknown error' }`. the rule matches the whole node's text, so the value has to *be* a literal; a value that merely *contains* one would also match `{ label: cn('a b') }`.
- **A JSX expression-child string literal** — `<span>{'Loading'}</span>`, or an attribute written `aria-label={'…'}`. The value node opens with `{`, which is what distinguishes a literal from a wrapped macro.
- **Template literals** anywhere, including a toast `description`.
- **The CLI command surface** — `packages/cli/src/**`, deliberately never localized.

**Scope** is defined in [`RULE_SCOPES`](scope.mjs). It includes plain TypeScript because helpers publish toasts outside components. The rule excludes shadcn primitives, whose attributes carry props, as well as tests and Storybook stories, which do not ship.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `packages/desktop/src/**/*.ts`, `packages/desktop/src/**/*.tsx`, `packages/plugin/src/**/*.ts`, `packages/plugin/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-unwrapped-user-facing-string.fixture.tsx`. Excluded: `packages/app/src/components/ui/**`, `packages/desktop/src/main/**`, `**/*.test.ts`, `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.stories.tsx`.

Rule: [`lint-plugins/ok-rules/rules/no-unwrapped-user-facing-string.mjs`](rules/no-unwrapped-user-facing-string.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-unwrapped-user-facing-string.fixture.tsx`](__fixtures__/no-unwrapped-user-facing-string.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-unwrapped-user-facing-string.uncached.test.mjs`](tests/no-unwrapped-user-facing-string.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-physical-direction-utility`

Reading-direction discipline. Chrome layout takes its side from the reading direction, never from a hardcoded left or right, so that adding a right-to-left locale is a catalog change rather than a chrome-wide retrofit. The rule flags physical **margin**, **padding**, and **inset** Tailwind utilities — `ml-`/`mr-`, `pl-`/`pr-`, `left-`/`right-` — and asks for `ms-`/`me-`, `ps-`/`pe-`, `start-`/`end-` instead. In a left-to-right locale the two compile to the same used value, so draining the backlog is a visual no-op today and correct later.

**It matches class strings, not stylesheets.** That is where this codebase's physical properties live: the sweep that produced this rule found 148 of them in `className` values against 31 CSS declarations, and 24 of those 31 style the editor or the rendered document rather than the chrome. One `jsx_attribute` branch covers both spellings, because the bound node is the whole initializer clause — a plain `className="ml-2 flex"` and a multi-line `className={cn('…', cond && 'pr-1.5')}` are the same node to the pattern. The name is matched as `*lassName`, so component APIs that forward a second class string (`containerClassName`, `overflowClassName`) are in scope under their own names.

**Two shapes look physical and are not, and both are measured rather than assumed:**

- **`inset-x-*` is already logical.** Tailwind v4 compiles `inset-x-0` to `inset-inline: 0`. It is absent from the pattern for that reason, not as a carve-out.
- **`left-1/2` is the centering anchor.** It exists to be cancelled by the `-translate-x-1/2` beside it, and at 50% the offset is symmetric, so it centers correctly in both directions; `start-1/2` would flip the anchor while the translate kept pulling the same way. The pattern requires a delimiter after a numeric value, which leaves every fractional inset alone — all 10 `left-1/2` sites in the tree carry that translate.

**Scoped** (see the rule's `RULE_SCOPES` entry in [`scope.mjs`](scope.mjs)) to `packages/{app,desktop,plugin}/src/**/*.tsx`. `.tsx` only: the single branch matches a JSX attribute, so a `.ts` glob would be dead scope rather than extra coverage. Exemptions as negative `!`-globs: `!packages/app/src/editor/**` (ProseMirror and CodeMirror own their DOM and take per-string direction from the text rather than from the chrome), `!packages/app/src/components/ui/**` (shadcn primitives are regenerated by `shadcn add`, so an edit there is overwritten on the next pull), and `!**/*.test.tsx` / `!**/*.dom.test.tsx`.

**Pre-rule backlog (ratchet pattern).** The 66 files that pre-date the rule carry a file-level `// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — …` header, same contract as `no-raw-html-interactive-element`: the comment list across the codebase IS the visible backlog, and review treats each header as a backlog marker rather than a free pass. Drain a file by swapping `ml`/`mr` → `ms`/`me`, `pl`/`pr` → `ps`/`pe`, `left`/`right` → `start`/`end`, then deleting the header — the rule starts firing again immediately, so a partial pass that misses one utility fails the gate. 66 of the 375 chrome files in scope carry a header (127 utilities in total), so the rule is live on the other 309 today.

The rule does NOT catch:

- **Class strings outside a class prop** — `{ containerClassName: 'bottom-3 left-3' }` as an object-literal property, or a module-level `const ROW = 'ml-2 flex'`. Five sites in the tree: four object-literal properties in `GraphLegend.tsx`, one const in `editor-tabs-chrome.ts`. A hand fix, not a rule — the name predicate keys on a JSX attribute, and widening it to every string-valued property is the false-positive surface the negative cases below the fixture's group 6 exist to bound.
- **Fractional insets** — `left-1/3` alongside the `left-1/2` the exclusion is aimed at. One site, and separating them costs more regex than it buys.
- **CSS declarations** — `margin-left:` in `globals.css` (25 sites) or inside a `unsafeCSS` template literal (6, all in the file-tree and skill-cluster shadow styles). A `language css` plugin would reach the stylesheet — verified working in Biome 2.4.15 — but not the template literals, and 24 of the 25 stylesheet sites style the editor or the rendered document, surfaces this rule exempts anyway. One chrome site remains: `.tabs-strip-add`.
- **Physical `border-*`, `rounded-*`, and `text-left`/`text-right`** — real direction hazards, outside this rule's margin/padding/inset scope.

**Scope** (`RULE_SCOPES['no-physical-direction-utility']` in [`scope.mjs`](scope.mjs)). Reading-direction discipline. The rule's only branch matches a JSX attribute, so the scope is `.tsx` alone — a `.ts` glob would be dead scope, not extra coverage. Exemptions: - packages/app/src/editor/** — ProseMirror/CodeMirror own their DOM and take per-string direction from the text rather than from the chrome (matches the no-raw-html-interactive-element exemption). - packages/app/src/components/ui/** — shadcn primitives are regenerated by `shadcn add`, so an edit here is overwritten on the next pull. - *.test.tsx / *.dom.test.tsx — fixtures aren't rendered chrome.

Included: `packages/app/src/**/*.tsx`, `packages/desktop/src/**/*.tsx`, `packages/plugin/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-physical-direction-utility.fixture.tsx`. Excluded: `packages/app/src/editor/**`, `packages/app/src/components/ui/**`, `**/*.test.tsx`, `**/*.dom.test.tsx`.

Rule: [`lint-plugins/ok-rules/rules/no-physical-direction-utility.mjs`](rules/no-physical-direction-utility.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-physical-direction-utility.fixture.tsx`](__fixtures__/no-physical-direction-utility.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-physical-direction-utility.uncached.test.mjs`](tests/no-physical-direction-utility.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-raw-route-hash-construction`

Sole route-hash builder. [`packages/app/src/lib/doc-hash.ts`](../../packages/app/src/lib/doc-hash.ts) owns the `#/` route prefix. Every other file in the app except [`packages/app/src/lib/app-route.ts`](../../packages/app/src/lib/app-route.ts) asks it for a hash — `hashFromDocPath`, `hashFromListedDoc`, `hashFromFolderPath`, `hashFromAssetPath`, `hashFromThreadId` or `encodeShareTargetForHash` — rather than joining a name onto the prefix itself. That includes a route query: `#/?thread=` joined to an id by hand fires the same way. `app-route.ts` only moves a route between its `#/` form and a Cloud page address. The `doc-hash.ts` builders or the browser already percent-encoded every name in that route, so it never joins a raw name.

**Why.** A doc or folder name reaches the router through `window.location.hash`, and the WHATWG fragment percent-encode set does not include `#`, `?` or `%`. A hash built by hand therefore hands those characters to `docNameFromHash` as routing syntax: it reads the text before the first one, so a leading `#` yields null and the app opens a New Tab instead of the document, while a `#` mid-name resolves silently to a truncation. The rule is structural rather than a set of fixes because the prefix is trivially easy to spell, so hand-built copies accumulate faster than they are found, and each one fails silently: the link is still built, it just points somewhere else.

**Scoped** (see the rule's `RULE_SCOPES` entry in [`scope.mjs`](scope.mjs)) to `packages/app/src/**/*.{ts,tsx}`, with `!packages/app/src/lib/doc-hash.ts` (the sanctioned builder), `!packages/app/src/lib/app-route.ts` (it only moves a route between its `#/` form and a Cloud page address, whose names the `doc-hash.ts` builders or the browser already percent-encoded, so it never joins a raw name) and `!**/*.test.{ts,tsx}` (tests write expected hashes as literals) excluded. `packages/server` builds preview URLs through its own `encodeDocName` and is out of scope.

Reading a hash is untouched: `hash.startsWith('#/')`, `hash === '#/'` and the bare `'#/'` content-root sentinel are comparisons, not constructions, and the fixture pins that they stay legal.

The rule matches a node's own source text, so a comment, JSX text or a regex literal spelling the shape cannot trigger it — the fixture pins all three. The rule does NOT catch: the prefix behind a named constant (`const P = '#/'; P + name`), which needs dataflow and has no occurrence today; `name + '#/'`, the prefix on the right of a concatenation, which does not build a route hash; a helper that takes the prefix as a parameter; and the read side, where [`editor/internal-link-helpers.ts`](../../packages/app/src/editor/internal-link-helpers.ts) still carries a hand-rolled parser — a different rule.

**Scope** (`RULE_SCOPES['no-raw-route-hash-construction']` in [`scope.mjs`](scope.mjs)). Sole route-hash builder. `lib/doc-hash.ts` owns the `#/` prefix; every other file in the app asks it for a hash. Building one by hand emits the doc name unescaped, and the browser leaves `#`, `?` and `%` alone in a fragment, so the parser reads them as routing syntax and the navigation lands somewhere else. Excluded: `lib/doc-hash.ts` itself (the sanctioned site), `lib/app-route.ts`, which only moves a route between its `#/` form and a Cloud page address, whose names the `doc-hash.ts` builders or the browser already percent-encoded, and tests, which build expected hashes as literals. `packages/server` has its own `encodeDocName` for preview URLs and is out of scope.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-raw-route-hash-construction.fixture.tsx`. Excluded: `packages/app/src/lib/doc-hash.ts`, `packages/app/src/lib/app-route.ts`, `**/*.test.ts`, `**/*.test.tsx`.

Rule: [`lint-plugins/ok-rules/rules/no-raw-route-hash-construction.mjs`](rules/no-raw-route-hash-construction.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-raw-route-hash-construction.fixture.tsx`](__fixtures__/no-raw-route-hash-construction.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-raw-route-hash-construction.uncached.test.mjs`](tests/no-raw-route-hash-construction.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-raw-route-hash-access`

Sole route reader. [`packages/app/src/lib/app-route.ts`](../../packages/app/src/lib/app-route.ts) owns where the app route lives: in `window.location.hash` on the desktop app and `ok start`, and in the path under `~/` on the Cloud web, for example `/acme/handbook/~/docs/onboarding`. Every other file reads, writes and follows the route through `currentRoute`, `pushRoute`, `replaceRoute`, `writeRouteWithoutNavigation` and `subscribeRoute`, and renders links through `routeHref`. The rule fires on a `window.location.hash` (or `globalThis`, `self` or `document` location) read or write, a `hashchange` listener added or removed, an `onhashchange` handler, and a route passed as the URL to `window.location.assign` or `replace`, or to `window.history.pushState` or `replaceState`. A route there is a call to a `hashFrom*` helper or `toInternalHashHref`, a value named `hash`, or a string or template that starts with `#`, also on either side of `??`, `||`, `&&` or `?:`. On 2026-11-01 it caught 11 of the 12 `location.assign` and `location.replace` route writes in `main`'s app source.

**Why.** On the web, the URL path identifies the page and the hash identifies a heading. Reading the hash alone misses page changes that desktop tests can pass.

The rule does NOT catch:

- A bare global `location.hash` without `window.`, because a router's `location` parameter has the same spelling and `main` has no such read today.
- `const { hash } = window.location`.
- A route held in a value of another name, for example `window.location.assign(href)`, because a sign-in or launcher navigation has the same shape. This is the one `main` route write of the 12 that the rule misses.
- A `location.assign` or `history.pushState` call without `window.` or another global in front, and `window.location.href = …`. `main` has neither for a route.
- A route passed to `window.open`. The rule does not check `window.open`, and a route usually reaches it in a value such as `url`, which a served file URL also passes through, so a check by name could not tell them apart. On the Cloud web a raw `#/` route opens the current page again in the new tab; pass it through `routeHref` first, as `editor/asset-dispatch/dispatcher.ts` does.

**Scope** (`RULE_SCOPES['no-raw-route-hash-access']` in [`scope.mjs`](scope.mjs)). Excluded: `lib/app-route.ts` itself (the sanctioned site), `editor/components/Tabs.tsx`, which reads a heading fragment and not a route, and tests and their shared helpers, which set up and read addresses directly.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-raw-route-hash-access.fixture.tsx`. Excluded: `packages/app/src/lib/app-route.ts`, `packages/app/src/editor/components/Tabs.tsx`, `**/*.test.ts`, `**/*.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`.

Rule: [`lint-plugins/ok-rules/rules/no-raw-route-hash-access.mjs`](rules/no-raw-route-hash-access.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-raw-route-hash-access.fixture.tsx`](__fixtures__/no-raw-route-hash-access.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-raw-route-hash-access.uncached.test.mjs`](tests/no-raw-route-hash-access.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-raw-time-parse`

App times go through the time modules. API reply times arrive as RFC 3339 strings. [`packages/app/src/lib/time.ts`](../../packages/app/src/lib/time.ts) is the one place that reads one (`toDate`, `msSince`, `msUntil`, `toIsoString`, behind `compareTimes`), and [`packages/app/src/lib/time-display.ts`](../../packages/app/src/lib/time-display.ts) is where new code shows one (`timeAgo`, `timeBefore`, `absoluteTime`). Everywhere else, the rule fires on `Date.parse(...)`; on `new Date(...)` of a string literal, of a date-like template, or of a field named as an API time; on a relational comparison (`<`, `>`, `<=`, `>=`) where either side is such a field; and on `localeCompare` where either side is one. A date-like template is one with no substitutions, or one whose first literal chunk begins with a date. Matching is by field name alone, whatever the value's type, so an epoch-millisecond field whose name collides with one below leaves the rule's reach by carrying its unit (`retryAt` became `retryAtMs`). The names it knows are a closed list that a new API time name must join deliberately: `createdAt`, `updatedAt`, `publishedAt`, `unpublishedAt`, `sharedAt`, `expiresAt`, `deletedAt`, `lastOpenedAt`, `trialEndsAt`, `endsAt`, `dueAt`, `readOnlyAt`, `approvedAt`, `removedAt`, `occurredAt`, `contentModifiedAt`, `sampledAt`, `retryAt`, `importedAt`, `placedAt`, `serverTime`, `asOf`, `iso`, `timestamp`, `modified`, `since`, and any name ending in `Iso` or `_at`.

**Why.** A text comparison of two RFC 3339 times orders them wrongly when their fractional seconds differ in length (`…44.5Z` sorts before `…44Z`), and `Date.parse` leaves fractions longer than three digits to the engine. The shared time helpers handle both cases. `Date.now()` and arithmetic on epoch-millisecond numbers are not times in this sense and never fire.

The rule does NOT catch:

- A time read through a value the rule cannot name, such as a function parameter, a destructured local renamed away from the field, or a value typed as a plain `string`. Review covers these: a handler that receives an API time must convert it once at its entry with `toDate`.
- An API time whose name is not on the list, such as `lastActiveAt`. Review covers these.
- A template with substitutions whose first literal chunk does not begin with a date, such as ``new Date(`${date}T00:00:00Z`)``. Review covers these.
- Showing a time. No check covers display, and the `Intl` formatters that predate this rule, such as the invitation cell's, are review-owned.
- Strings parsed by a date-only library in the frontmatter widgets (`date-fns`), which handle calendar dates rather than instants.
- The sanctioned modules themselves, which the scope excludes.

**Scope** (`RULE_SCOPES['no-raw-time-parse']` in [`scope.mjs`](scope.mjs)). The app's two time modules are the sanctioned homes, tests are excluded, and the rule's own fixture is included so its test can fire.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-raw-time-parse.fixture.tsx`. Excluded: `packages/app/src/lib/time.ts`, `packages/app/src/lib/time-display.ts`, `**/*.test.ts`, `**/*.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`, `**/tests/**`.

Rule: [`lint-plugins/ok-rules/rules/no-raw-time-parse.mjs`](rules/no-raw-time-parse.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-raw-time-parse.fixture.tsx`](__fixtures__/no-raw-time-parse.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-raw-time-parse.uncached.test.mjs`](tests/no-raw-time-parse.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-blocking-error-box`

Desktop error reporting. No code under `packages/desktop/src` calls `showErrorBox` on Electron's `dialog`, or on anything shaped like it. Errors are shown with `showErrorDialog` from [`packages/desktop/src/main/error-dialog.ts`](../../packages/desktop/src/main/error-dialog.ts), an async `showMessageBox` attached to a parent window.

**Why.** `dialog.showErrorBox` is synchronous and takes no parent window. On Linux it runs `gtk_dialog_run`, which holds the main thread in a nested GTK loop until someone presses its button. With no parent, the window manager can stack the dialog behind the window it is reporting on, and the dialog has no taskbar entry, so nothing on screen shows it is still open. That can leave the Project Navigator on "Opening <folder>…" indefinitely: the `ok:project:open` reply cannot leave the main process. SIGTERM can also be delayed, because both Chromium's shutdown task and the app's Node signal handler wait for the main loop. `showMessageBox` with a parent stays above that window, and the main loop keeps running while it is open.

**Scoped** (see the rule's `RULE_SCOPES` entry in [`scope.mjs`](scope.mjs)) to `packages/desktop/src/**/*.ts`, the only package that runs in Electron's main process. `**/*.test.ts` and `**/*.test-helper.ts` are excluded, because tests stub the method by name.

The rule matches a call of a non-computed `.showErrorBox` member, whatever the receiver: `dialog`, `electron.dialog`, or an injected dialog host. It does NOT catch a bare `showErrorBox(...)` identifier, a computed `dialog['showErrorBox'](...)`, or a reference taken without calling it (`const f = dialog.showErrorBox`). Those shapes have no realistic occurrence.

**Opting out.** There is no sanctioned use after `app` is ready. Before `ready`, Electron prints the error box to stderr on Linux instead of showing it, so even an early-boot error needs a different reporting path.

Rule: [`lint-plugins/ok-rules/rules/no-blocking-error-box.mjs`](rules/no-blocking-error-box.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-blocking-error-box.fixture.tsx`](__fixtures__/no-blocking-error-box.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-blocking-error-box.uncached.test.mjs`](tests/no-blocking-error-box.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-unconverted-git-pathspec`

Git pathspec discipline. Fires on a hand-written `'--'` string literal in an array literal, or as a direct argument of a `.raw(...)` varargs call, anywhere under `packages/{core,server,cli,desktop}/src/**` — unless the argv's leading non-flag token is one of the five verbs whose `--` operands are not pathspecs. The array branch consults no git token of any kind; see the over-catch note below. The tail after the separator is built with `pathspecArgs(paths)` from [`packages/core/src/git-pathspec.ts`](../../packages/core/src/git-pathspec.ts), which emits the separator and the `:(literal)` conversion together.

**Why.** git parses a pathspec argument position as a pattern language, and `--` does not disable that parsing: it stops option parsing only. A filesystem path handed over bare is therefore reinterpreted whenever its first path segment carries a metacharacter. A doc named `:colon.md` can stop a push, a doc named `:!bang.md` reads as exclusion magic and is silently subtracted from the set it was meant to join, and a wildcard-named skill directory makes `ls-files --error-unmatch` report an untracked file as tracked. Every pathspec operand now goes through `pathspecArgs`.

For example, [`gitTracked`](../../packages/server/src/skill-provenance.ts) passes `['ls-files', ...pathspecArgs([rel])]` to `readBrainGit`. For a file named `:colon.md`, the helper produces `['--', ':(literal):colon.md']`.

**A fail-closed allowlist, not suppressions.** Five verbs take `--` operands that genuinely are not pathspecs, and the rule carries them in `NON_PATHSPEC_VERBS` rather than asking the production files that use them to suppress it: `hash-object` takes file arguments, `clone` takes a URL and a directory, `worktree add` takes a commit-ish, `mv` takes literal source and destination paths (verified against real git 2.49.0: `git mv -- ':(literal):colon.md' moved.md` reports `fatal: bad source, source=:(literal):colon.md, destination=moved.md`, so converting that operand would break a case-only rename), and `update-index` takes literal file names (verified against real git 2.50.1: with `lit.md` staged, `git update-index --force-remove -- ':(literal)lit.md'` exits 0 and leaves `lit.md` in the index, and `git update-index --force-remove -- 'sub/*'` leaves `sub/tracked.md` in the index, so neither the magic word nor a wildcard is parsed). That verification covers `--force-remove`. No production code calls `update-index` today. The allowlist entry is verb-wide, and `update-index --again` does parse its `--` operands as pathspecs (verified against real git 2.50.1: with `sub/tracked.md` and `other.md` both staged ahead of `HEAD` and then modified again, `git update-index --again -- 'sub/*'` refreshes `sub/tracked.md` and leaves `other.md` at its earlier blob, so the wildcard matched). Nothing calls `--again` today, so nothing is unprotected; an author who adds one needs `pathspecArgs` for its operands and will not be reminded by this rule. `update-index` still needs the separator, which is why it is on this list rather than off the rule's radar: without it, a staged path named `-foo.md.tmp.<uuid>` reports `error: unknown switch 'f'`-class option parsing instead of being removed. This README treats an `oxlint-disable` header as a backlog marker, so a permanent legitimate use is a semantic mismatch there. The verb is resolved positionally — the first token that is not a flag, skipping the value of a `-c` / `-C` pair, so `clone` is still recognised behind a `-c core.symlinks=false` prefix — rather than by membership anywhere in the argv, so a path operand or a commit message that happens to read `mv` cannot exempt the argv it sits in. Each argv array is judged on its own: an array of argvs is not flattened into one bag, so one allowlisted row cannot disarm its siblings. The polarity is deliberate: a verb the rule has never seen fires rather than silently passing, so a new git surface is opted in by a reviewer rather than by omission.

**Scope** (`RULE_SCOPES['no-unconverted-git-pathspec']` in [`scope.mjs`](scope.mjs)). The four packages that build git argvs today. `git-pathspec.ts` is excluded because it is the one sanctioned emitter of the separator. Tests and test helpers are excluded per the `no-raw-html-interactive-element` precedent: fixture code that seeds a hostile filename deliberately passes a correct `:(literal)` pathspec by hand, and that is the control proving git can do the right thing, not a production argv.

Included: `packages/core/src/**/*.ts`, `packages/server/src/**/*.ts`, `packages/cli/src/**/*.ts`, `packages/desktop/src/**/*.ts`, `lint-plugins/ok-rules/__fixtures__/no-unconverted-git-pathspec.fixture.tsx`. Excluded: `packages/core/src/git-pathspec.ts`, `**/*.test.ts`, `**/*.test-helper.ts`.

The rule does NOT catch:

- **A pathspec without `--`.** The rule looks for a literal separator, so it misses `['ls-files', rel]`.
- **`GIT_LITERAL_PATHSPECS` / `--literal-pathspecs`.** Under that setting git takes the string `:(literal)x` as a filename and matches nothing, so it is mutually exclusive with everything this rule steers callers toward. Nothing detects it; adopting it would silently break every converted operand in the tree. An operator who already exports it can restore magic parsing per invocation with `git --no-literal-pathspecs` (shipped in git 1.8.2, so it predates this project's `MIN_GIT_VERSION` floor rather than being bounded by it) or `GIT_LITERAL_PATHSPECS=0`.
- **A separator assembled at runtime** — a variable, a template literal, or a concatenation holding `--`. No single node carries the value. Defeatable on purpose rather than by accident.
- **A literal `'--'` passed directly to a function or method other than `.raw(...)`.** The rule checks argument arrays separately, regardless of which function receives them.
- **Whether the operand was already converted.** The rule enforces the boundary, not the spelling — double conversion is closed at compile time instead, by `toPathspec`'s parameter type and `pathspecArgs`'s branded return type both rejecting an already-converted argument. That closure is pinned inside the typecheck program by [`packages/core/src/git-pathspec.type-tests.ts`](../../packages/core/src/git-pathspec.type-tests.ts); a `*.test.ts` file cannot carry the pin, because every package tsconfig excludes tests from the program and an unevaluated `@ts-expect-error` reds nothing.

It also over-catches, in the same direction. The array branch fires on any array literal in those packages holding a bare `'--'`, git argv or not, so `const seps = ['--', '=='];` draws a diagnostic whose message names `pathspecArgs`. That is the price of the polarity above: a predicate narrow enough to prove an array is a git argv would also let an unrecognised git surface through.

The behavioural backstop is the `real git selection` cases in [`packages/core/src/git-pathspec.test.ts`](../../packages/core/src/git-pathspec.test.ts), which run real git over hostile filenames through `pathspecArgs`.

Rule: [`lint-plugins/ok-rules/rules/no-unconverted-git-pathspec.mjs`](rules/no-unconverted-git-pathspec.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-unconverted-git-pathspec.fixture.tsx`](__fixtures__/no-unconverted-git-pathspec.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-unconverted-git-pathspec.uncached.test.mjs`](tests/no-unconverted-git-pathspec.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-sentinel-signal-target`

Owned-process signalling. `process.kill(target, signal)` — and the desktop test-support reaper seam `signalOwnedGroup` / `signalOwnedPids` / `reapOwnedTree` when no sender is injected (that seam is not in this tree yet; the rule covers it ahead of time so the gate is in place the day it lands) — never receive a target that is (a) a literal `0`, `1` or `-1`, (b) a `?? <n>` / `|| <n>` fallback to a number, or (c) a parse of text — `Number(...)`, `parseInt(...)`, `parseFloat(...)`, or the `Number.` spellings of the latter two. A signal-`0` liveness probe (`process.kill(pid, 0)`) sends nothing and is exempt, whatever the target.

**Why.** On POSIX, `kill(0, sig)` signals the caller's whole process group, `kill(-1, sig)` every process the user owns, and `kill(-pid, sig)` a group. On 2026-09-20 and 21 a desktop unit test killed every process on a developer's Mac three times, Terminal included: it called `signalOwnedGroup(1, 'SIGKILL')` to prove a guard refused it, a mutation loop had weakened the guard to `pid > 0`, and `process.kill(-1, …)` went through. The mutation loop was killed before its own revert step, so the mutant stayed on disk and every later run of the suite repeated the kill. The same sentinel shape was already live on `main`: `process.kill(pid ?? 0, 'SIGKILL')` in a test reaper, and `process.kill(Number(readFileSync(pidFile)), 'SIGKILL')` in a `finally` — an empty pidfile parses to `0`. Both shipped green: nothing in `pnpm lint` or `pnpm check` looked at what a kill was fed. Canonical prose: the "Never signal a pid you did not spawn" STOP rule in the workspace `AGENTS.md`; this rule encodes its decidable subset.

**Sanctioned shapes.** Every shape in this list works on this head and needs no seam; only the injected sender below waits on one.

- **Signal the handle you spawned** — `child.kill(signal)`.
- **Or a pid you took from that handle** — `child.pid`, wrapped or negated for its group, only while the handle has not reported exit, checked in the same turn as the signal. Negation reaches a group only if you spawned it detached, since `-pid` addresses the group whose pgid is that pid and an ordinary child leads none; on a non-detached child it raises `ESRCH`, which a `catch {}` around the kill turns into a surviving process.
- **Or that group after the handle reports exit, only while its lifeline holds it.** The maintainers' gate tooling, which the public mirror does not carry, starts each gate step under a guard that forks a lifeline watcher into the step's process group before it runs the step. While that watcher, a live member, holds the group, no other group can take its pgid, so the step's supervisor may still signal `-child.pid` after the step's first process exits. Once the lifeline has closed or been released, the group is no longer a target. The server's ACP terminals (`packages/server/src/acp/terminals.ts`) fork the same kind of lifeline into each terminal command's group on macOS and Linux, but their supervisor signals `-child.pid` only before the command exits; after that, only the lifeline signals the group: `kill -s TERM 0`, a two-second grace, then `kill -s KILL 0`.
- **The lifeline's own `kill -s KILL 0`, and in the ACP terminals the `kill -s TERM 0` before it.** That watcher ends the group it belongs to with `kill -s KILL 0` when its supervisor's end of the lifeline closes. An ACP terminal's lifeline first sends its group `kill -s TERM 0` and waits two seconds, so a process the command left running can exit cleanly; when the supervisor's own SIGTERM, sent while the command was still running, has already had that grace, the supervisor asks the lifeline for `kill -s KILL 0` alone. These are the only signals to a literal `0` the STOP rule allows. This bullet and the one above it are the only acts the rule allows beyond signalling a handle before it exits.
- **Negation is not laundering.** `-<expr>` is judged by exactly the same tests as `<expr>`, so a negated `?? <n>` fallback fires just as the bare fallback does, and only a pid already taken from a handle survives the minus sign.
- **Filter a nullable pid out of a list** instead of substituting a sentinel.
- **A pid parsed from a file or a `ps` row is not a signal target**, because `isValidLockPid()` checks its range, not its owner. Stop that process through its owner, or report it. Two exceptions are sanctioned, and both re-check the process's identity right before each signal; a pid reused by another process fails that check and is never signalled. The first is a `server.lock` pid at the one site that signals a server through its lock, `runStop` (`packages/cli/src/commands/stop.ts`); the desktop app only asks a server to retire through `/v1/local/server/retire`. `runStop` signals only after `assessLockHolder` (`packages/server/src/process-identity.ts`) reads the pid's current holder as the process that wrote the lock, immediately before every signal, and refuses otherwise. A new site that stops a server through its lock asks it to retire or routes through `runStop`, rather than adding its own kill. The second is a record that also captured the process's OS start time: re-read that start time right before each signal and send nothing unless it still matches, as the Cloud background-process registry does.

**The reaper seam is what is absent.** `signalOwnedGroup`, `signalOwnedPids`, `reapOwnedTree` and `recordingSignalSender` have no definition on this head, so the seam's own sanctioned shape — an injected sender — is the one thing you cannot write here yet. Once the seam lands, a guard test that must feed it a sentinel passes `recordingSignalSender().send` — not the recorder itself — in the sender slot, which is the third argument to `signalOwnedGroup` and `signalOwnedPids` but the fourth to `reapOwnedTree`, and asserts the recorded calls. The rule stops firing only when a real sender value occupies that slot: passing `undefined` or `void 0` explicitly injects nothing and still fires, and passing `process.kill` itself is no escape either.

The rule does NOT catch:

- **A sentinel held in a variable** (`const target = 1; process.kill(target, …)`) or a `ps`-parsed pid that reaches a kill through an untyped variable — data flow the untyped AST cannot see, left to the STOP rule and review.
- **A guard weakened inside the seam** — that is what the seam's injected sender exists for, since the mutant then fails a test instead of the host.
- **Whether a pid taken from a handle is signalled while that handle is still unreaped**: a handle's pid, negated or not, passes whatever the child's state (fixture n2, n3, n12); lifecycle is data flow the AST cannot see, left to the STOP rule and review until a seam that takes held, unreaped handles lands on `main`.
- **Anything `oxlint.config.ts` excludes from selection** — `ignorePatterns` drops `/reports/**` and `/specs/**` before any rule sees them, and naming such a file positionally on the command line does not override it. Those two trees hold 164 executable `.ts`/`.mjs`/`.js` files, 4 of which call `process.kill` today; they are the local spike-harness class of script this incident came from, and no oxlint rule reaches them. See [§3 of the authoring guide](#3-scope-it-if-it-is-not-workspace-wide) for the measurement.

**Unscoped** (workspace-wide in the scope table's sense — it carries no `RULE_SCOPES` entry and sits in `UNSCOPED_RULES` in [`scope.mjs`](scope.mjs), so nothing here narrows it; selection still excludes the trees named just above): a fabricated signal target is wrong in every package, and in test code most of all.

**Opting out.** There is no legitimate sentinel signal target. A liveness probe is already exempt by its signal argument; anything else is fixed at the source, not suppressed.

Rule: [`lint-plugins/ok-rules/rules/no-sentinel-signal-target.mjs`](rules/no-sentinel-signal-target.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-sentinel-signal-target.fixture.tsx`](__fixtures__/no-sentinel-signal-target.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-sentinel-signal-target.uncached.test.mjs`](tests/no-sentinel-signal-target.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-config-dir-literal`

Config-dir path discipline. Reports a string literal, a template literal, or a regex literal that spells the config dir as a path segment, `.openknowledge` or the retired `.open-knowledge` or `.ok`, in production source. Build the path from `OPENKNOWLEDGE_DIR` in [`packages/core/src/constants/openknowledge-dir.ts`](../../packages/core/src/constants/openknowledge-dir.ts), as `join(root, OPENKNOWLEDGE_DIR, ...)` or `join(homedir(), OPENKNOWLEDGE_DIR, ...)`, and test a segment with `isReservedConfigSegment(segment)`, which matches all three names case-insensitively. `RETIRED_HYPHENATED_CONFIG_DIR` and `RETIRED_CONFIG_DIR` exist only for the reserved-name check and for moving or recognizing what earlier versions wrote.

**Why.** The config dir moved from `.ok` to `.open-knowledge` as a clean break, then to `.openknowledge`. Every hand-spelled copy of the name is a place the move can miss, and a missed one either writes state where nothing reads it or reads state nothing writes. One constant turns the next move into a one-line change.

**What counts as a segment.** In a string, the name must sit at the start or after a `/` or `\`, and end the string or run into a `/` or `\`. So `'.ok'`, `'.ok/config.yml'`, `'~/.ok/bin'`, `'**/.ok/**'` and `'C:\\Users\\a\\.ok\\bin'` fire, and `'.okrc'`, `'skill.ok.lock'`, `'.git/ok/'`, `'response.ok'` and `'urn:ok:error:x'` do not. Each chunk of a template literal is judged the same way, so `` `${prefix}.ok/templates/${name}` ``, `` `${sep}.ok${sep}` `` and `` `${name}.ok` `` fire, and `` `${name}.ok.lock` `` does not. A chunk that is the name alone reads the same whether the interpolation before it holds a separator or a file stem, so both fire. A regex literal fires on an escaped `\.ok`, `\.open-knowledge` or `\.openknowledge` that no identifier character precedes and no word character or hyphen follows, so `/(^|\/)\.ok(\/|$)/` fires and `/res\.ok/` and `/\.okay/` do not. Matching is case-insensitive, because `.OK` and `.ok` are one dir on a case-insensitive filesystem.

**Copy is exempt.** A template literal tagged with the Lingui `t` or `msg` macro is user-facing prose that names the dir, not a path the code builds, so it does not fire.

**Severity.** `error`. A hand-spelled config dir in scope is refused by `lint:oxlint` in the CI lint job.

**Scope** (`RULE_SCOPES['no-config-dir-literal']` in [`scope.mjs`](scope.mjs)). Included: `packages/*/src/**/*.ts`, `packages/*/src/**/*.tsx`, `packages/*/src/**/*.mts`, and the rule's fixture. Excluded: `packages/core/src/constants/openknowledge-dir.ts`, which defines the names; `**/*.test.ts`, `**/*.test.tsx`, `**/*.test.mts`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`, `**/*.e2e.ts`, `**/*.type-tests.ts` and `packages/**/fixtures/**`, because a test pins the on-disk name it expects. Test trees outside `src/`, such as `packages/app/tests/**`, are out of scope because no include reaches them.

The rule does NOT catch:

- **A name assembled at runtime**, such as `'.' + 'ok'` or a variable holding the name.
- **JSX text and comments**, which are not literals.
- **Anything outside `packages/*/src`**, including package `scripts/`, build config, docs, and plain `.mjs` and `.js` files.

Rule: [`lint-plugins/ok-rules/rules/no-config-dir-literal.mjs`](rules/no-config-dir-literal.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-config-dir-literal.fixture.tsx`](__fixtures__/no-config-dir-literal.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-config-dir-literal.uncached.test.mjs`](tests/no-config-dir-literal.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-personal-settings-store-import`

Only the background process writes this computer's settings and saved themes: the file `settings.yml`, which holds your settings and settings kept on this device, and the saved-theme files in the product's home folder. The rule reports a use, by name, of the store's write code outside the background process's code: `thisComputersSettingsFile`, from core's `background-host/personal-settings.ts`, the one module that names the file; `createThisComputersSettings`, the store in the endpoint's `me-settings.ts`; `createDeviceSettings`, the device resource, and `createDeviceBrainSectionSettings`, the resource over one brain's section, both in `device-settings.ts`; `createDeviceBrainSettings`, the resource for one brain on this device in `device-brain-settings.ts`; `saveSavedTheme`, `updateSavedTheme` and `deleteSavedTheme` in the server's `saved-themes-write.ts`; and `savedThemesInFolder`, the adapter that exposes those writes in `saved-themes-answers.ts`. It fires on each name wherever it is imported or re-exported by name, accessed as a property of any object or module (a computed access with the name as a string included), or destructured as a key.

**Why.** Where a change goes depends on who is signed in: with an account, to the account on the Cloud; with nobody, to these files. Only the background process decides that, in one place. A program that wrote these files itself while an account was signed in would change values no read answers, and the person would see nothing happen. Settings kept on this device follow no account, but they are kept in the same file, and it has one writer: the background process, whose device resource checks each change against the list and sends `settings` after storing it. Other programs read the values through the background process's `/v1/local/me/settings`, `/v1/local/device/settings` and `/v1/local/device/brains/{brainKey}/settings`, or, for the two startup consumers only, with `readSettingsAtStart`, as the [startup-reader rule](#no-personal-settings-startup-reader-import) enforces. [The endpoint's README](../../packages/cli/src/background-host/endpoint/README.md#your-settings-on-this-computer) says where the values are kept and who writes them.

**Severity.** `error`. A use in scope is refused by `lint:oxlint` in the CI lint job, for every kind in scope.

**Scope** (`RULE_SCOPES['no-personal-settings-store-import']` in [`scope.mjs`](scope.mjs)). Every package's production source, except the background process's code, the modules that define or re-export the guarded names, and tests, which build the store to test it.

Included: `packages/*/src/**/*.ts`, `packages/*/src/**/*.tsx`, `packages/*/src/**/*.mts`, `packages/*/src/**/*.cts`, `packages/*/src/**/*.js`, `packages/*/src/**/*.jsx`, `packages/*/src/**/*.mjs`, `packages/*/src/**/*.cjs`, `lint-plugins/ok-rules/__fixtures__/no-personal-settings-store-import.fixture.tsx`. Excluded: `packages/cli/src/background-host/**`, `packages/core/src/background-host/personal-settings.ts`, `packages/core/src/background-host/index.ts`, `packages/core/src/server.ts`, `packages/server/src/saved-themes-write.ts`, `packages/server/src/saved-themes-answers.ts`, `packages/server/src/index.ts`; `**/*.test.<kind>` and `**/*.test-helper.<kind>` for each of the eight kinds above; `**/*.type-tests.ts`, `**/*.type-tests.tsx`, `**/*.e2e.ts`.

**Opting out.** There is no second writer to allow: a program that needs to change settings or saved themes uses the background process’s `/v1/local/me/settings` family, its `/v1/local/device/settings` resource or its `/v1/local/device/brains/{brainKey}/settings` resource. Still, the rule can be switched off in a line today: an `oxlint-disable-next-line ok/no-personal-settings-store-import` above the import, or an `oxlint-disable` naming the rule at the top of a file, silences it, with a reason after `--` or without one, and neither the lint run nor the comment sweep refuses it. A directive that names no rule silences it too: an `oxlint-disable-next-line` above the import, or an `oxlint-disable` at the top of a file. Review is what catches one.

The rule does NOT catch:

- **A name reached at run time**, such as a computed member through a variable, which the fixture keeps as a negative case.
- **A computed member written as a template literal**, such as ``core[`thisComputersSettingsFile`]``.
- **The file's name spelled by hand** and joined to the home folder: nothing checks the name itself.
- **Anything outside `packages/*/src`**, such as a package's `scripts/` or build config.

Rule: [`lint-plugins/ok-rules/rules/no-personal-settings-store-import.mjs`](rules/no-personal-settings-store-import.mjs). Fixture: [`lint-plugins/ok-rules/__fixtures__/no-personal-settings-store-import.fixture.tsx`](__fixtures__/no-personal-settings-store-import.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-personal-settings-store-import.uncached.test.mjs`](tests/no-personal-settings-store-import.uncached.test.mjs), with its read declaration [`no-personal-settings-store-import.reads.mjs`](tests/no-personal-settings-store-import.reads.mjs). Names table, which the rule and its test both import: [`personal-settings-store-forms.mjs`](personal-settings-store-forms.mjs). The test fails when a guarded name stops being a value export of the module the table gives. See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.


### `no-personal-settings-startup-reader-import`

Only the desktop main process and the CLI's report language read personal settings directly at start. The rule reports `readSettingsAtStart` from core's `background-host/personal-settings.ts`, exported through `@inkeep/openknowledge-core/server`, anywhere else in production source. It recognizes named imports and re-exports, property access (including a computed string literal), and destructuring, through any module or object.

**Why.** These two consumers need theme or language before the background process can answer. Other consumers, including the background process's own code, read through the `/v1/local/me/settings` family so the background process decides whether this computer's file or the account supplies the values. The startup reader writes nothing; its narrow exception is separate from the [store-writing rule](#no-personal-settings-store-import), whose scope permits the background process.

**Severity.** `error`, enforced by `lint:oxlint`.

**Scope** (`RULE_SCOPES['no-personal-settings-startup-reader-import']` in [`scope.mjs`](scope.mjs)). Every package's production source in the eight kinds `ts`, `tsx`, `mts`, `cts`, `js`, `jsx`, `mjs` and `cjs`, plus this rule's fixture. The two consumers are listed together in `STARTUP_READER_IMPORTERS` beside the guarded name in [`personal-settings-reader-forms.mjs`](personal-settings-reader-forms.mjs): `packages/desktop/src/main/personal-settings.ts` and `packages/cli/src/report-language.ts`. No folder is exempt. The definition (`packages/core/src/background-host/personal-settings.ts`) and its re-exports (`packages/core/src/background-host/index.ts`, `packages/core/src/server.ts`) are excluded, as are `**/*.test.<kind>`, `**/*.test-helper.<kind>`, `**/*.type-tests.ts`, `**/*.type-tests.tsx` and `**/*.e2e.ts`.

**Opting out.** A new consumer uses the background process's family. A lint suppression can silence the rule, as with the store-writing rule; review must refuse an extra direct reader.

The rule does NOT catch names computed at run time, computed template literals, a file path spelled by hand, or source outside `packages/*/src`. A longer name, an object-literal key, a string value and a local export without a source are not a use of the guarded reader and stay quiet.

Rule: [`no-personal-settings-startup-reader-import.mjs`](rules/no-personal-settings-startup-reader-import.mjs). Fixture: [`no-personal-settings-startup-reader-import.fixture.tsx`](__fixtures__/no-personal-settings-startup-reader-import.fixture.tsx). Test: [`no-personal-settings-startup-reader-import.uncached.test.mjs`](tests/no-personal-settings-startup-reader-import.uncached.test.mjs), with its [read declaration](tests/no-personal-settings-startup-reader-import.reads.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement).

### `no-hand-rolled-test-file-suffix`

Scanners classify test-only TypeScript through [`isTestOnlySourceFile`](../../test-support/test-only-source-file.mjs). Its [predicate tests](../../test-support/test-only-source-file.uncached.test.mjs) pin the supported naming families and direct Node import. Local suffix checks omitted helpers and type checks and caused false production-code findings. This section is the canonical scanner rule; keep it and the implementation aligned when either changes.

The default predicate includes Vitest tests, test helpers, type checks and Playwright files. Pass `vitest`, `helper`, `typecheck` or `playwright` when selecting one kind. A scanner selecting runnable tests must retain its runner and extension limits; test-only does not mean runnable by Vitest. The `.uncached.test.ts` form is already covered by `.test.ts`. TSX variants share their TS family.

The rule flags literal suffix checks with `endsWith` or `includes`, test-kind infix checks with `includes`, and direct literal suffix regexes used by `test`, `exec`, `match` or `search`. It recognizes static templates and computed method names. It leaves extension checks, full basenames, glob declarations, source-text extraction, regex replacement, and mixed JavaScript/TypeScript runner-discovery regexes alone. It does not trace aliases, computed suffixes, hoisted regexes or arbitrary equivalent regex expressions.

Included: `**/*.ts`, `**/*.tsx`, `**/*.mts`, `**/*.cts`, `**/*.js`, `**/*.jsx`, `**/*.mjs`, `**/*.cjs`. Excluded: `test-support/test-only-source-file.mjs`.

The shared module owns the definition. Scanners that deliberately inspect test helpers retain that scope rather than inheriting the production default.

The fixture pairs 15 violations with adjacent negatives. The self-test also plants a check and its shared-predicate replacement side by side under `scripts/`, lints both with the real lint configuration in one invocation, expects the diagnostic on the planted check alone, and removes both files. One invocation pays the type-aware startup once rather than once per file. The rule and its self-test run in the existing lint and uncached test jobs.

Rule: [`no-hand-rolled-test-file-suffix.mjs`](rules/no-hand-rolled-test-file-suffix.mjs). Fixture: [`no-hand-rolled-test-file-suffix.fixture.tsx`](__fixtures__/no-hand-rolled-test-file-suffix.fixture.tsx). Test: [`no-hand-rolled-test-file-suffix.uncached.test.mjs`](tests/no-hand-rolled-test-file-suffix.uncached.test.mjs).

### `no-unchecked-page-list-double`

An app dom test that mocks `PageListContext` hands its consumers a page-list double in place of `PageListProvider`. The contract that double stands in for, `PageListContextValue` in [`PageListContext.tsx`](../../packages/app/src/components/PageListContext.tsx), is not exported, and test files sit outside the app's tsc program, so no compiler checks a double against it. A field added to the contract then reaches none of the hand-written doubles, and a consumer that reads the field throws when a test renders it with one. The check that does see those doubles is `expectPageListDoublesToConform(...)` in [`page-list-contract.test-helper.ts`](../../packages/app/src/components/page-list-contract.test-helper.ts): it renders each hook it is given after every test and fails the file when a value misses a declared field or holds the wrong kind. It covers only the hooks a file names, so this rule requires the name for every hook the file doubles. The fix is the one the message names: "build the double with pageListDouble and name each doubled hook in expectPageListDoublesToConform(...)". `pageListDouble` lives in [`page-list-double.test-helper.ts`](../../packages/app/src/components/page-list-double.test-helper.ts), which app tsc compiles against the contract.

**What counts as a mock.** A `vi.mock`, `vi.doMock`, `vitest.mock` or `vitest.doMock` call whose first argument is a string, or `import()` of a string, whose last path segment is `PageListContext`, with or without a `.ts` or `.tsx` extension. `@/components/PageListContextMenu` and other modules that export a `usePageList` of their own do not count.

**What counts as doubling a hook.** A `usePageList` or `useOptionalPageList` key anywhere inside the mock's inline factory. A factory passed by reference, or no factory at all, counts as doubling both, because the rule cannot see what it returns. A factory whose only key is `PageListProvider` doubles neither hook, and neither do hooks a factory spreads in from `importOriginal()`, which are the real ones. The two names mirror the oracle's closed `PageListHook` union, so a third page-list hook needs both updated.

**What counts as a pin.** A string argument of an `expectPageListDoublesToConform(...)` call anywhere in the same file. The rule reports once per mock, on the mock call, naming the doubled hooks no pin names.

The rule does NOT catch a mock whose module argument is a variable, a template literal or a path with a query suffix, or a hook supplied through a spread object. It does not check what a double holds: the pin and `pageListDouble`'s type check do that. A pin called through a namespace import, or with a hook name held in a variable, is not read, so the rule fires on a file that is in fact pinned; name the hook as a string literal in a direct call.

Scoped to the app dom tier because the pin renders the hook with `renderHook` and needs jsdom. No unit-tier test mocks `PageListContext`.

Included: `packages/app/src/**/*.dom.test.ts`, `packages/app/src/**/*.dom.test.tsx`, `packages/app/tests/**/*.dom.test.ts`, `packages/app/tests/**/*.dom.test.tsx`, `lint-plugins/ok-rules/__fixtures__/no-unchecked-page-list-double.fixture.tsx`, `lint-plugins/ok-rules/__fixtures__/no-unchecked-page-list-double.unpinned.fixture.tsx`.

The first fixture pins `useOptionalPageList` and pairs three mocks that double `usePageList` with five adjacent shapes that must not fire. The second plants the pre-fix mock of `asset-local-render.dom.test.tsx`, a hoisted `useOptionalPageList` double in a file with no pin, and must fire exactly once.

Rule: [`lint-plugins/ok-rules/rules/no-unchecked-page-list-double.mjs`](rules/no-unchecked-page-list-double.mjs). Fixtures: [`lint-plugins/ok-rules/__fixtures__/no-unchecked-page-list-double.fixture.tsx`](__fixtures__/no-unchecked-page-list-double.fixture.tsx), [`lint-plugins/ok-rules/__fixtures__/no-unchecked-page-list-double.unpinned.fixture.tsx`](__fixtures__/no-unchecked-page-list-double.unpinned.fixture.tsx). Test: [`lint-plugins/ok-rules/tests/no-unchecked-page-list-double.uncached.test.mjs`](tests/no-unchecked-page-list-double.uncached.test.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-doclog-bypass`

DocLog is the only TypeScript writer of the update log (`doc_updates`, `doc_update_chunks`) and keyframes (`doc_keyframes`, `doc_keyframe_chunks`), and the only reader of a document head. The rule reports three bypasses outside it:

- **A direct insert:** a string or template literal holding `INSERT INTO` (or `INSERT OR …`, `REPLACE INTO`) one of the four tables, quoted, schema-qualified or in any case, and a drizzle `.insert(docUpdates)` over one of their schema tables.
- **A head read from `doc_updates`:** as `MAX(seq)`, which is `MAX(seq)` whose next `FROM` names `doc_updates`, `MAX(u.seq)` where `u` aliases `doc_updates`, `MAX(doc_updates.seq)`, a drizzle `` sql`max(${docUpdates.seq})` `` and the drizzle `max(docUpdates.seq)` helper; or as the newest seq, which is a `SELECT` of `seq` alone (qualified, quoted or renamed) `FROM doc_updates` whose own clauses order by `seq DESC` and end in `LIMIT 1`, in a literal, a template or a subquery, and the drizzle `.select({ seq: docUpdates.seq })` chain with `.orderBy(desc(docUpdates.seq))` and `.limit(1)`.
- **An import of a payload insert primitive:** `insertUpdate`, `insertKeyframe` or `insertBinaryChunks` from `sqlite-storage/src/persistence/payloads.ts`, by package specifier or by a relative path that resolves to it.

Write through DocLog's API in [`packages/sqlite-storage/src/doclog`](../../packages/sqlite-storage/src/doclog): `appendLogUpdate` and its batch form `appendLogUpdates` (the seq comes from the stored head), `appendLogRowAtSeq` and `appendLogRowChunk` (an explicit seq that must continue the stored head), and `writeLogKeyframe` or `writeReplayedKeyframe`. Read a head with `readLogHead`, or `storedLogHeadSql` inside SQL.

**Why.** Pruning deletes a document's old log rows, so seq allocation and head reads that take the highest seq left go wrong, and an insert that picks its own seq can leave a gap or skip the stored head that seal, prune and history reads trust. Every insert and head read in one module keeps that state exact and gives later checks (gap blocking, sealing) one place to land.

**The DocLog module** is the `packages/sqlite-storage/src/doclog/` directory plus `persistence/payloads.ts`, which holds the row and chunk insert primitives. The appender `persistence/append.ts` is in scope: it appends through `appendLogUpdates`, which allocates each batch's seqs from the stored head. Every keyframe writer outside it calls DocLog's keyframe API: the cadence and scratch writer in `persistence/keyframe.ts` and version save in `history/history-store.ts` call `writeLogKeyframe`, and import keyframes go through `writeReplayedKeyframe`.

**Allowlist.** Besides DocLog, the scope excludes only:

- `packages/sqlite-storage/src/db/migrations.generated.ts`, the generated migration bundle, whose data steps and SQL view read `MAX(seq)` before DocLog's tables exist or inside SQL objects, and `packages/sqlite-storage/src/db/migrations-checkpoint.generated.ts`, the generated checkpoint of that bundle, which carries the same view; SQL migrations are not scanned.
- Named log-seeding test helpers, which build the states DocLog must refuse or that predate it, such as pre-migration stores (`doc-log-state-scenario`) and the payload primitive's own echo behavior (`content-modified-scenario`). The test pins the list; adding a helper is a reviewed edit there, and seeding through DocLog's API is the default.
- Test files (`*.test.ts`, `*.test.tsx`, `*.test.mts`), which plant gaps, duplicates and raw rows on purpose.

The rule does NOT catch:

- **A table name computed at runtime**, such as `` `INSERT INTO ${table}` ``. The project import's generic row insert takes a table type that excludes the log tables, so the type checker keeps them out of it.
- **SQL split across a string concatenation**, or held in a variable built elsewhere.
- **An ordered read that is not a head:** one that selects more than `seq`, such as the newest row's attribution the latest-only conversions read with `ORDER BY seq DESC LIMIT 1`, or one that reads a page of seqs (`LIMIT ?`, `LIMIT 10`, `.limit(2)`).
- A namespace import of the payloads module, or a re-export of a primitive.
- **Deletes and updates**, which pruning and retention own.
- **Writes to `doc_log_state`**, such as its byte counters (`live_bytes`, `pending_bytes`), pending fields (`pending_since`) and `truncated_through`. DocLog owns that row by convention and review only.
- **Plain JavaScript and anything outside `packages/`.**

**Severity.** `error`.

**Scope** (`RULE_SCOPES['no-doclog-bypass']` in [`scope.mjs`](scope.mjs)). Included: `packages/**/*.ts`, `packages/**/*.tsx`, `packages/**/*.mts`, `packages/**/*.cts`, and the rule's fixture.

Rule: [`no-doclog-bypass.mjs`](rules/no-doclog-bypass.mjs). Fixture: [`no-doclog-bypass.fixture.tsx`](__fixtures__/no-doclog-bypass.fixture.tsx). Test: [`no-doclog-bypass.uncached.test.mjs`](tests/no-doclog-bypass.uncached.test.mjs).

### `no-unchecked-executable-bit-write`

A stored file's or a document's executable bit makes a file runnable on every machine its bound folders sync to, so only the sync client of a bound folder may set or clear it: the request must carry a current folder sync identity (the `daemon-folder-sync` class of the server's folder sync admission) on a bearer token, with no session cookie, whose OAuth client is one of the deployment's Desktop OAuth clients. No cloud surface can: not the app, an agent, exec, an API token or the CLI, whose OAuth client is outside that set. The sync client sends a document's bit on a `document_mode` folder sync operation and a stored file's as `executable` on its `asset_create` or `asset_update` operation, and a new page's on `POST /api/create-page`. The writers that take a requested bit require a `BoundFolderIdentity`, a branded type only [`boundFolderIdentityOf`](../../packages/server/src/folder-sync/admission.ts) and `boundFolderEvidence` mint, so passing `true` to `createBrainPage`, the document registry's `setExecutable`, a folder sync publication (`FolderSyncUploadPublication.executable`) or the catalog's document_mode step (`ExecCatalogRequest.executableDocs`) does not compile. The rule reports three things a type cannot:

- **A write of the column:** a string or template literal holding an `INSERT INTO` (or `INSERT OR …`, `REPLACE INTO`) `assets`, `docs` or `uploads` whose column list names `executable`, an upsert of one of them whose `ON CONFLICT … DO UPDATE SET` assigns it, or an `UPDATE` of one of them, with or without a table alias, whose `SET` clause assigns it, quoted, schema-qualified or in any case; and a drizzle `.update(assets).set({ executable })`, `.insert(docs).values({ executable })` or `.onConflictDoUpdate({ set: { executable } })` over one of their schema tables.
- **A call of a writer:** `sqlCreateAsset`, `sqlReplaceAssetContent` and `sqlSetDocExecutable` (the catalog statements that write the column), and the document registry's `setExecutable`.
- **A minted identity:** an `as` or angle-bracket cast, a type guard (`value is …` or `asserts value is …`), or the type arguments of a call, a `new` expression, a tagged template or an instantiation expression (`cast<BoundFolderIdentity>`), whose type names `BoundFolderIdentity` or `BoundFolderEvidence`, any of which would skip the folder sync check the brand stands for. The type may be named directly, inside a union, a type argument, an `import('…')` type, or an object type's member or method, through a type alias or an interface declared in the same file (one that extends the brand or has a member of it), or through an import that renames it. Every declaration of a merged interface or of a same-named alias counts, so a name that is branded once stays branded. A `boundFolder` property whose value is cast to `never` or `any` is reported too, since either cast passes any value where a writer takes the brand. The rule goes by the name, so it also reports a type argument that only holds the brand, such as a container's, and a cast to an inner alias that shares a branded alias's name; both are rare enough to justify at review. And a use of the test-only `boundFolderIdentityForTest`: a call, an import under any local name, a re-export under another name, a destructuring of it (from `await import(…)` too), or a read of it off a namespace.

**Why.** An upload, an agent's exec copy or any other cloud write must not be able to make a file executable. Every path that writes the bit takes it from one of four sources: a request whose identity `boundFolderIdentityOf` or `boundFolderEvidence` validated, the bit the file already has, the catalog bit of the document an exec import replaces in the same request, or `false`. A new path that writes it lands on a reported site, where review checks that source, rather than passing silently anywhere in the tree.

**The sanctioned sites** each carry `oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- <where the bit comes from>`. The rule's test reads every directive that suppresses the rule in every file the rule lints: one that names it, in a line or block comment, an `oxlint-` or `eslint-` spelling, on one line or across several, and a blanket directive that names no rule. Each must be that form with a reason, sit in one of the files below and add up to the sanctioned count, and oxlint's unused-directive report over those files must name none of them. A new site is a reviewed change to that count, and an unused, reasonless, blanket, multi-line or file-level directive fails the test:

- `server` `folder-sync/admission.ts`: the one cast that mints the identity, after the sync-client check.
- `sqlite-storage` `registry/catalog/statements.ts`, the SQL that writes the column.
- `sqlite-storage` `registry/catalog/plan.ts`: an exec overwrite keeps the replaced file's bit, an exec copy or duplicate is never executable, an exec import is never executable unless it replaces a document deleted in this request, whose catalog bit it keeps, and a folder sync `document_mode` operation sets a document's bit only when its execute request proved the bound folder identity.
- `sqlite-storage` `registry/registry.ts`: upload completion takes the bit from the replaced file or `false`, folder sync publication takes the bit its operation carried with the bound folder identity, else the replaced file's or `false`, a version restore keeps the file's bit, a stored file created from bytes is not executable, and `setExecutable` takes the bit only with the identity in its request.
- `sqlite-storage` `brain-import/assets.ts`: imported files are never executable.
- `server` `brain-pages/create.ts`, whose `boundFolder` input only `POST /api/create-page` sets, from `boundFolderIdentityOf`.
- `sqlite-storage` `scripts/measure-stored-key-lookup.ts`, a local measurement script that seeds a scratch database through the production writers: its stored files are created and replaced with `NEW_ASSET_FILE_FIELDS`, whose bit is `false`.

Test files (`*.test.ts`, `*.test.tsx`, `*.test.mts`, `*.test-helper.ts`, `*.e2e.ts`) are out of scope, because they seed bits on purpose; `boundFolderIdentityForTest` is the minting helper they share, and the rule reports its uses in any file it lints.

The rule does NOT catch:

- **What a sanctioned site does with the bit.** A writer that starts passing a request's bit through without the identity is a change at a suppressed site; review covers it.
- **A table or column name computed at runtime**, SQL split across a string concatenation, an `INSERT … SELECT` with no column list, or a column list interpolated from another value, such as the upload statements' shared `UPLOAD_COLUMNS`. The upload record has no `executable` field, so that list has no bit to write.
- **A mint the rule cannot see from the file it reads.** It has no type information, so it does not follow a type alias or interface declared in another module, a cast or a new minting helper inside a test file (out of scope), a value cast to `never` or `any`, or typed `any`, that reaches a writer other than through a `boundFolder` property (a positional argument, another key, a variable), or the helper read by a computed key. Review covers these.
- **A type the rule reaches only by evaluating another declaration**, such as `as typeof held` or `as NonNullable<Parameters<typeof write>[1]['boundFolder']>`: neither names the brand, so the rule cannot tell it from any other cast. Review covers these.
- **Plain JavaScript and anything outside `packages/`.**

**Severity.** `error`.

**Scope** (`RULE_SCOPES['no-unchecked-executable-bit-write']` in [`scope.mjs`](scope.mjs)). Included: `packages/**/*.ts`, `packages/**/*.tsx`, `packages/**/*.mts`, `packages/**/*.cts`, and the rule's fixture. Excluded: the test files above.

Rule: [`no-unchecked-executable-bit-write.mjs`](rules/no-unchecked-executable-bit-write.mjs). Fixture: [`no-unchecked-executable-bit-write.fixture.tsx`](__fixtures__/no-unchecked-executable-bit-write.fixture.tsx). Test: [`no-unchecked-executable-bit-write.uncached.test.mjs`](tests/no-unchecked-executable-bit-write.uncached.test.mjs).

### `no-document-name-guess`

A document's only name is its full path with its extension, exactly as stored (`guides/setup.md`, `notes/draft.mdx`, `beta.md.md`, `config.yaml`), typed as `DocumentPath` in [`packages/core/src/document-path.ts`](../../packages/core/src/document-path.ts). Code that names a document by stripping `.md` or `.mdx`, or by appending `.md` when none was given, guesses: it picks the wrong document whenever `foo.md` and `foo.mdx`, or `README` and `README.md`, both exist, and it names documents that do not exist. The rule keeps the guess and the deleted names out of production code.

It reports, in package source outside test files:

- **A name the change deleted:** any identifier named `DocName`, `idForName`, `nameForId`, `stripDocExtension`, `canonicalDocName`, `docNameToRelativePath`, `filePathToDocName`, `docNameToMarkdownPath`, `listedDocumentNamer`, `serverDocName`, `listedDocumentName`, `linkedDocumentPaths`, `readFirstDocument`, `pagePathsOfName`, `documentPathCandidates`, `readFirstDocumentPath`, `readByDocName` or `resolveSkillMarkdownPath`, as a declaration, a call, a type, an import or a member.
- **A page extension stripped:** a `replace` or `replaceAll` call whose first argument is a regular expression made only of a page extension at the end, such as `/\.mdx?$/i`, `/\.md$/` or `/\.(?:md|mdx)$/`. A pattern that removes more than the extension, such as `/\/SKILL\.md$/` (a folder from its entry file), is not reported.
- **A page extension supplied by default:** `?? '.md'`, `|| '.mdx'`, `?? DEFAULT_DOC_EXTENSION`, or a parameter whose default is one of them.

The remedy is to pass the full path through unchanged, look a document up with `idForPath` or `pathForId`, and refuse a request that names no document as not found. A title shown to a person uses `fileNameTitle` from `@inkeep/openknowledge-core/constants/doc-extensions`. A site that strips or defaults an extension for a reason other than naming a document carries `oxlint-disable-next-line ok/no-document-name-guess -- <why>`. The rule's test reads every directive that suppresses the rule in every file the rule lints: each must be that form with a reason of more than twenty characters, the files and their counts must equal `EXEMPT_SITES` in [`tests/no-document-name-guess.reads.mjs`](tests/no-document-name-guess.reads.mjs), and oxlint's unused-directive report over those files must name none of them. A new exemption is a reviewed change to that table. The eight exemptions at the rule's introduction:

- **The creation default**, for a page a person names while creating it: `newPagePath` (`core/src/document-path.ts`) and `createdFileName` (`app/src/lib/create-page.ts`).
- **Search ranking**, which may match a query against the path without its extension while results carry the full path: two in `sqlite-storage/src/search-query.ts` and one in `core/src/search/search-snippet.ts`.
- **Wiki-link dependency keys** (`server/src/link-resolution.ts`), which match extensionless link text and so are computed from the stem.
- **File names that are not document names:** the file name of a downloaded Markdown copy (`download-markdown.ts`) and the name of an image extracted during a Notion import (`base64-images.ts`).

Other allowed sites need no exemption because the rule does not see them: the projected-brain rule in `storedDocFileName`, the rename default in `renamedDocumentPath`, Notion stub pages and `local-deck` append through template literals; display titles, the heading `SkillFileCreateDialog` writes into a new skill file among them, go through `fileNameTitle`; and the `foo.md`/`foo.mdx` stem rule sites that PRD-14766 deletes use `wikiLinkStem` or compare suffixes.

The rule does NOT catch:

- **An extension appended by a template literal or `+`** (`` `${name}.md` ``), since the creation defaults and the projected-brain rule are written that way. Review covers these.
- **A strip written another way:** `slice(0, -3)`, `wikiLinkStem` used to name a document, or a regular expression held in a variable before `replace`.
- **A deleted name spelled through a string**, such as `registry['idForName']`.
- **Anything outside `packages/`**, and test files, which may build old names on purpose.

**Severity.** `error`.

**Scope** (`RULE_SCOPES['no-document-name-guess']` in [`scope.mjs`](scope.mjs)). Included: `packages/**/*.ts`, `packages/**/*.tsx`, `packages/**/*.mts`, `packages/**/*.cts`, `packages/**/*.mjs`, and the rule's fixture. Excluded: test files (`*.test.*`, `*.test-helper.*`, `*.e2e.ts`, `*.type-tests.ts`, `tests/` and `test-support/`).

Rule: [`no-document-name-guess.mjs`](rules/no-document-name-guess.mjs). Fixture: [`no-document-name-guess.fixture.tsx`](__fixtures__/no-document-name-guess.fixture.tsx). Test: [`no-document-name-guess.uncached.test.mjs`](tests/no-document-name-guess.uncached.test.mjs).

### `no-raw-uuid-validator`

OpenKnowledge Cloud mints every resource ID in prefixed form, such as `brn_01jcx3r7m8e9fq2v5w6yz0abcd`. A raw UUID check refuses every such ID: `z.uuid()` on a brain ID refuses every brain. The rule keeps such checks out of new code.

It reports, in package source outside the id module:

- **A Zod UUID schema:** a call of a method named `uuid`, `guid`, `uuidv4`, `uuidv6` or `uuidv7` on anything, `z.uuid()`, `z.string().uuid()` and `z['uuid']()` included.
- **A hand-written UUID pattern:** a regular expression literal, a string literal or a template literal whose text holds the 8-4-4-4-12 quantifier sequence (`{8}-…{4}-…{4}-…{4}-…{12}`, the version-checked `{3}` groups included), the grouped `{8}(?:-…{4}){3}` spelling, or a character class with a hyphen repeated 36 times (`[0-9a-f-]{36}`). A template literal is reported once, at its start, so a pattern inside generated script text can carry an exemption above it.
- **A hand-written JSON Schema UUID format:** an object property `format: 'uuid'`.

The remedy is the id module, `@inkeep/openknowledge-core/resource-ids`: `ResourceIdSchemas[kind]` or `isResourceId(kind, value)` for a resource ID; for a value that stays a UUID, a token compared and never looked up, the module's named token schema (`RequestIdSchema`, `IdempotencyKeySchema`, `ImportAttemptIdSchema`, `CommentOperationIdSchema`, `BugReportIdSchema`, `DocumentEpochSchema`, `FolderSyncIncarnationIdSchema`). A token with no named schema carries `oxlint-disable-next-line ok/no-raw-uuid-validator -- <why this value stays a UUID>`. The rule's test reads every directive that suppresses the rule in every file the rule lints, in any comment form, named or blanket: each must be that form with a reason of more than twenty characters, the files and their counts must equal `EXEMPT_SITES` in [`tests/no-raw-uuid-validator.reads.mjs`](tests/no-raw-uuid-validator.reads.mjs), and oxlint's unused-directive report over those files must name none of them. A new exemption is a reviewed change to that table. The exemptions at the rule's introduction are all tokens or local IDs: lease and owner tokens, tab, socket and mount session tokens, nonces, cursor and revision tokens, local agent thread and attachment draft IDs, the folder-sync client binding token, and two OpenAPI examples that reproduce `z.uuid()`'s error.

The rule does NOT catch:

- **A UUID check written another way:** a pattern assembled from pieces (`'[0-9a-f]{8}' + '-' + …`), a pattern imported from the id module's own sources, a length or hyphen count check, `split('-')`, or code that assumes an ID's shape without validating it (slicing, stripping hyphens, a UUID-only route normaliser). Review and the switch-on rehearsal cover these.
- **A pattern for the 32 hex digits of a legacy asset version or a trace ID**, which is not a UUID check and would match commit and trace patterns the rule must leave alone.
- **A second UUID pattern added to a template literal that already carries an exemption**, since both report at the template's start.
- **Anything outside `packages/`**, and test files, which pin UUIDs on purpose.

**Severity.** `error`.

**Scope** (`RULE_SCOPES['no-raw-uuid-validator']` in [`scope.mjs`](scope.mjs)). Included: `packages/**/*.ts`, `packages/**/*.tsx`, `packages/**/*.mts`, `packages/**/*.cts`, `packages/**/*.mjs`, and the rule's fixture. Excluded: the id module (`packages/core/src/resource-id-format.ts`, `resource-id-suffix.ts`, `resource-ids.ts`) and test files (`*.test.*`, `*.test-helper.*`, `*.e2e.ts`, `*.type-tests.ts`, `tests/` and `test-support/`).

Rule: [`no-raw-uuid-validator.mjs`](rules/no-raw-uuid-validator.mjs). Fixture: [`no-raw-uuid-validator.fixture.tsx`](__fixtures__/no-raw-uuid-validator.fixture.tsx). Test: [`no-raw-uuid-validator.uncached.test.mjs`](tests/no-raw-uuid-validator.uncached.test.mjs).

### `no-fixed-palette-color`

Theme discipline. Chrome colors come from the active theme, so a custom or bundled palette recolors the whole app rather than everything except the surfaces someone styled with a fixed Tailwind hue. The rule flags a color utility that names a chromatic Tailwind hue (`red` through `rose`, shades `50` to `950`), with any variant prefix or opacity modifier, and asks for a theme token instead: `success`, `warning`, `destructive` or `info` for status, `chart-1` to `chart-5` for data categories, and `identity-1` to `identity-4` for non-status accents such as comment agent mentions, graph clusters and skill tints. The identity tokens come from the palette slots that carry no status, so an identity color never reads as a state; four of the five chart tokens share slots with the status tokens, and `chart-4` shares `identity-1`'s. On chips, badges, pills and hover states, pair a status tint with text in the same status color. Palette themes use the authored status colors. A `ghost` Button adds its own `hover:text-foreground` and `dark:hover:bg-muted/50`, so a status-tinted ghost Button names its hover text and dark hover fill explicitly. A callout or row whose text is the body foreground marks its status with a border and an icon or title, not a fill, because no wash fits under body text in every theme (Solarized's own foreground is 4.86:1 on its popover). The rule matches hue names, so it cannot catch `bg-warning/10 text-foreground`; review has to.

**It matches every string, not only class props.** Status colors in this codebase mostly live in maps and helpers (`{ ready: 'bg-emerald-500' }`, a `TONE_CLASS` record, a ring palette array) rather than in a `className` attribute, so the rule reads every string literal and template-literal chunk. It knows the color utilities by prefix, hyphenated ones included (`ring-offset`, `inset-ring`, `inset-shadow`, `drop-shadow`, `text-shadow`), so a CSS custom property name (`--color-red-500`), a bare `red-500` and prose never match. The utility must also stand alone as a token, so an identifier that merely contains one (`legacy-text-red-500`, `text-red-500-legacy`) stays silent.

**Neutrals are out of scope.** Grays (`slate`, `gray`, `zinc`, `neutral`, `stone`) and `black`/`white` are not palette hues; the rule does not flag them.

The rule does NOT catch hex, `rgb()` or `oklch()` literals, or colors in stylesheets.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `packages/desktop/src/**/*.ts`, `packages/desktop/src/**/*.tsx`, `packages/plugin/src/**/*.ts`, `packages/plugin/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-fixed-palette-color.fixture.tsx`. Excluded: `**/*.test.ts`, `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`.

Rule: [`no-fixed-palette-color.mjs`](rules/no-fixed-palette-color.mjs). Fixture: [`no-fixed-palette-color.fixture.tsx`](__fixtures__/no-fixed-palette-color.fixture.tsx). Test: [`no-fixed-palette-color.uncached.test.mjs`](tests/no-fixed-palette-color.uncached.test.mjs).

### `no-empty-jsx-expression`

Flags JSX expression braces in a child position that hold no expression. It has two messages.

**Empty braces.** `{}`, or braces with only whitespace between them, compile to nothing, so they are dead code. They are the shape a comment strip leaves when it removes a JSX comment but not its braces. Delete the braces, and the line when nothing else is on it. Read the JSX text around them first: braces between two runs of text keep those runs apart as separate children, so deleting them can join the text. `one`, `{}` and `two` on three lines render `onetwo`; without the braces they render `one two`.

**Comment braces.** `{/* ... */}` exists only to carry a comment. Put the comment between the element's props, or after its tag name, and delete the braces:

```tsx
<div
  // a comment between props
  className="row"
>
<div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- reason
  onClick={select}
>
```

A comment between `<` and the tag name is not an option: TypeScript 7 rejects it (`TS1003`).

Two directives have no other place, so they keep their braces:
- a single `biome-ignore`. Biome reports at the opening `<`, so a `biome-ignore` between props or after the tag name does not apply.
- a single `oxlint-disable-next-line` directly before JSX text, or before an element whose first child is JSX text. A rule that reports on the text (`ok/microcopy-ellipsis`) can be suppressed only by a comment on the line above that text.

Any other comment, or a second comment next to a directive, is flagged. The [no-comments rule](../no-comments/README.md) still judges the text of every comment.

Biome and oxlint reject `<div title={} />` as a parse error (`TS17000`), so no lint rule runs on it.

`oxlint.config.ts` ignores `lint-plugins/no-comments/__fixtures__/`, because the no-comments fixtures hold JSX comments and unused directives on purpose.

Unscoped, because any JSX file can carry one.

Rule: [`no-empty-jsx-expression.ts`](rules/no-empty-jsx-expression.ts). Fixture: [`no-empty-jsx-expression.fixture.tsx`](__fixtures__/no-empty-jsx-expression.fixture.tsx). Test: [`no-empty-jsx-expression.uncached.test.ts`](tests/no-empty-jsx-expression.uncached.test.ts).

### `no-redundant-jsx-element-braces`

Pairs with the built-in `react/jsx-curly-brace-presence` rule, which `oxlint.config.ts` enables with `children: "never"` and `props: "never"`. The built-in rule reports braces around a single child element, `<p>{<b>x</b>}</p>`, and string braces such as `{'text'}` and `title={'x'}`. It skips any braces that hold a comment, and this rule covers that case.

This rule flags braces in a child position that hold one element or fragment and at least one comment. The comment can sit before or after the element, between its props, or on a child inside it. A comment strip leaves this shape when the braces held a line comment before the element.

The fix is to delete the braces and write the element as a direct child. A comment that the braces carried goes between the element's props, or after its tag name (`<div // ...`). The compiled output does not change.

The rule does NOT catch:
- braces whose only comment outside the element is a single `biome-ignore` directive. Biome reports at the opening `<`, so a `biome-ignore` between props or after the tag name does not apply.
- braces with no comment. The built-in rule reports them.
- an element as an attribute value (`icon={<Icon />}`), where the braces are needed.
- an element inside a larger expression (`{ok && <b>x</b>}`, `{ok ? <b>x</b> : null}`).

Unscoped, because any JSX file can carry one.

Rule: [`no-redundant-jsx-element-braces.ts`](rules/no-redundant-jsx-element-braces.ts). Fixture: [`no-redundant-jsx-element-braces.fixture.tsx`](__fixtures__/no-redundant-jsx-element-braces.fixture.tsx). Test: [`no-redundant-jsx-element-braces.uncached.test.ts`](tests/no-redundant-jsx-element-braces.uncached.test.ts).

### `no-native-renderer-dialog`

Feedback-surface discipline, from the display guide at [`plugins/ok/skills/feedback-surfaces/SKILL.md`][feedback-surfaces-guide]. Renderer code never opens the browser's native `confirm`, `alert` or `prompt` dialog. The native dialog has no title, no destructive button, no app theme and no focus handling, and its button labels come from the browser, so Lingui cannot translate them. Confirmations use `AlertDialog` from `@/components/ui/base-alert-dialog`, or `DeleteConfirmationDialog` for a delete.

The rule fires on a call of `window.confirm`, `window.alert` or `window.prompt` (also through `globalThis` or `self`), and on a bare `confirm(...)`, `alert(...)` or `prompt(...)` call whose name resolves to the global. Resolution walks the scope chain from the call: an import, a parameter, or a function or variable declared in any enclosing scope is a local binding, so `consentStore.confirm(...)`, `threadClient.prompt(...)`, an imported `prompt` and a local `function confirm` stay silent. A parameter named `window` is local too, so `window.confirm` on it is not flagged.

The scope is the renderer packages, `packages/app/src` and `packages/plugin/src`. `packages/desktop/src` is left out: it holds the Electron main process, the preload bridge, the utility process and shared modules, none of which renders UI, and the desktop renderer is `packages/app` itself (the desktop build sets `root: ../app`). Native Electron dialogs in the main process are a different surface that the guide limits separately and `no-blocking-error-box` partly gates.

The rule does NOT catch a dialog function taken by reference and called later (`const ask = window.confirm; ask(...)`), a computed member (`window['confirm']`), or a call through another alias of the global object.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `packages/plugin/src/**/*.ts`, `packages/plugin/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-native-renderer-dialog.fixture.tsx`. Excluded: `**/*.test.ts`, `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`.

Rule: [`no-native-renderer-dialog.mjs`](rules/no-native-renderer-dialog.mjs). Fixture: [`no-native-renderer-dialog.fixture.tsx`](__fixtures__/no-native-renderer-dialog.fixture.tsx). Test: [`no-native-renderer-dialog.uncached.test.mjs`](tests/no-native-renderer-dialog.uncached.test.mjs).

### `no-raw-error-toast`

Error-copy discipline, from the display guide at [`plugins/ok/skills/feedback-surfaces/SKILL.md`][feedback-surfaces-guide]. A toast never shows raw error text. Raw text is untranslatable, often an internal message, and frequently wrong for the user; the guide asks for the failure to be mapped to a reason with copy written for it ("Couldn't {verb} {thing}."), and for raw detail to go behind a "Show details" disclosure or into Report a bug.

The rule checks the inline `title` and `description` of `toast.show` on the app's `lib/toast` binding. Both named import aliases and namespace imports are recognized. It fires when that value is raw error text, which it recognizes syntactically:

- `<x>.message`, `String(<x>)` and `<x>.toString()`, where `<x>` is an error value;
- an error value used directly (`toast.show({ title: result.error })`, `description: res.error`);
- any `errorText(...)` call, since that helper exists to stringify an unknown error;
- a template literal, or a Lingui `t` template, that interpolates any of the above;
- either branch of a conditional, either side of `||`, `??` or `+`, and the right side of `&&`, holding any of the above, so the common ``err instanceof Error ? err.message : t`...` `` fires.

**The error-value heuristic.** The rule runs on the untyped AST, so it cannot ask whether a value is an `Error`. It decides by name instead: an identifier, or the last property of a member chain, named `err`, `error`, `e`, `ex`, `cause` or `reason`, or ending in `Error` or `Err` after a lowercase letter or digit (`saveError`, `cloneError`, `result.error`, `lastErr`). A predicate such as `isError` also matches, which is harmless because a condition is never the rendered value: only the right side of `&&` and the branches of a conditional are read, not its test. A `message` field on anything else is not flagged, because a result or protocol object's `message` cannot be told apart from user-facing copy without types.

The rule does NOT catch:

- **`message` on a non-error name.** `toast.show({ title: result.message, tone: 'error' })` can show raw text from a result. The rule can't classify it from the receiver name `result`. Interpolating `frame.message` into a translated title has the same limitation.
- **Raw text under another name.** `description: detail` or `description: result.detail` where `detail` came from an error, and a variable assigned from `err.message` on an earlier line and then passed to the toast. The rule reads the call's own arguments only.
- **Formatting helpers other than `errorText`.** `humanFormat(result.error)` is treated as mapped copy, not raw text.
- **JSX values** passed as the title or description.

Read the heuristic in both directions: an error-named variable that already holds written, translated copy is still flagged when it is passed straight through. Rename it (`errorCopy` does not end in `Error`), or suppress the line with a reason.

**Pre-rule backlog.** A file-level `oxlint-disable ok/no-raw-error-toast` header tracks each file where the rule detects a remaining diagnostic. The following rich notices also interpolate diagnostic text. Their JSX and localized-message arguments fall outside the matcher, so their inventory lives here.

- Open a skill or list its files — [hooks/use-open-skill.ts](../../packages/app/src/hooks/use-open-skill.ts)
- Delete a skill — [components/SkillBulkDeleteDialog.tsx](../../packages/app/src/components/SkillBulkDeleteDialog.tsx)
- Save a skill file — [components/SkillFileViewer.tsx](../../packages/app/src/components/SkillFileViewer.tsx)
- Import a plugin bundle — [components/SkillPluginBundleDialog.tsx](../../packages/app/src/components/SkillPluginBundleDialog.tsx)
- Duplicate or update skills, including partial updates — [components/skill-actions.tsx](../../packages/app/src/components/skill-actions.tsx)

Remove a file’s entry or suppression once its notices give a localized reason and the appropriate next step. Any technical detail still needed belongs in the details disclosure or bug report.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/no-raw-error-toast.fixture.tsx`. Excluded: `**/*.test.ts`, `**/*.test.tsx`, `**/*.dom.test.tsx`, `**/*.test-helper.ts`, `**/*.test-helper.tsx`.

Rule: [`no-raw-error-toast.mjs`](rules/no-raw-error-toast.mjs). Fixture: [`no-raw-error-toast.fixture.tsx`](__fixtures__/no-raw-error-toast.fixture.tsx). Test: [`no-raw-error-toast.uncached.test.mjs`](tests/no-raw-error-toast.uncached.test.mjs).

### `require-lazy-with-preload`

App lazy components use [`lazyWithPreload`](../../packages/app/src/lib/lazy-with-preload.ts). This is the canonical rule: only its loads are reported to the browser harness, which settles them when an async query reaches its timeout, so cold module delivery does not consume an assertion's wait. Production keeps loading on render or explicit preload intent. Keep this section and the rule aligned when either changes.

The rule rejects value imports and named re-exports of React's `lazy`, including aliases, and `lazy` member reads or destructuring from default and namespace React imports. Type-only imports, other React APIs, unrelated `lazy` functions and shadowed React bindings remain allowed. It does not follow namespace aliases, re-export chains or computed property names whose value is not a literal.

Included: `packages/app/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}` and the fixture. Excluded: `packages/app/src/lib/lazy-with-preload.ts`, which owns the React primitive. Tests inside app source use the wrapper too. The browser test setup ([`browser-lazy-preload.ts`](../../packages/app/tests/foundation/browser-lazy-preload.ts)) loads nothing before a file's first case and settles the loads rendering started when an async query reaches its timeout. A case that deliberately tests a Suspense fallback or a chunk failure holds the chunk itself, as the [fallback regression](../../packages/app/tests/foundation/lazy-preload-fallback.browser.test.tsx) does.

Rule: [`require-lazy-with-preload.mjs`](rules/require-lazy-with-preload.mjs). Fixture: [`require-lazy-with-preload.fixture.tsx`](__fixtures__/require-lazy-with-preload.fixture.tsx). Test: [`require-lazy-with-preload.uncached.test.mjs`](tests/require-lazy-with-preload.uncached.test.mjs).

### `no-raw-browser-storage`

App code names a value it keeps in Web Storage through the accessor in [`lib/browser-storage/web-storage.ts`](../../packages/app/src/lib/browser-storage/web-storage.ts). `localItem(base, scope)` and `sessionItem(base, scope)` make the name with `storageName` from `@inkeep/openknowledge-core/names`, from a base and a scope that says how the value is cleaned up: a brain on this computer, a lone file, an account, an account's workspace, or app-wide by intent, with `because: '<why>'`. They return no item when the scope is missing the id it needs. Many brains and accounts share one browser store, so a name that carries the wrong scope is read by another brain or another account; the scope keeps it apart, and a clear by scope (`isStorageNameInScope` in the names module) can find it. This rule keeps direct Web Storage access out of app code outside the accessor and the files listed below. It counts direct access sites, not the names stored through them, so it does not catch every new name. [PRECEDENTS.md #scoped-storage-names](../../PRECEDENTS.md#project-and-account-scoping-for-renderer-storage-names) is the canonical statement; re-align that precedent and this section when either changes.

It covers the storage the accessor reaches today, Web Storage, in app source (`packages/app/src`). Core and desktop source are outside it: neither package can import the accessor, which is app code. It reports:

- **The globals:** `localStorage` and `sessionStorage`, `typeof` checks included. A local binding of the same name (a parameter, a variable, an import) is not the global and is not reported.
- **A member of either name, on any object and in any spelling:** `window.localStorage`, `globalThis.sessionStorage`, `window?.localStorage`, `window['localStorage']`, `parent.localStorage`, or the same through an alias of `window`; either name destructured (`const { localStorage } = window`) or passed on as an object key.
- **Either name as a string,** which is how a computed read names it: `window[area]` with `area` set to `'localStorage'`, `'sessionStorage' in window`, `Reflect.get(window, 'localStorage')`.
- **Another window's writes:** `storage` event listeners (`addEventListener('storage', …)`, `removeEventListener`) and `onstorage` handlers.
- **A function that reaches Web Storage under a name its caller passes:** `readPersisted` and `bindPersistedWrite` (`lib/data/persisted-resources.ts`), used through a named, namespace or dynamic import or a re-export. A new call of one adds a name without touching a storage API, which is how such names have most often been added.
- **An app-wide scope with no reason:** `{ per: 'app' }` whose `because` is missing, blank or not a string literal, wherever it is written. This one is never exempt.

The forms are one table, `RAW_BROWSER_STORAGE` in [`browser-storage-forms.mjs`](browser-storage-forms.mjs): the globals, the storage events and the name-taking entry points. IndexedDB, Cache Storage, cookies and the y-indexeddb document copies are not in the rule yet. Each joins the table, with its fixture cases, in the change that gives the accessor a form for it, so the rule never bans something the accessor cannot carry. That change also has to admit the kind's existing sites once: a site in a file with no entry fires, and the step refuses a list whose total grows, so as they stand the rule and the step refuse that change unless it moves every existing site of the kind. Admitting them is a change to this gate and goes through the gate's owner.

The rule does NOT see:

- storage a dependency writes under its own names (the emoji picker's data cache, Excalidraw's dialogs, PostHog once capturing is on). Adding such a dependency is a review matter.
- the pre-paint scripts in `packages/app/prepaint/`, which read four app-wide names before the first paint. They are outside the scope: they run as classic scripts before any app module loads, so they cannot call the accessor, and the code that writes those names is under this rule.
- a name assembled from pieces at run time (`window['local' + 'Storage']`).
- a `Storage` passed in from elsewhere where it is used; it is reported where it was obtained.
- the service worker, `packages/app/public/offline-sw.js`, which is outside the scope: it runs without the app's modules, so it cannot call the accessor, and on activation it deletes every `ok-offline-` cache it no longer uses.

**The exempt list.** [`browser-storage-exemptions.json`](browser-storage-exemptions.json) maps each file that reached Web Storage directly when the rule landed to its number of sites, as this rule counts them. The lint fails a file not on it, at every site, and leaves a listed file to the upstream CI step below, which holds the entry of each file a change touches to that file's count. Nothing new is added to it. To read or write a name a listed file already stores in one more place, call that file's existing access again (a local function called from two places counts once): moving an existing scoped name onto the accessor changes the text it is stored under, so that move is made once, for all of the name's readers and writers together. An entry leaves when a change moves its file's accesses onto the accessor or deletes them: that change lowers the entry to the file's count, or deletes it at zero. The list is deleted when it is empty.

**No opt-out.** A disable directive in the rule's scope that names it, or that names no rule and so turns off every rule, fails CI. The way through is the accessor.

**What upstream CI checks beside the lint.** The `open-knowledge / lint` job's "Browser-storage exempt list holds" step runs `scripts/check-browser-storage-exemptions.mjs` against the pull request's base. It fails when the list's total grows; when a file the change touches, or whose entry it changes, has an entry other than the rule's count of its sites (no entry counts as zero); and on a disable directive as above. A rename or a split passes when its entries move with the code. What it leaves: the step holds a file the change touches to its entry at the head, not to the file's count at the base, so an entry above its file's count lets that many new sites pass in a change that touches the file. Such an entry comes from changes made side by side that each lower the same file's entry to the same number: git takes the identical entry edit once, so each such change after the first leaves the entry higher than the count by the sites it removed, and it stays so until a change brings it back to the count. A change that touches the file while its count is below the entry is refused and told to lower the entry; one that adds sites up to the entry passes. A wrapper module the forms table names that is renamed or loses an export would also lower the counts of files no change touches; the rule's self-test fails on that. Two changes that each add a site to the same listed file and raise its entry by the same one merge into a file one over its entry, since git takes the identical entry edit once; the lint stays green, and the next change that touches the file is refused, with a message that says the file was already over at the base and brings it back by putting two of its direct accesses behind one local function, once for each site over; a site moves to the accessor only if its name is app-wide, or together with every reader and writer of its name.

**Standalone checkout.** To see a file's count, run `OK_BROWSER_STORAGE_COUNT_EVERY_SITE=1 pnpm exec oxlint <file>` from the OpenKnowledge root: with that variable set, the rule reports every site as if no file were listed. This command only reports sites. It does not compare counts against the pull request base.

**Scope** (`RULE_SCOPES['no-raw-browser-storage']` in [`scope.mjs`](scope.mjs)). Included: every `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` file under `packages/app/src`, and the fixture. Excluded: the test-only files [`test-only-source-file.mjs`](../../test-support/test-only-source-file.mjs) lists, and the accessor, `packages/app/src/lib/browser-storage/web-storage.ts`, which `BROWSER_STORAGE_ACCESSOR_FILES` in [`oxlint.config.ts`](../../oxlint.config.ts) names in an override that turns the rule off for it. Any other file of the accessor is named there too.

Rule: [`no-raw-browser-storage.mjs`](rules/no-raw-browser-storage.mjs). Fixture: [`no-raw-browser-storage.fixture.tsx`](__fixtures__/no-raw-browser-storage.fixture.tsx). Test: [`no-raw-browser-storage.uncached.test.mjs`](tests/no-raw-browser-storage.uncached.test.mjs). Upstream CI also runs `scripts/check-browser-storage-exemptions.test.mjs`.

### `no-workspace-role-parse`

App, Desktop and plugin code decides what the viewer may do in a workspace from the workspace's `capabilities`, with `can(readWorkspaceCapabilities(entry.capabilities), action)` and `whyNot`, never from the viewer's role. The capabilities object is built from the same rules table that refuses the action on the server, so a screen that reads it cannot drift from what the server allows; a screen that compares the role to `owner` or `admin` can, and stays green while it does. The canonical statement is [API.md, Report what the caller can do](../../API.md#report-what-the-caller-can-do).

**Why.** Your own role on a workspace arrives as a wire string that can hold several roles, so any correct read of it goes through core's readers: `parseWorkspaceRoles` and `highestWorkspaceRole`. The rule fires wherever one of them is named: a named, renamed or relative import, a re-export, a namespace member, a computed member with a string, and a name destructured from a dynamic import. After every screen had moved onto capabilities, the Storage settings page went back to deciding from the role (`role === 'owner' || role === 'admin'`) through `parseWorkspaceRoles`; that read is what this rule refuses.

The rule does NOT catch:

- a comparison of the raw wire string, such as `entry.role === 'owner'`, which is also wrong for a person who holds several roles, and any read of a brain role, which is a single value. Whether a role belongs to the viewer or to another person is not in the syntax, and oxlint gives a plugin no types, so a rule over `.role` would fire on every member row. Review catches these.
- a gate written inside one of the modules the scope leaves out.

**Scope** (`RULE_SCOPES['no-workspace-role-parse']` in [`scope.mjs`](scope.mjs)). Included: every `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` file under `packages/app/src`, `packages/desktop/src` and `packages/plugin/src` (`WORKSPACE_ROLE_RULE_ROOTS`), and the fixture. Excluded: the test-only files [`test-only-source-file.mjs`](../../test-support/test-only-source-file.mjs) lists, stories, and the modules in `WORKSPACE_ROLE_READING_MODULES`, each of which reads a role for something other than a permission:

- `packages/app/src/settings/sections/AccountWorkspacesSection.tsx`: the role label beside each of your workspaces.

One site inside the scope reads a role for wording only and suppresses the rule at the import of each reader it uses, with `// oxlint-disable-next-line ok/no-workspace-role-parse -- <reason>`: the Members removal notice in `WorkspaceMembersSection.tsx`, which says the signed-in person takes over a removed Owner's brains only when their own highest workspace role is Owner. The rest of that module stays in scope, so a control gated on the viewer's role there is reported.

A left-out module keeps the role it reads to itself: it shows it, or it acts on another person's row, and it exports no flag about the viewer's role for other modules to gate on.

The test fails when one of these modules stops reading a workspace role, so a stale entry is removed. Adding an entry is a review decision: the module must read a role for display or another person's row, never for what the viewer may do.

Rule: [`no-workspace-role-parse.mjs`](rules/no-workspace-role-parse.mjs). Fixture: [`no-workspace-role-parse.fixture.tsx`](__fixtures__/no-workspace-role-parse.fixture.tsx). Test: [`no-workspace-role-parse.uncached.test.mjs`](tests/no-workspace-role-parse.uncached.test.mjs), with its read declaration [`no-workspace-role-parse.reads.mjs`](tests/no-workspace-role-parse.reads.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-handler-permission-refusal`

A public API route that names a workspace or an invitation gets its refusals from one place: the scope guard in the control plane's `scope-guard.ts`. It reads the route's scope from the permission the route already declares in its contract, then answers a caller outside the scope `404`, the same answer as for a workspace or invitation that does not exist, and a member the role refuses `403` with the reasons from the rules table. The handler does neither. The canonical statement is [API.md, Declare the permission](../../API.md#declare-the-permission), from the team's decided row "Outsiders always get 404 and members without permission get 403".

**Why.** Before the guard, each handler checked membership and refused callers itself, with a hand-picked answer for an unlisted caller. Ten workspace routes answered outsiders `403`. Three invitation writes told a real invitation from a made-up one. The rule fires wherever a public handler module calls or constructs one of those refusals: `organizationPermissionDenied`, `workspaceRoleRefusal`, `new WorkspaceRoleRefusal`, `workspaceRuleRefusal`, `requireOrganizationPermission`, `requireWorkspaceRole`, `roleRecheckRefusal`, `guardWorkspaceAction`, the handler-side checks `requireWorkspaceAction` and `requireWorkspaceMemberAction`, the guard factories `createWorkspaceActionGuard` and `createWorkspaceMemberGuard`, and the retired `UNLISTED_CALLER` table.

The rule does NOT catch:

- a hand-written `new ORPCError('FORBIDDEN')` or `errors.FORBIDDEN(...)`. A credential refusal, such as billing from a browser session only, is legitimate there, and the syntax cannot tell it from a membership refusal. The control plane's outsider sweep test catches the outsider case, and its member check catches a `403` without the capability's reasons.
- a refusal in a service the handler calls. A recheck inside a transaction belongs there, and it answers the same way through `ScopeNotFound` and `WorkspaceRoleRefusal`.

It does not report an import, an `instanceof` check (error mapping refuses no one), or a name passed along without a call.

**Scope** (`RULE_SCOPES['no-handler-permission-refusal']` in [`scope.mjs`](scope.mjs)). Included: `PUBLIC_API_HANDLER_MODULES`, the `*-api.ts` files anywhere under a package's `control-plane/` folder, which build public API handlers from a contract implementer, and the fixture. Excluded: `*-internal-api.ts`, the service-to-service APIs no public caller reaches. The test reads every `control-plane/` module, subfolders included, and fails when one that builds handlers (it calls `implement(` and `.handler(`) is outside the scope, so a handler module moved or renamed out of it is caught.

Rule: [`no-handler-permission-refusal.mjs`](rules/no-handler-permission-refusal.mjs). Fixture: [`no-handler-permission-refusal.fixture.tsx`](__fixtures__/no-handler-permission-refusal.fixture.tsx). Test: [`no-handler-permission-refusal.uncached.test.mjs`](tests/no-handler-permission-refusal.uncached.test.mjs), with its read declaration [`no-handler-permission-refusal.reads.mjs`](tests/no-handler-permission-refusal.reads.mjs). See [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) for the custom-rule convention.

### `no-hand-kept-operation-list`

Anything one API operation does differently from the rest is declared on that operation's route metadata in its contract, and the code that acts on it reads the metadata (`getPublicApiMeta`) or derives the set from the contract (`listPublicApiProcedures`). It is never chosen by a list of operationIds typed by hand: a new operation is silently left out of such a list, and a renamed one silently drops out of it.

The rule reports, in package source outside the API contracts, a literal that names two or more operationIds the published API documents (`packages/core/openapi/public-api.v1.json` and `local-api.v1.json`) define. The rules read those operationIds and paths from [`api-catalog.generated.mjs`](api-catalog.generated.mjs), a committed copy generated by [`api-catalog-generate.mjs`](api-catalog-generate.mjs), so linting reads neither document. It reports:

- **An array**, including the argument of `new Set([...])`, with two or more such strings among its elements.
- **An object** with two or more such keys, quoted or not, such as a `Record<string, …>` keyed by operationId.
- **A `switch`** with two or more such `case` strings.

A string counts only if a document defines it as an operationId, so names that look like operationIds but name nothing published, and a single operationId compared on its own, pass. An operation added to a contract is covered once the catalog is regenerated after the documents: run `node lint-plugins/ok-rules/api-catalog-generate.mjs` from the OpenKnowledge root after `pnpm --dir packages/core run api:snapshot`. [`api-catalog.uncached.test.mjs`](tests/api-catalog.uncached.test.mjs) fails while the catalog differs from the documents.

The rule does NOT catch:

- a list built from constants, computed keys or interpolated template literals, or one assembled across statements (`set.add('me_get')`);
- a single operationId compared or passed on its own (`operationId === 'brains_assets_get'`), including a chain of such comparisons;
- a list of route objects taken from the contract and grouped by hand, such as the body-size groups in the control plane's `v1-routes.ts`, which the syntax cannot tell from composing a contract;
- operations of the internal API, which no committed document lists.

Exemptions: `// oxlint-disable-next-line ok/no-hand-kept-operation-list -- <what the list decides and why no route metadata carries it yet>` on the line above the literal, where the formatter may put a conditional's `?` or `:` before it. Each site that existed when the rule landed carries one. An exemption census test, run beside the rule tests, holds the files and their counts to a reviewed table of exempt sites per rule, requires each directive to be that form with a reason of more than twenty characters, and fails on a directive that no longer suppresses a fire, so the table only shrinks. A new exemption is a reviewed change to that table; moving a list onto route metadata deletes its directive and lowers its count.

**Scope** (`RULE_SCOPES['no-hand-kept-operation-list']` in [`scope.mjs`](scope.mjs)). Included: `packages/**/*.ts`, `.tsx`, `.mts`, `.cts` and `.mjs`, and the fixture. Excluded: the contracts (`API_CONTRACT_MODULES`: `packages/core/src/public-api/**`, `packages/core/src/local-api/**` and the control plane's `internal-api-contract.ts`), package `scripts/`, the test-only files [`test-only-source-file.mjs`](../../test-support/test-only-source-file.mjs) lists, the `.mts`, `.cts` and `.mjs` forms of `.test` and `.test-helper` files, `tests/` and `test-support/`.

Rule: [`no-hand-kept-operation-list.mjs`](rules/no-hand-kept-operation-list.mjs). Fixture: [`no-hand-kept-operation-list.fixture.tsx`](__fixtures__/no-hand-kept-operation-list.fixture.tsx). Test: [`no-hand-kept-operation-list.uncached.test.mjs`](tests/no-hand-kept-operation-list.uncached.test.mjs).

### `no-hand-written-api-path`

Code outside the API contracts reaches an operation through its contract: it calls the operation with the typed contract client, or reads the operation's `route.path` or route metadata. A path typed by hand keeps compiling after the route is renamed or moved, and then calls or matches nothing; nothing ties it to the operation's request and response schemas either. What a route does differently is declared on the route, never picked by its name, its path or a hand-kept list.

The rule reports a string or template literal that:

- **spells the whole path of an operation in the published API documents** (the same documents as [`no-hand-kept-operation-list`](#no-hand-kept-operation-list)): every static segment matches, and a document's `{param}` segment matches a non-empty segment, an interpolation, an OpenAPI `{name}` or a router `:name`. A query string or fragment after the path does not change the match, a template that begins with an interpolated base (`` `${origin}/v1/brains/${id}` ``) is read from its first `/`, and the documents' file-transfer paths, such as `/v1/brains/{brainId}/imports/{importId}/seal`, count as well as their contract operations. This covers a `fetch` or `new URL` argument, a constant, and a router predicate such as `pathname === '/v1/me/sessions'`.
- **spells a concrete `/internal/v1/` route**: anything after the prefix that is not itself a prefix ending in `/` or a wildcard. No committed document lists the internal routes, so these are matched by prefix; the control plane's `internal-api-contract.ts` is where they belong.

It leaves alone a wildcard (`/v1/brains/*`), a prefix (`/v1/`, `/internal/v1/projects/`), the argument of `startsWith`, a path no document publishes, an interpolation where the document has a fixed segment (`` `/v1/${resource}` ``), an interpolation joined to other text in one segment of a published path, whose length the rule cannot know (`` `/v1/workspaces/{workspaceId}${rest}` ``; an `/internal/v1/` route is matched by prefix, so `` `/internal/v1/aliases${path}` `` still fires), paths no document publishes such as the brain `/api/` routes, a full URL written as one literal, and a string literal type.

The rule does NOT catch:

- `/v1` routes that are served but are not in either document, such as `/v1/diagnostics/report` and `/v1/telemetry/traces` (their contract is the control plane's `diagnostics-contract.ts`), or `/v1/openapi.json`;
- a path assembled from pieces (`'/v1/' + 'me'`, `[...].join('/')`), or a full URL written as one literal;
- a call that sends a contract path but the wrong method or body, which only the typed client prevents.

Exemptions: `// oxlint-disable-next-line ok/no-hand-written-api-path -- <why this call does not go through the contract yet>` above the literal, held by the same census and table as `no-hand-kept-operation-list`. Each site that existed when the rule landed carries one: `/internal/v1/` routes filled in by hand that `internalBrainPath`, which fills only the brain routes, does not cover, an internal readiness path the contract does not declare, and `/v1` paths in startup prefetch, the upload client, the background host, the worker, the local host and a few router predicates.

**Scope** (`RULE_SCOPES['no-hand-written-api-path']` in [`scope.mjs`](scope.mjs)). The same as `no-hand-kept-operation-list`.

Rule: [`no-hand-written-api-path.mjs`](rules/no-hand-written-api-path.mjs). Fixture: [`no-hand-written-api-path.fixture.tsx`](__fixtures__/no-hand-written-api-path.fixture.tsx). Test: [`no-hand-written-api-path.uncached.test.mjs`](tests/no-hand-written-api-path.uncached.test.mjs).

### `require-reduced-motion-guard`

From [`packages/app/DESIGN.md`](../../packages/app/DESIGN.md#reduced-motion): programmatic smooth scrolling and continuous Tailwind animation utilities in the app must honor `prefers-reduced-motion: reduce`. The rule enforces the decidable surfaces statically:

- **Unconditional smooth scroll (`behavior: 'smooth'` or `` behavior: `smooth` ``):** use `smoothScrollBehavior()` from `@/hooks/use-reduced-motion` (or an explicit reduced-motion conditional) so scrolling jumps immediately when reduced motion is enabled.
- **Unguarded Tailwind motion utilities (`animate-pulse`, `animate-bounce`, `animate-ping`):** prefix with `motion-safe:` (such as `motion-safe:animate-pulse`, including stacked variants like `dark:motion-safe:animate-pulse`) or pair with `motion-reduce:animate-none` in the same class string, template literal, array, `JSXAttribute`, or `cn`/`clsx`/`cva`/`twMerge` call. (`animate-spin` stays with [`no-hand-rolled-spinner`](#no-hand-rolled-spinner), which routes spinners to `<Spinner />`.)
- **Unguarded `scroll-smooth` utility:** prefix with `motion-safe:scroll-smooth` or pair with `motion-reduce:scroll-auto` in the same class expression.

Unlike JSX-only rules, the class-string check visits every string literal and template literal in scope, so lookup maps (`Record<State, string>`) and class arrays outside JSX are checked alongside JSX `className` props.

The rule does NOT catch:

- JS-driven motion such as `requestAnimationFrame` loops, `Element.animate()`, rotating timers, or canvas/force-graph camera and birth animations (for example `GraphView`): those are gated with `useReducedMotion()` / `prefersReducedMotion()` and verified by review and real Chromium browser tests.
- CSS `@keyframes` or transitions in `.css` stylesheets, which oxlint does not visit.
- Dynamically constructed class names or scroll behavior variables whose literal value is not visible at the property site.

Included: `packages/app/src/**/*.ts`, `packages/app/src/**/*.tsx`, `lint-plugins/ok-rules/__fixtures__/require-reduced-motion-guard.fixture.tsx`. Excluded: the test-only files [`test-only-source-file.mjs`](../../test-support/test-only-source-file.mjs) lists, and `**/*.stories.tsx`.

Rule: [`require-reduced-motion-guard.ts`](rules/require-reduced-motion-guard.ts). Fixture: [`require-reduced-motion-guard.fixture.tsx`](__fixtures__/require-reduced-motion-guard.fixture.tsx). Test: [`require-reduced-motion-guard.uncached.test.ts`](tests/require-reduced-motion-guard.uncached.test.ts).

## Suppression

Inline `// oxlint-disable-next-line` comments silence individual diagnostics. The form names the plugin, the rule and the reason:

```tsx
// oxlint-disable-next-line ok/<rule-name> -- <reason>
<span>…</span>
```

Use the config rule's name for a fixed duration allowed by the Playwright fixed-wait rule.

```ts
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- <reason>
await page.waitForTimeout(duration);
```

Two scopes, and the choice between them is meaningful:

- `// oxlint-disable-next-line ok/<rule-name> -- reason` silences the next line. Use it for a genuine one-off exception.
- `// oxlint-disable ok/<rule-name> -- reason` at the top of a file silences the whole file. Use it **only** as a pre-rule backlog marker (see the ratchet contract in the rule's section above), never to opt a new file out.

`no-raw-browser-storage` takes no suppression: a directive that turns it off fails CI, as its section says.

The `--` separator is required; oxlint reads everything after it as the reason. These replaced biome's `// biome-ignore lint/plugin/<rule>: <reason>` and `// biome-ignore-all` pair, which oxlint does not honour.

Current production suppressions:

| rule | line-level | file-level (backlog) |
| - | - | - |
| `no-physical-direction-utility` | 4 | 66 |
| `no-raw-html-interactive-element` | 0 | 19 |
| `require-windowshide-on-spawn` | 6 | 0 |
| `microcopy-ellipsis` | 2 | 0 |
| `no-unwrapped-user-facing-string` | 1 | 0 |
| `no-hand-rolled-spinner` | 1 | 0 |
| `no-raw-error-toast` | 0 | 7 |
| `no-raw-uuid-validator` | 29 | 0 |

The file-level counts track suppressions. The [raw-error backlog](#no-raw-error-toast) also lists notices outside the matcher.

**Where an inline suppression can and cannot sit.** A suppression comment needs a line of its own directly above the reported span, which is a property of the *formatting* rather than of the rule. On a JSX attribute that means the attribute must already be on its own line. A `{/* oxlint-disable-next-line */}` child covers the element that follows it, not a text node that starts after that element.

## Adding a new rule

### 1. Author the rule module

Drop `<rule-name>.mjs` in `rules/`. A rule is an ESLint-shaped visitor object; `context.report({ node, message })` emits the diagnostic:

```js
import { docsUrl } from '../docs.mjs';

const URL = docsUrl('<rule-name>');
const MESSAGE = `<problem>. <fix-noun>. See ${URL}`;

export const ruleName = {
  meta: {
    type: 'problem',
    docs: { description: '<one line>', url: URL },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!/* matches */ false) return;
        context.report({ node, message: MESSAGE });
      },
    };
  },
};
```

**No prose comments.** Rule modules are `.mjs` or `.ts`, and the [no-comments policy](../no-comments/README.md) applies to both. Rationale goes in this README, in the rule's own section.

**Message shape (load-bearing).** The diagnostic message has three parts in order: (1) the problem statement, (2) the fix-noun naming the action that resolves it, (3) `See <docs-URL>` built by `docsUrl('<rule-name>')` so no message hand-writes the base URL.

### 2. Register the rule

Import it in [`index.mjs`](index.mjs), add it to the `declared` map, then switch it on in [`oxlint.config.ts`](../../oxlint.config.ts) as `'ok/<rule-name>': 'error'`, and add the same entry to [`__fixtures__/oxlint.fixtures.json`](__fixtures__/oxlint.fixtures.json), the config the fixture tests lint with.

If the rule you are adding documents a calibrated measurement, an internal file list, or anything else that should not reach a public clone, do not follow this step as written. That path is documented in a maintainers-only checklist that is not part of this clone; if you cannot reach it, open an issue describing what the rule would enforce and leave the registration to a maintainer rather than guessing at the shape.

### 3. Scope it, if it is not workspace-wide

Add a `RULE_SCOPES['<rule-name>']` entry in [`scope.mjs`](scope.mjs): an array of globs where a leading `!` excludes. A file is in scope when it matches at least one positive glob and no negative one. Include the rule's own fixture path so the fixture test can fire.

Scope lives here rather than in `oxlint.config.ts#overrides` because **oxlint's `overrides[].files` does not honour `!` negation** (measured on oxlint 1.66.0: with the rule `off` at root and an override of `files: ['lint-plugins/ok-rules/__fixtures__/**', '!**/*.fixture.tsx']`, the rule still fired on the excluded fixture — the negative glob did not subtract from the positive one. Re-check this on an oxlint upgrade; if negation lands, this whole scope table becomes revisitable) — a negative glob in that list does not subtract from a positive one, so an override-scoped rule silently fires on its exclusions. Biome's `includes` did honour it, which is why the rules this replaced could scope in config.

**Workspace-wide is a claim about this table, not about oxlint.** A rule with no `RULE_SCOPES` entry is one no entry here narrows; it is not a rule oxlint feeds every file in the repo. Selection happens first and is narrower: `ignorePatterns` in [`oxlint.config.ts`](../../oxlint.config.ts) drops `/reports/**`, `/specs/**`, `.agents/skills/**`, `.codex/skills/**`, `lint-plugins/no-comments/__fixtures__/**` and `lint-plugins/ok-rules/__fixtures__/**` before any rule sees them, and naming one of those files positionally on the command line does not override it (measured on oxlint 1.80.0: `--debug=files` prints nothing for such a file while a control under `packages/` is listed, and `--no-ignore` does not rescue it — that flag governs `.gitignore`, not this list). In the monorepo, the root `.husky/pre-commit` hook runs `lint-staged` with the root `package.json`, which routes staged `public/openknowledge/**/*.{ts,tsx,mjs}` files through oxlint.

### 4. Author the fixture file

Drop `<rule-name>.fixture.tsx` in `__fixtures__/`, pairing positive cases (must fire) with negative cases (must NOT fire), each labelled. Include a boundary negative: the nearest shape the rule must NOT match. The directory is in `oxlint.config.ts#ignorePatterns` so the deliberately-bad content does not break the main lint; `__fixtures__/oxlint.fixtures.json` enables the rules the fixture tests lint with, one entry per rule; a rule missing from it fires nothing on its fixture, so its own fixture test fails.

### 5. Author the fixture-file test

Put it at `lint-plugins/ok-rules/tests/<rule-name>.uncached.test.mjs`, not in a package. The `.uncached.test` suffix runs it in the uncached cross-package tier (`vitest.uncached.config.ts`): CI's `open-knowledge / tier-guards (uncached)` cell, every whole-suite `turbo run`, which names `test:uncached` beside `test`, and an agent round when the test file itself changes, or when a path its read declaration names changes and either the jobs the validation workflow's should-run output gates, that cell among them, do not run for that change on a pull request or the round cannot read whether they do. A package's cached test tier would replay a stale pass when only the rule or `oxlint.config.ts` changed, unless that package's Turbo key hashed both. The tests in that directory check that every rule the `ok` plugin registers has one. Write it as plain JavaScript.

The tier's global setup, `test-support/ok-rules-fixture-lint.ts`, runs oxlint once over every fixture with the fixture config and hands the report to the tests; a watch-mode rerun lints again. Every rule test fails when that run could not start, exited other than 1, gave no JSON report, linted a different number of files than the directory's `*.fixture.tsx` files, or reported a diagnostic on no fixture. `lintOkRulesFixture` in `test-support/read-ok-rules-config.test-helper.ts` returns one fixture's diagnostics from the report, each with its rule code, `line:column` position and message, in a fixed order. A diagnostic that names no rule (a rule that threw while linting that fixture, or a fixture oxlint could not parse) fails that fixture's test with oxlint's message, as it does the scope meta-test, which reads every fixture. oxlint also drops every other JS-plugin diagnostic on a file where a rule threw, so a rule whose scope reaches other fixtures fails their tests too. Run outside the tier, it fails and prints the command that runs the test. Assert the exact list of your rule's fire positions, filtered by its own code:

```js
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = '<rule-name>';
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its positive cases, by its own code, and on no negative case', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === `ok(${RULE})`);
    expect(fires.map((fire) => fire.position)).toEqual(['12:5', '18:5']);
    for (const fire of fires) {
      expect(fire.message).toContain('<fix-noun>');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`lint-plugins/ok-rules/README.md#${RULE}`);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });
});
```

The positions list is the point. Its length is the exact count, so it catches a weakened rule (a positive stops firing) and a widened one (a negative starts firing). It also catches what a count cannot: a rule that stops firing on one positive and starts firing on a negative keeps the same total but changes the list. Filtering by the rule's own code catches a rule registered under the wrong name. A rule with more than one message asserts each fire's branch beside its position, as `no-sentinel-signal-target.uncached.test.mjs` does. After editing the fixture, take the new positions from the failure diff and check each lands on a positive case.

### 6. Verify

```bash
# 1. Rule loads and the main lint stays clean:
pnpm run lint:oxlint

# 2. Fixture test fires the diagnostic on positive cases (from the OpenKnowledge root):
pnpm exec vitest run --config vitest.uncached.config.ts <rule-name>

# 3. Mutation check (manual, one-time during dev):
#    Temporarily break the rule's predicate; re-run the test; confirm it FAILS;
#    restore it; re-run; confirm it passes.

# 4. False-positive widening check (manual, one-time):
#    Add a positive case to the fixture WITHOUT adding its position to the test.
#    Re-run; confirm it FAILS. This verifies the positions list is load-bearing.
```

### 7. Document the rule in this README

Add a `### \`<rule-name>\`` section: what it catches, what it deliberately does NOT catch, the `**Scope**` note if it is scoped, and the Rule / Fixture / Test links. The anchor must match `docsUrl('<rule-name>')`, i.e. `#<rule-name>`, because the fixture test asserts the message links here.

## Out of scope

- **Autofix.** oxlint JS-plugin diagnostics are diagnostic-only here; these rules name the fix rather than applying it. If autofix is required, a different enforcement mechanism is needed.
- **Type-aware discrimination.** These rules run on the untyped AST. Where the type system carries the discriminating signal, precedent #lint-rules-are-oxlint-plugins's decision tree routes to a TypeScript Language Service plugin instead.
- **CLI string content.** `process.stderr.write('...')` / `console.log` template-literal content is not reliably matchable and is left to review discipline.

## References

- [oxlint custom JS plugins](https://oxc.rs/docs/guide/usage/linter/plugins.html)
- [PRECEDENTS.md #lint-rules-are-oxlint-plugins](../../PRECEDENTS.md#custom-lint-enforcement) — the custom-lint-enforcement convention
- [`lint-plugins/no-comments/README.md`](../no-comments/README.md) — the sibling oxlint plugin and the comment policy that governs these modules

[feedback-surfaces-guide]: ../../plugins/ok/skills/feedback-surfaces/SKILL.md

### `no-direct-capability-read`

Read public reply action capabilities through the core readers, `can`, `whyNot`, and `assignableRolesOf`. This rule rejects direct action access on `reply.capabilities`, local aliases, reader results, nested destructuring, and truthiness checks such as `if (caps.edit)`. Passing the whole capabilities object to a reader is allowed. It checks known public action names and computed dynamic access. Unrelated internal properties such as `canEdit`, plugin hooks, and protocol features are outside its matcher. It is a syntactic check, not cross-function dataflow analysis.

**Scope:** package production source and the control plane, excluding capability readers, tests, and the existing internal boolean-permission readers. Those internal decisions use boolean values rather than public action entries.

[Rule](rules/no-direct-capability-read.mjs) · [Fixture](__fixtures__/no-direct-capability-read.fixture.tsx) · [Test](tests/no-direct-capability-read.uncached.test.mjs)
