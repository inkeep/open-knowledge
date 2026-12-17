# Locale review and promotion

OpenKnowledge enumerates fourteen interface locales and offers twelve of them in the language
picker. The two it withholds are withheld for a layout reason, not a translation one. This file
records which of the twelve a reader of the language has actually read, which is a different
question from which ones are offered, and it is the file to update when that changes.

Completeness is not the bar and never was. Every catalog in `src/locales/` is full, because the
agent that writes a string writes its thirteen translations in the same change. What most of them
have not had is a reader — someone who reads the language telling us the words are right.

**Being unread does not hold a language back from the picker.** It used to, and the effect was
backwards: the people who could tell us a translation was wrong were the same people who could
never encounter it, because it was not offered to them. So the twelve ship, they ship labelled as
machine-translated where that is what they are, and corrections come back through
[the translation page](https://openknowledge.com/docs/contribute/translations) as detailed issues.

What that does not do is let us claim they are reviewed. The table below is the whole of that
claim, and most rows say `unreviewed` for as long as that is true.

## The state of each locale

| Locale | Language | Status | Basis | Evidence | Blocked by |
| --- | --- | --- | --- | --- | --- |
| `en` | English | source | — | — | — |
| `es` | español | vouched | A Spanish-reading team member | Audited in-product during the initial rollout; no packet review on record | — |
| `zh-Hans` | 简体中文 | vouched | Requested externally; serves as the coverage instrument | Stray English is unmissable inside Han script, so coverage is verified — but no reader of Chinese has judged the wording | — |
| `zh-Hant` | 繁體中文 | unreviewed | — | — | — |
| `hi` | हिन्दी | unreviewed | — | — | — |
| `ar` | العربية | unreviewed | — | — | right-to-left layout |
| `fr` | français | unreviewed | — | — | — |
| `bn` | বাংলা | unreviewed | — | — | — |
| `pt-BR` | português (Brasil) | unreviewed | — | — | — |
| `id` | Indonesia | unreviewed | — | — | — |
| `ur` | اردو | unreviewed | — | — | right-to-left layout |
| `ko` | 한국어 | unreviewed | — | — | — |
| `pl` | polski | unreviewed | — | — | — |
| `ru` | русский | unreviewed | — | — | — |

`source` is the catalog whose `msgstr` is the English text itself; there is nothing to review.

`unreviewed` is a complete, machine-checked catalog no native reader has seen. Eleven of fourteen,
and nine of those eleven are offered in the picker anyway. That pairing is the honest state of
this project's interface translations and the reason this file exists.

`reviewed` is the bar this file describes: someone who reads the language read it and said so
where a stranger can find it. **No locale holds this status yet.** The first one to earn it will
be the first review this process actually produced.

`vouched` is weaker, and exists so the two locales that shipped in the picker before this file
did are recorded truthfully rather than rounded up. Neither has had a native review; each was
offered for a stated reason that is not one. Recording it this way is not an accusation, it is
the point of having a record: `zh-Hans` in particular is the locale most likely to have real
users and the one with no reader, which makes it the obvious first packet to send out.

A **blocker** is a reason the locale cannot be offered however good its catalog is. Both current
blockers are the same one, and it is about layout rather than words. Their catalogs stay
complete and freshness-gated in the meantime.

## The right-to-left blocker, in detail

`ar` and `ur` are complete and correct as text. What is not finished is the chrome around the
text. Setting `dir="rtl"` does mirror most of it — the shell is flex and grid, which follow the
writing mode without being asked, and user-authored text isolates via `dir="auto"` so filenames
and document bodies keep their own direction. What remains, measured against a running app with
`appearance.language: ar` and `<html dir="rtl">`:

- **Text that stays left-aligned inside a right-to-left pane.** `text-left` sits outside the
  logical-property lint rule's scope by design, and forty-odd uses survive in the chrome. Six
  computed to `text-align: left` on the document surface alone — the same six as in English,
  which is what makes them wrong rather than incidental.
- **`ml-auto` spacers that push the wrong way.** They mean "shove this to the far end of the
  row", which under `rtl` becomes the near end. Trailing affordances land beside their labels
  instead of opposite them.
- **Arrows, chevrons and disclosure triangles that do not mirror.** They are static icons, so a
  right-pointing chevron keeps pointing right when forward has become left. The panel-collapse
  control is the one you see first; there are around 150 directional icon uses in the chrome.
- **`tracking-*` on section headings.** The most visible defect, and the one least about
  direction: 0.7px of letter-spacing on `الملفات`, `الخصائص`, `المخطط` and every command-palette
  group heading pulls Arabic apart at the joins, which for a cursive script is not a spacing
  change but a rendering fault.
- **Physical margins and padding landing on the far side.** Small individually, systematic in
  aggregate.
- **The Electron menu bar**, built in the main process, with no direction handling at all.
- **Code tokens inside troubleshooting notes displace under the bidi algorithm.** A note that
  names `~/.codex/config.toml` or `trust_level = "trusted"` mid-sentence reorders its punctuation
  and path separators in `ar` and `ur`. `troubleshootingText` resolves every note to a plain
  `string | null` before the connection dialog renders it, so there is no seam at which a token
  could be isolated. The fix is for the resolver itself to return a node, letting each token
  render as `<code dir="ltr">`. This is part of the remaining layout work.

The [`ok/no-physical-direction-utility` rule](../../../../lint-plugins/ok-rules/README.md#no-physical-direction-utility)
checks scoped JSX class attributes for physical margin, padding and inset utilities. Its
file-level `oxlint-disable` directives track the pre-rule backlog, and the rule scope excludes
the shadcn primitives under `components/ui/`. A green lint run confirms the rule's covered cases.
Check the layout issues above in a running right-to-left app.

None of that is a reason not to review the words. It is a reason not to offer the language while
the layout renders them wrongly, and it is why the packet below is a file rather than an
instruction to run the app: a contributor who opened OpenKnowledge in Arabic today would spend
the hour on defects that are not theirs.

This table is parsed, not just read: `scripts/generate-locale-review-packet.mjs` refuses to build
a packet for a locale with no row here, and `scripts/generate-locale-review-packet.test.mjs` pins
it against `SUPPORTED_LOCALES`, `PICKER_LOCALES` and `LAYOUT_DEFERRED_LOCALES`. A row cannot drift
away from the code it describes without failing the suite.

## Running a review

### 1. Build the packet

```bash
node scripts/generate-locale-review-packet.mjs fr --out /tmp/fr-review.md
```

One Markdown file, no links into a checkout. The reviewer needs a text editor and nothing else —
no clone, no install, no running app. That constraint is the point: the people who can do this
review are not necessarily people who can run the repo.

The packet includes the locked glossary, a sample of messages using those terms, and messages
from common interface surfaces. It reports the current catalog size and explains the selection
under **How this sample was chosen**. The sample keeps the review small enough to read closely.

A contributor who *can* run the app should also run it in their language — the picker offers
twelve of them directly, and setting `appearance.language` to `ar` or `ur` runs the other two. That is a better
review than the packet. The packet exists so that not being able to do it is not a blocker.

### 2. Send it out

Community translation feedback goes through detailed issues in `inkeep/openknowledge`. Attach
the packet, or paste it into the issue thread. Ask for what the packet asks for: a list of
numbered strings to change, and what they should say.

### 3. Land what comes back

Corrections are ordinary catalog edits. Fill the `msgstr` in `src/locales/<locale>/messages.po`,
run `pnpm --dir packages/app run i18n`, and commit every `.po` file that changed. If a correction
changes one of the locked nouns, change it in [`GLOSSARY.md`](./GLOSSARY.md) **and sweep every
message in that locale that uses the old form, in the same change** — a half-swept rename leaves
the catalog holding two words for one concept, which is worse than either word alone.

### 4. Record the review

Update this file's table in the same PR: `Status` to `reviewed`, `Basis` to the reviewer's name or
handle, `Evidence` to something a stranger can follow back — a PR number, an issue link, a thread.
"An agent reviewed it" is not evidence and does not count; the entire reason this record exists
is that a model checking another model's translation tells us nothing new.

A review that comes back with corrections is still a review. What decides the status is that a
reader of the language read it, not that they had nothing to say.

## Offering a locale

To offer a deferred locale, resolve its layout blocker, then update the locale lists and review
table together:

- In `packages/core/src/i18n/locales.ts`, remove the tag from `LAYOUT_DEFERRED_LOCALES` and add it
  to `PICKER_LOCALES` in supported-locale order. The Settings picker renders `PICKER_LOCALES`.
- Update the direction check in `packages/core/src/i18n/locales.test.ts` to reflect the resolved
  layout support. It currently requires `LAYOUT_DEFERRED_LOCALES` to equal every locale whose
  direction is `rtl`.
- Clear the locale's `Blocked by` cell in the table above. The packet tests require a recorded
  blocker for each deferred locale and reject a blocker for an offered locale.
- Expect the locale to become auto-detectable. `AUTO_DETECTABLE_LOCALES` holds every supported
  locale outside `LAYOUT_DEFERRED_LOCALES`, so an OS or browser language can now select it. Tests
  that hold a deferred locale out of detection name it directly, so update the cases that name the
  locale you offer. `packages/core/src/i18n/resolve-locale.test.ts` and
  `packages/desktop/tests/main/boot-locale.test.ts` each have one case for `ar-EG` and a separate
  case for `ur-PK`. `packages/app/src/lib/use-apply-config-language.browser.test.tsx` covers only
  `ar`.
- Promoting the last deferred locale empties `LAYOUT_DEFERRED_LOCALES`. `readLocaleTuple` in
  `scripts/generate-locale-review-packet.mjs` rejects an empty tuple, so packet generation and the
  packet tests fail until that reader accepts one.
- `scripts/check-i18n-picker-completeness.mjs` gates every enumerated locale, offered or not, so
  the catalog behind a new picker entry is already complete: a `SUPPORTED_LOCALES` entry backed
  by a partial catalog fails CI from the commit that adds it.
- `packages/app/tests/meta/supported-locales-sync.test.ts` already pins `SUPPORTED_LOCALES`
  against the Lingui config, so the catalog behind the tuple is guaranteed to exist.

The locale tests require `PICKER_LOCALES` to equal the supported set minus
`LAYOUT_DEFERRED_LOCALES`. To hold a new locale back for layout, record it in the deferred set
and name its blocker in the table.

Recording a review is the separate change described above, and it moves the picker in neither
direction: an unreviewed locale is already offered, and a review that comes back with
corrections is a request for edits rather than a removal. A reader telling us the language is
not usable as it stands is the one answer worth acting on that way, and worth writing down.

## Adding a locale nobody asked for

Don't. Every enumerated locale costs a translation on every new string, forever. Fourteen is
already more than the review capacity this project has; adding a fifteenth makes the ratio
worse, not better. The signal worth acting on is a person who wants the language and will read it.

`ru` came from that signal: a team member asked for Russian on 2026-11-18. Its row stays
`unreviewed` until a reader's check is recorded above.
