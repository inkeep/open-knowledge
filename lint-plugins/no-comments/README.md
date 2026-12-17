# `no-comments`

OpenKnowledge writes **no code comments by default**. A comment is legal only when a tool
parses it, or when it carries a contract that code cannot express. Everything else belongs in
the commit message, the PR body, or a `README`.

This directory is the single source of truth for that rule. Its plain-ESM matcher and comment
predicate require no installed packages, so every consumer runs the *same* predicate. Whole-tree
discovery additionally requires the `git` executable on `PATH` to apply ignore rules.

## Running the rule

`pnpm lint` runs `oxlint --max-warnings 0 .`, which loads this plugin from the `jsPlugins`
entry in `oxlint.config.ts`. Loading it is free: the whole-tree run takes the same 6.3s with the
entry as without it. Enforcing costs whatever rendering the findings costs, so the only figure
measured so far is a ceiling — on the *uncleaned* tree the run emits 158,601 diagnostics and
takes 15-20s depending on machine load. The steady state after the cleanup is the loaded-but-
quiet number, not that one.

The editor tier comes with the same install: oxc's editor extensions spawn `oxlint --lsp` from
the project's own `node_modules`, so the language server runs this repo's pinned oxlint and
loads this plugin with it. Verified by driving the server over stdio — opening an in-scope file
publishes this rule's diagnostics as `no-comments(no-comments)`, each carrying the class, the
fix, and the docs anchor, at the lines the CLI reports. Opening a fixture publishes nothing,
because the fixture corpus sits outside the declared scope on purpose.

Two limits are worth knowing before relying on this lane alone:

- JS plugins are alpha upstream and still moving.
- oxc's pure-Rust *standalone* binary accepts a config naming a `jsPlugins` entry, drops the
  plugin, and exits 0 with no warning (oxc-project/oxc#25203). Nothing here runs that binary —
  `pnpm lint` and the editor both use the npm package — but the failure mode is silent where it
  does bite.

## Allowlist

### Tool-parsed directives

`@ts-expect-error <reason>` is judged ahead of the registry because its reason is mandatory: a bare
one is `unreasoned-directive` rather than a directive. Every other admitted shape is a row below.

| id | admitted shape | where the shape has to sit |
|---|---|---|
| `biome-ignore` | `biome-ignore {rule}: {reason}` | first body line |
| `oxlint-disable` | `oxlint-disable` · `oxlint-enable` · `oxlint-disable-next-line` · `oxlint-disable-line` | first body line |
| `eslint-disable` | `eslint-disable` · `eslint-enable` · `eslint-disable-next-line` · `eslint-disable-line` | first body line |
| `vite-ignore` | `@vite-ignore` | first body line |
| `triple-slash-reference` | `/// <reference types="x" />` | anywhere in the body |
| `vitest-environment` | `@vitest-environment {env}` | first body line |
| `ts-nocheck` | `@ts-nocheck` | first body line |
| `ts-check` | `@ts-check` | first body line |
| `license-header` | `SPDX-License-Identifier: {expression}` · `@license {terms}` | the opening lines |
| `legal-comment` | `//! {banner}` · `/*! {banner} */` | the delimiter itself |
| `pure-annotation` | `@__PURE__` · `#__PURE__` | first body line |
| `no-side-effects-annotation` | `@__NO_SIDE_EFFECTS__` · `#__NO_SIDE_EFFECTS__` | first body line |
| `preserve` | `@preserve` | first body line |
| `jsx-pragma` | `@jsxRuntime {runtime}` · `@jsxImportSource {source}` | first body line |
| `bundler-ignore` | `webpackIgnore: true` · `turbopackIgnore: true` · `turbopackOptional: true` | first body line |
| `coverage-ignore` | `v8 ignore {what}` · `c8 ignore {what}` · `istanbul ignore {what}` | first body line |
| `knip-lintignore` | `/** @lintignore {reason} */` | first body line, block form only |

`knip-lintignore` is block-form only because knip reads it that way: `knip.config.ts` declares
`tags: ['-lintignore']` and knip parses JSDoc, so a `// @lintignore` line comment is not
machine-consumed and stays banned.

The build annotations are read by the bundlers this repo actually ships through: rolldown — the
engine under `tsdown`, which builds `core`, `server`, and `cli` — declares `@__PURE__`,
`@__NO_SIDE_EFFECTS__`, and `@vite-ignore` as one `comments.annotation` class, and `@license`,
`@preserve`, `//!` and `/*!` as one `comments.legal` class. Both options are the repo-side
revocation knob the governability test asks for. Deleting one is the silent-green failure this
allowlist exists to prevent: bundle output changes while typecheck, lint, and tests all stay
green. The JSX pragmas are TypeScript's own per-file `commentPragmas`. The bundler ignore keys are
Turbopack's, measured on the version `docs` builds with: it rejects an unknown key and a wrong
value alike, so `webpackIgnore: false` is prose and `webpackIgnore: true` is not.

The legal-comment openers are the one class the gate cannot bound, and the reason is the consumer:
rolldown preserves a comment because of the bang in its delimiter, whatever follows it. An essay
behind `//!` therefore survives the gate, and it is a gaming finding at review rather than a
gate failure — the same disposition every marker-as-license shape gets.

Directives must **begin** the comment, exactly as the tool that reads them requires. Prose that
merely mentions a directive (`// we should biome-ignore this later`) is prose. Shapes whose
grammar takes exactly one argument are anchored on both ends, so
`// @jsxImportSource is what the app config already sets` is prose while
`/** @jsxImportSource preact */` is a directive.

"Begin the comment" means the directive is the comment's first non-blank body line, not merely a
line somewhere inside it. A block comment that opens with a sentence and reaches its directive
three lines down is an essay wearing a directive, and it is prose: the directive still reaches its
tool, but the paragraph in front of it is exactly what this ban exists to delete. `@lintignore` is
the one shape whose grammar forces a wrinkle here, since knip reads JSDoc blocks and not line
comments: it is admitted only when the comment is block-form AND the tag is its headline, which is
what the `block-headline` target in `DIRECTIVE_PATTERNS` means. Write
`/** @lintignore <reason> */` and put the description in the type's name or the commit message.

A comment is code when three things hold: (1) a tool THIS REPO RUNS parses it; (2) the behavior
it buys is one the repo wants and can govern — a suppression the repo's own config cannot revoke
is not governable, which is why knip's built-in `@public`/`@beta`/`@alias` are deliberately
excluded (they silence knip unconditionally and carry no reason; `@lintignore <reason>` is the
single sanctioned knip channel, revocable in `knip.config.ts`); and (3) it carries its reason
wherever the tool's grammar has room for one, as `@ts-expect-error <reason>`,
`biome-ignore <rule>: <reason>`, and `@lintignore <reason>` already do. A shape that satisfies
all three is added to `DIRECTIVE_PATTERNS` in `allowlist.mjs`, not argued about.

Shapes that look like directives and are **excluded**. `/* eslint-env … */` and `/* globals … */`
fail part (1): no ESLint is installed here, and oxlint 1.66 emits the identical `no-undef`
diagnostics whether or not the pragmas are present, so they buy nothing — its governable channel is
the `env` / `globals` block in `.oxlintrc`, not a comment. `// #region` / `// #endregion` fails part
(1) too: an editor folding marker, read by no tool this repo runs, and the section-divider shape the
ban exists to kill. `//# sourceMappingURL=` / `//# sourceURL=` fail part (2): a bundler writes them
into `dist/`, which this scope excludes, so no authored file in scope carries one and the class only
ever admitted hand-written prose that happened to look like a pragma. `prettier-ignore` fails part
(1): no workspace declares Prettier, and Biome reformats straight through the directive. The
classic-runtime `@jsx` and `@jsxFrag` reach nothing: every tsconfig here compiles with
the automatic runtime, under which a factory pragma cannot apply. The eight non-`Ignore` webpack
keys fail part (1): no workspace declares webpack, and Turbopack rejects them. `node-coverage ignore`
was never a grammar at all — Node's own form is `node:coverage disable` — so it named no tool.

`@ts-ignore` is **banned** — it silently outlives the error it suppresses. Use
`@ts-expect-error <reason>`.

### Which directives a file class admits

A directive is licensed by the tool that parses it, and which tools reach a file is a property of
that file's grammar and its role, not of the repository as a whole. So the registry is keyed twice —
by grammar family, and by the file class within it — and every declared pair answers for itself:

| grammar family | file class | the shapes it admits |
|---|---|---|
| `c-family` | `typescript` | the directive registry above |
| `c-family` | `esm-script` | the directive registry above |
| `hash-family` | `shell` | none |

An undeclared pair is refused by name rather than defaulted, because a file class with no answer is
a question nobody asked yet, and silently handing it the JavaScript registry would admit `@ts-nocheck`
in a shell script.

The empty shell row is the three-part test above applied per family, not an oversight. `# shellcheck` is
the shape to reason about: it is a real directive with a real consumer, and nothing in this
repository runs ShellCheck, so here it is prose and the cleanup deleted every one of them. Wire
ShellCheck in and the row earns a shape through the same test every other row passed. A repository
that already runs it starts with that row filled — the registry is data, and the file class is the
level the data belongs at, since the same `# shellcheck` line inside a workflow's `run:` block is
read by actionlint while the one in a `.sh` file here is read by nobody.

### Sanctioned audit tags

Only tags listed in `SANCTIONED_TAGS` in `allowlist.mjs` qualify, and only in files the
corresponding audit scans. Without a tag registry this class admits nothing.

### `jsdoc-type` (the `esm-script` family only)

A JSDoc block whose every line is a bare type annotation (`@type {…}`, `@param {…} x`,
`@returns {…}`, `@typedef`, `@template`, `@satisfies`, `@import {…} from '…'`) is admitted in
the JavaScript strata, where it is the only typing mechanism the language has. The class is
gated on the file class rather than on a hard-coded extension list, so it follows whatever
`esm-script` declares in `no-comments.config.jsonc` — `.mjs` and `.js` here. Two hard edges:
a description after the identifier makes the block prose (the `{type}` is the machine payload;
the sentence after it is exactly what the ban exists to kill), and the same block in a `.ts`
file is prose, because TypeScript has real syntax there.

### `@deprecated`

A JSDoc `@deprecated` block survives; it is read by editors and by consumers. The tag must open
its own line — the same anchoring the sanctioned audit tags get. Prose that merely names it is
prose, in all three laundering shapes `must-fire.fixture.ts` pins: appended to a sentence,
inlined in a narrating block, and backticked as the subject of a discussion.

### Contract markers

A comment may begin with one of three markers:

- `STOP: <contract>` — an in-repo cross-file contract a reader must not break.
- `WARN: <drift warning>` — a sibling that silently drifts if this changes.
- `UPSTREAM(<referent>): <constraint>` — a code shape forced from **outside** the repo.

`UPSTREAM` referents are shape-validated against a registry of their own:

| id | referent form |
|---|---|
| `github-issue` | `owner/repo#N`, or a `github.com` issue or pull URL normalized to it |
| `rfc` | `RFC <n>`, optionally with a section |
| `commonmark` | `CommonMark §<n>` |
| `package-version` | `pkg@<version>`, checked against the version this repo declares |

Normalizing the URL form means the referent a browser hands you is accepted without rewriting. Several referents may be
listed comma-separated when one constraint genuinely has two sources; each part is validated on its
own and one unresolvable part rejects the marker, naming that part rather than the whole list. Prose
about the referents still belongs in the marker body. The legitimacy line: the constraint's origin must be outside the repo — we
patch a dependency, work around its bug, conform to its spec, or absorb a platform quirk.
A surprise in *our own* code never earns a comment; reshape the code instead. Restating a
dependency's own documentation dies. Our bug in third-party costume dies.

### Validated precedent citations

A comment containing `precedent #<name>` survives when `PRECEDENTS.md` lists `<name>`, one
precedent per line under a section heading. Both `` - `<name>`: <rule> `` and
`` - [`<name>`](precedents/<name>.md): <rule> `` are valid. A
citation of one sub-rule, `precedent #<name>(<sub-rule>)`, also needs `<sub-rule>` among the
names that line ends with (`` Sub-rules: `<sub-rule>`, ... ``). The list is read strictly: a list
item that is not a precedent line, a name listed twice, a sub-rule named twice on one line, a
line linking another precedent's file, and a list with no precedent at all each make it
unreadable, and every lane then refuses to judge rather than pass or refuse every citation.

For now a citation by the number a precedent had before precedents were named survives too,
while that number belongs to a listed precedent: `former-precedent-numbers.mjs` holds the table,
and the letter after a number is not checked. The table goes once no citation carries a number.

Limit citations to three non-blank body lines. A citation licenses the reference, not an essay around it.

Point the predicate at a different repository that has no `PRECEDENTS.md` of its own and
citations there are admitted unvalidated instead of being checked against these names - a
foreign `precedent #some-rule` is not a fabrication, and OpenKnowledge's list has no authority
over it.

### Guard-defined metacomment markers

Machine-consumed escape channels owned by a specific guard:

| id | what reads it |
|---|---|
| `error-log-shape-ok` | the error-log discipline guard, which skips a marked log call |
| `defect-class` | Associates a test runner with the class of defects it detects. |
| `tolerated-call-site` | Identifies a remote command whose exit status is deliberately discarded. |

Registering an id in `GUARD_MARKERS` is what makes a marker legal; an unregistered one is prose.
Registration alone is not enough to keep it honest, so a companion test resolves each id to the guard
that reads it and to the paths that guard scans, then fails on any marker sitting outside them — a
copy pasted where no guard looks is prose wearing a marker, which is how this class gets gamed.

### Markers that lead a comment are read only where a comment leads

A guard marker and a licence header are the two classes whose token may legitimately sit below the
first body line: a licence banner runs product line, copyright line, then `@license`, and a guard
marker is often the second half of a short note. Matching them anywhere in the body is what let a
twenty-six line essay survive on one marker buried two thirds of the way down — the marker as a
license, which is the shape the anti-gaming rule calls high severity.

So both classes read only the comment's **opening lines**: the first `OPENING_LINE_WINDOW` non-blank
body lines, blank framing skipped. Three lines admits every real banner and refuses every essay, and
the boundary is pinned in both directions — a marker on the last opening line is read, the same
marker one line further down is prose. The residue is honest and worth stating: two lines of
narration can still precede a marker inside the window, because nothing distinguishes a narration
line from a banner line. What the window buys is that the laundering is bounded by a constant
instead of by the author's patience.

The SPDX form is anchored at both ends on its own line, so narration behind the identifier is prose
too. That end anchor is why classification never sees a carriage return: `classificationText`
strips it once, at the single site where the classifier reads a comment, so an end-anchored pattern
is safe on a CRLF checkout by construction rather than by every future author remembering. The
extractor is untouched — `comment.text` stays the original byte span.

## Violation classes

Each class is the anchor the diagnostic's docs URL points at.

### prose

The comment matches no allowlist class. Delete it, and put the reasoning where it survives
review: the commit message or the PR body.

### banned-directive

`@ts-ignore`. Replace with `@ts-expect-error <reason>`, which fails once the underlying error
disappears.

### unreasoned-directive

`@ts-expect-error` or `@lintignore` with nothing after it. Append the reason inline.

### invalid-precedent

A `precedent #<name>` citation of a name `PRECEDENTS.md` does not list, or of a sub-rule its
precedent's line does not name, or, while citations by number still pass, a number no listed
precedent had (see Validated precedent citations). A malformed citation is refused too: one that
is not `precedent #<name>` or `precedent #<name>(<sub-rule>, ...)` with the sub-rule list closed
on the same line and nothing but a space or punctuation other than `-`, `_` or `(` right after
it. Cite a listed precedent or sub-rule in one of those forms, or drop the citation.

### invalid-upstream-referent

`UPSTREAM(…)` whose referent matches none of the four accepted shapes. A referent that cannot be
resolved is not a citation.

### rot-in-survivor

An allowlisted comment carrying a process-citation token — a spec decision marker, a user-story
or requirement ID, a tracker ticket, a dated audit narrative, a line-number pointer. The
allowlist admits the comment's *purpose*, not a place to park process trail.

Three of these signatures are context-sensitive, because their shapes collide with platform
vocabulary this repo genuinely uses: `M1`-`M4` name Apple Silicon parts, `AC3` is an audio codec,
and `D-BUS` is the Linux desktop bus. Each of those three carries its own term list
(`CONTEXT_TERMS` in `rot.mjs`), and a comment matching its list is exempt from that signature
alone - codec words do not excuse a decision marker, and hardware words do not excuse an
acceptance criterion. Every term is held to the same closure discipline as the signatures: a term
with no negative fixture fails the suite.

The exemption is comment-scoped, and that is a deliberate accepted looseness rather than an
oversight. A comment that names platform vocabulary *and* separately carries genuine process
metadata keeps the metadata: `// STOP: M3 chip scaling blocks the M7 milestone` is admitted whole,
because `chip` exempts the milestone signature for the entire comment. Separating the two would
mean distinguishing a cue that explains the token from one that merely shares the sentence, which
no positional rule does - the distance between `arm64 ... M1` (must be exempt) and
`D-Bus ... D12` (should fire) is four characters. The fixtures name this trade explicitly.

## Scope

Scope is declared, not compiled in: `no-comments.config.jsonc` at the repository root names the
grammar families (an extension list plus an extractor id), the named units that cross a family
with a list of roots, and the exclusion set. Membership is DERIVED from `units[].roots` crossed
with the family's extensions, plus any explicit `units[].files`; the walk roots and the
directories discovery prunes derive from the same declaration. The matcher in `scope.mjs`
compiles that config. Whole-tree discovery also removes candidates that Git reports as ignored,
using the ignore rules Git resolves from the containing worktree, including parent-directory
rules when the scope root is nested in a repository. Git filtering retains tracked candidates
even beneath an ignored directory, and untracked nonignored source before staging; the declared
static scope still applies to both. A non-Git content directory retains filesystem discovery
when Git is installed. Missing Git or unexpected
Git failures stop discovery rather than silently disabling ignore handling.
Read the config rather than a restatement here: this paragraph has drifted from the real scope
twice, because an enumeration in prose has nothing checking it.

`scope.test.mjs` also pins discovery against `git ls-files`, so an in-scope file git does not
track yet fails it by name: track it if it is source, move it outside the declared roots if it is
scratch, or declare generated output in `.gitignore` (or in `exclude` for a non-Git adopter).

A family that no unit names is declared but ungated: it gives the extractor a grammar to read
that extension under, while contributing nothing to membership. That is how a family reaches the
predicate before it reaches the gate.

A `**/<name>/**` exclusion additionally prunes any directory called `<name>` during discovery —
without it the walk descends into `node_modules` and its symlink farm. A path-shaped exclusion
(`docs/.source/**`) filters but does not prune. A root or file the config
declares but the tree lacks is recorded as declared-absent rather than raised as an error.

The matcher uses only built-in modules. The reference expanders in `expandBraces` are `picomatch` and
`micromatch`. Only `*`, `**`, literal segments and comma alternations are implemented, and every
other shape is refused by name rather than compiled into a pattern that governs a set the config
never wrote.

Before invoking Git, discovery sets `LC_ALL=C` for consistent diagnostics and removes repository redirection and upward-discovery controls.
The baseline scrub removes GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_NAMESPACE, and GIT_PREFIX. The discovery controls add GIT_CEILING_DIRECTORIES and GIT_DISCOVERY_ACROSS_FILESYSTEM for this scope; they do not redefine every Git helper's contract. Caller command-scope configuration is also removed: GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and the indexed GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> entries. Git configuration files, including configured ignore files,
remain an input: this scrub is not isolation from all Git configuration.

Static `exclude` rules and Git ignore rules serve different boundaries. Static exclusions also
work for non-Git adopters and can prune directories before filesystem traversal. Git filtering
follows the walk so force-added tracked files under an ignored directory are retained. This
change removes ignored candidates from parsing, not all traversal cost; the with/without-output
gate timings are separate observations, not a controlled performance benchmark.

### Symlinks are never followed

Discovery walks real entries only: a symlink is not followed, whether its own path is in scope or
it points at a directory the walk would have descended, and an entry discovery cannot read is
skipped.

## The lexer

### Why not `context.sourceCode.getAllComments()`

The oxlint rule re-lexes `sourceCode.text` with the shared extractor so the same code also works outside the linter.

### Position model

Every position in this family is a UTF-16 code-unit offset into the file's text; offsets are
the only position currency that crosses a module boundary. Source text is never iterated by
code point (no `[...source]` / `Array.from(source)` over source), because that silently
re-indexes astral characters. `line`/`column` are a rendering, not a position: they count LF
only, exist for human-facing CLI output, and are never handed to another tool that
owns its own line map — the oxlint rule reports ranges and lets oxlint render them with its
own ECMAScript-terminator line map.

`extract.mjs` finds comments without a TypeScript dependency. It is a single-pass state machine over
`code`, `template`, `jsxTag`, and `jsxChildren` frames, and it resolves the two genuine
ambiguities by leaning toward comment recall:

- **`/` — regex or division?** A regex may only start where a value may not have just ended, so
  the scan checks the previous significant token. After `)`, `]`, `}`, an identifier, a number,
  a string, or a value keyword, `/` is division. Everything else opens a regex. A regex literal
  cannot span a line, so a scan that reaches a newline rewinds and treats the `/` as division —
  which keeps a trailing comment on a line of arithmetic visible.
- **`<` — JSX or comparison?** Only in `.tsx` / `.jsx`, and only in expression position. A type
  parameter list is separated out by its `,`, its `extends`, or the `(` that follows its closing
  `>`. Reading JSX as generics costs a line; reading generics as JSX would swallow the rest of
  the file, so the tie breaks toward generics.

### The hash family

`extract-hash.mjs` is the second lexer, reading the families whose comment opens with `#`. It
shares the position model and the zero-dependency property, and it dispatches on a dialect
resolved from the file's extension — or, for an extensionless unit member, from the extensions
its family declares. An extension no dialect claims is refused by name rather than read under a
neighbouring grammar, because reading one family's bytes with another family's lexer does not
fail quietly: the slash lexer over shell source finds no `#` comment at all and invents one out
of the `//` in a URL.

One dialect: `shell`, whose word-initial rule and frame stack are the hard case (heredoc
queue, command substitution, parameter expansion, arithmetic, ANSI-C quoting). Its
comment-position reference is the pinned `shfmt` differential. Line one is structural: the
extractor emits a shebang under its own kind, so no lane ever reports it as a comment.

Multi-line markers work differently here. A `#` comment is one line, so a marker whose
continuation is indented under its head is joined into one comment by the classifier, never by
the extractor; the join keeps the byte-exact span, so a stripper deletes exactly what it read.
An unindented following line stays a separate comment and is prose.
