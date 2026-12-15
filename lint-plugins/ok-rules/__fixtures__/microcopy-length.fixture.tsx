// FIXTURE — drives `microcopy-length.uncached.test.mjs` via shell-out to
// oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases (copy over a budget — rule must fire) paired with negative
// cases at and just under each budget, plus copy the extractor deliberately
// cannot measure. The exact positions list in the test catches both a weakened
// rule (a positive stops firing) and a widened one (a negative starts firing).

declare const Trans: any;
declare const Plural: any;
declare const FieldDescription: any;
declare const TooltipContent: any;
declare const SettingsRowLabel: any;
declare const SettingsReadOnlyRow: any;
declare const SettingsViewOnlyRow: any;
declare const SettingsFieldRow: any;
declare const SettingsChoiceField: any;
declare const SettingsSwitchRow: any;
declare const SettingsSelectRow: any;
declare const SettingsTextEditRow: any;
declare const SettingsSection: any;
declare const SettingsSectionLayout: any;
declare const useLingui: () => { t: any };
declare const msg: any;
declare const plural: any;
declare const flag: boolean;
declare const count: number;
declare const name: string;
declare const describe: () => string;

const longHint = 'Use only lowercase letters, numbers and hyphens in the address of this page';
const shortHint = 'Lowercase letters, numbers and hyphens';
const periodHint = 'Shown to everyone.';
const loopA: string = loopB;
const loopB: string = loopA;

// === Positive cases — must fire ===

// (1) A string-literal description of 11 words on a read-only row.
export function Positive1() {
  return (
    <SettingsReadOnlyRow
      label="Files"
      description="Pages and other editable documents that count toward this plan limit"
    />
  );
}

// (2) A t-tagged description that ends with a period, on a switch row.
export function Positive2() {
  const { t } = useLingui();
  return <SettingsSwitchRow label={t`Word wrap`} description={t`Wrap long lines.`} />;
}

// (3) Both breaches at once on a select row: 12 words and a closing period.
//     Each is reported separately.
export function Positive3() {
  const { t } = useLingui();
  return (
    <SettingsSelectRow
      label={t`Language`}
      description={t`Your own notes stay in the language you wrote them in, always.`}
    />
  );
}

// (4) The tag reached through a renamed destructuring of useLingui().
export function Positive4() {
  const { t: translate } = useLingui();
  return <SettingsRowLabel label={translate`Plan`} description={translate`Billed monthly.`} />;
}

// (5) A description held in a same-file const, reported at the use.
export function Positive5() {
  return <SettingsViewOnlyRow label="Address" value="x" description={longHint} />;
}

// (6) Each branch of a conditional is measured on its own; only the long one fires.
export function Positive6() {
  const { t } = useLingui();
  return (
    <SettingsFieldRow
      label={t`Theme`}
      description={
        flag ? t`Short phrase` : t`Pick a theme for the editor and every other surface here`
      }
    />
  );
}

// (7) The right side of && and both sides of ?? are measured.
export function Positive7() {
  const { t } = useLingui();
  return (
    <>
      <SettingsChoiceField label="Theme" description={flag && t`Follows the OS.`} />
      <SettingsChoiceField label="Theme" description={periodHint ?? t`Follows the OS.`} />
    </>
  );
}

// (8) SettingsTextEditRow's dialog-side fieldDescription, through t({ message }),
//     and its row description through t(msg``).
export function Positive8() {
  const { t } = useLingui();
  return (
    <SettingsTextEditRow
      label="Slug"
      description={t(msg`Shown in the address bar.`)}
      fieldDescription={t({ message: 'Lowercase letters, numbers and hyphens only.' })}
    />
  );
}

// (9) FieldDescription children: Trans with a placeholder and a nested element.
export function Positive9() {
  return (
    <FieldDescription>
      <Trans>
        Counts toward <span className="font-medium">{name}</span>’s plan limits for storage and
        seats, billed monthly
      </Trans>
    </FieldDescription>
  );
}

// (10) A plural block inside a t template measures its other branch.
export function Positive10() {
  const { t } = useLingui();
  return (
    <SettingsRowLabel
      label="Seats"
      description={t`${plural(count, { one: '# seat', other: '# seats in use across every project in this whole workspace' })}`}
    />
  );
}

// (11) A three-sentence tooltip.
export function Positive11() {
  return (
    <TooltipContent>
      <Trans>Owners can delete the project. Admins can invite people. Members can edit pages.</Trans>
    </TooltipContent>
  );
}

// (12) A tooltip whose sentences are split across sibling elements: only the
//      collapsed children reach three.
export function Positive12() {
  return (
    <TooltipContent>
      <span className="font-medium">
        <Trans>Owners can delete it.</Trans>
      </span>
      <span>
        <Trans>Admins can invite. Members edit.</Trans>
      </span>
    </TooltipContent>
  );
}

// (13) Outside <Trans>, an expression child with known copy contributes that
//      copy, so the sentences add up across the two elements.
export function Positive13() {
  const { t } = useLingui();
  return (
    <TooltipContent>
      <span>{t`Owners can delete it.`}</span>
      <span>{t`Admins can invite. Members edit.`}</span>
    </TooltipContent>
  );
}

// (14) A same-file hook's returned copy, followed one level from a const bound
//      to its call and from a direct call: an if branch, a ternary branch and
//      an arrow's expression body. Each fires at its own text, once, however
//      many surfaces use the hook.
function useNameHint(kind: string) {
  const { t } = useLingui();
  if (kind === 'email') return t`People see your email address. Add a name so they know who you are`;
  return kind === 'none' ? undefined : t`Synced from your account.`;
}
const shortNameHint = () => t`Shown on your profile.`;

export function Positive14() {
  const nameHint = useNameHint('email');
  return (
    <>
      <SettingsTextEditRow label="Name" description={nameHint} />
      <SettingsRowLabel label="Name" description={useNameHint('none')} />
      <SettingsRowLabel label="Name" description={shortNameHint()} />
    </>
  );
}

// === Negative cases — must NOT fire ===

// (a) Exactly 10 words, no period: at the budget, not over it.
export function Negative1() {
  return (
    <SettingsReadOnlyRow
      label="Files"
      description="Pages and other editable documents that count toward the plan"
    />
  );
}

// (b) A description ending in a question mark or an ellipsis is not a closing period.
export function Negative2() {
  const { t } = useLingui();
  return (
    <>
      <SettingsSwitchRow label="Sync" description={t`Sync now?`} />
      <SettingsSwitchRow label="Sync" description={t`Syncing...`} />
    </>
  );
}

// (c) Section-level descriptions are not field descriptions.
export function Negative3() {
  const { t } = useLingui();
  return (
    <>
      <SettingsSection
        title={t`Storage`}
        description={t`Everything in this workspace counts toward the storage in your plan.`}
      />
      <SettingsSectionLayout
        title={t`Storage`}
        description={t`Everything in this workspace counts toward the storage in your plan.`}
      />
    </>
  );
}

// (d) A short const, a parameter, a call and a cyclic binding are unmeasurable or within budget.
export function Negative4({ hint }: { hint: string }) {
  return (
    <>
      <SettingsRowLabel label="Slug" description={shortHint} />
      <SettingsRowLabel label="Slug" description={hint} />
      <SettingsRowLabel label="Slug" description={describe()} />
      <SettingsRowLabel label="Slug" description={loopA} />
    </>
  );
}

// (e) A two-sentence tooltip, and a tooltip that is one Plural element.
export function Negative5() {
  return (
    <>
      <TooltipContent>
        <Trans>Owners can delete the project. Admins can invite people.</Trans>
      </TooltipContent>
      <TooltipContent>
        <Plural value={count} one="Owner" other="Owners" />
      </TooltipContent>
    </>
  );
}

// (f) A long label or title is not a description; a description on an
//     unrelated component is out of this rule's reach.
export function Negative6() {
  const { t } = useLingui();
  return (
    <>
      <SettingsRowLabel
        label={t`A label long enough to break the description budget if it were one.`}
      />
      <div title="A title long enough to break the description budget if it were one." />
      <ConfirmCard description="Everyone loses access, and its published pages come down for good." />
    </>
  );
}

// (g) The left side of && is a condition, not copy, even when it holds a string.
export function Negative7() {
  return <SettingsRowLabel label="Slug" description={longHint && shortHint} />;
}

// (h) Inside <Trans> an expression is a placeholder, one word, whatever it holds.
export function Negative8() {
  return (
    <FieldDescription>
      <Trans>Owned by {longHint}</Trans>
    </FieldDescription>
  );
}

// (i) Functions the extractor does not follow: an imported hook, a nested
//     callback's return inside a same-file hook, a call inside a followed
//     function, a member read, and a same-file hook used only on a label.
function useNestedHint() {
  const { t } = useLingui();
  const notes = [1].map(() => {
    return t`A nested callback returns this, which is not the hook's own copy.`;
  });
  return notes[0];
}
function useDelegatingHint() {
  return useLongLabel();
}
function useLongLabel() {
  const { t } = useLingui();
  return t`A label long enough to break the description budget if it were one.`;
}

export function Negative9({ row }: { row: { note: string } }) {
  return (
    <>
      <SettingsRowLabel label="Name" description={useImportedHint()} />
      <SettingsRowLabel label="Name" description={useNestedHint()} />
      <SettingsRowLabel label="Name" description={useDelegatingHint()} />
      <SettingsRowLabel label="Name" description={row.note} />
      <SettingsRowLabel label={useLongLabel()} />
    </>
  );
}

// (j) A FieldDescription holding only an expression with no copy, and an empty one.
export function Negative10({ example }: { example: string | null }) {
  return (
    <>
      <FieldDescription>{example}</FieldDescription>
      <FieldDescription />
    </>
  );
}

declare const ConfirmCard: any;
declare const t: any;
import { useImportedHint } from './hints';

declare const SettingsMeterRow: any;

// (k) A usage bar row's description is helper text like any other row's: 12
//     words with a closing period fires twice, a phrase within budget does not.
export function PositiveMeter() {
  return (
    <SettingsMeterRow
      label="Files"
      description="Uploads count toward the storage limit of every project in this workspace."
      value="1 GB"
      valueText="1 GB of 10 GB"
    />
  );
}

export function NegativeMeter() {
  return (
    <SettingsMeterRow
      label="Files"
      description="Images, videos, PDFs and other uploads"
      value="1 GB"
      valueText="1 GB of 10 GB"
    />
  );
}

declare const SelectOrdinal: any;
declare const select: any;
declare const selectOrdinal: any;
declare const role: string;

// (l) Plural, select and selectOrdinal are measured by their `other` branch,
//     in every form the extractor reads; a long `one` branch alone does not fire.
export function PositiveBranching() {
  const { t } = useLingui();
  return (
    <>
      <SettingsReadOnlyRow
        label="Seats"
        description={<Plural value={count} one="# seat" other="# seats in use across every project in this one workspace" />}
      />
      <SettingsReadOnlyRow
        label="Rank"
        description={<SelectOrdinal value={count} one="#st" other="# place among every project in this one whole workspace today" />}
      />
      <SettingsRowLabel
        label="Role"
        description={t`${select(role, { owner: 'Owner', other: 'Member who can read and edit every page in this workspace' })}`}
      />
      <SettingsRowLabel
        label="Rank"
        description={t`${selectOrdinal(count, { one: '#st', other: '# place among every project in this one whole workspace today' })}`}
      />
      <SettingsRowLabel
        label="Seats"
        description={plural(count, { one: '# seat', other: '# seats in use across every project in this one workspace' })}
      />
      <FieldDescription>
        <Trans>
          Shared by <Plural value={count} one="# person" other="# people across every project in this one workspace" />
        </Trans>
      </FieldDescription>
    </>
  );
}

export function NegativeBranching() {
  return (
    <SettingsReadOnlyRow
      label="Seats"
      description={<Plural value={count} one="# seat in use across every single project in this one big workspace" other="# seats in use across this workspace" />}
    />
  );
}

declare const SettingsRowDescription: any;

// (m) The kit's row description holds helper text, as FieldDescription does.
export function PositiveRowDescription() {
  return (
    <SettingsRowDescription>
      Shown to every person who opens a page anywhere in this workspace.
    </SettingsRowDescription>
  );
}

export function NegativeRowDescription() {
  return <SettingsRowDescription>Shown to everyone in this workspace</SettingsRowDescription>;
}
