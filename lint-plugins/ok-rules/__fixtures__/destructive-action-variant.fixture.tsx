// FIXTURE — drives `destructive-action-variant.uncached.test.mjs` via shell-out
// to oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases (a Delete, Remove or Revoke action without the destructive
// variant or flag — rule must fire) paired with negative cases (the compliant
// shapes, other verbs, unknown variants, icon-only buttons). The exact
// positions list in the test catches both a weakened rule and a widened one.

declare const Button: any;
declare const DialogAction: any;
declare const AlertDialogAction: any;
declare const ConfirmationAction: any;
declare const ConfirmationDialog: any;
declare const ConfirmationDialogContent: any;
declare const Trans: any;
declare const Spinner: any;
declare const TrashIcon: any;
declare const useLingui: () => { t: any };
declare const pending: boolean;
declare const tone: 'outline' | 'destructive';
declare const props: Record<string, unknown>;
declare const remove: () => void;

// === Positive cases — must fire ===

// (1) A Button with no variant (so the primary default) labelled Delete.
export function Positive1() {
  return <Button onClick={remove}>Delete project</Button>;
}

// (2) An outline Button labelled through Trans, after an icon.
export function Positive2() {
  return (
    <Button variant="outline">
      <TrashIcon />
      <Trans>Remove member</Trans>
    </Button>
  );
}

// (3) A dialog action whose label is a t template behind a pending spinner.
export function Positive3() {
  const { t } = useLingui();
  return (
    <DialogAction variant="default">
      {pending ? <Spinner /> : null}
      {t`Revoke access`}
    </DialogAction>
  );
}

// (4) An alert dialog action with either branch of a conditional label.
export function Positive4() {
  const { t } = useLingui();
  return <AlertDialogAction>{pending ? t`Deleting` : t`Delete`}</AlertDialogAction>;
}

// (5) A ConfirmationAction whose label prop starts with Delete.
export function Positive5() {
  const { t } = useLingui();
  return <ConfirmationAction label={t`Delete workspace`} variant="default" pending={false} />;
}

// (6) A confirmation with a destructive action and no destructive flag, or a false one.
export function Positive6() {
  const { t } = useLingui();
  return (
    <>
      <ConfirmationDialog title={t`Remove member?`} action={t`Remove member`} />
      <ConfirmationDialogContent title={t`Revoke?`} action="Revoke link" destructive={false} />
    </>
  );
}

// === Negative cases — must NOT fire ===

// (a) The compliant shapes.
export function Negative1() {
  const { t } = useLingui();
  return (
    <>
      <Button variant="destructive">Delete project</Button>
      <DialogAction variant={'destructive'}>{t`Remove`}</DialogAction>
      <ConfirmationAction label={t`Delete`} variant="destructive" pending={false} />
      <ConfirmationDialog title={t`Delete?`} action={t`Delete`} destructive />
      <ConfirmationDialogContent title={t`Revoke?`} action={t`Revoke`} destructive={true} />
    </>
  );
}

// (b) Other verbs, a verb that only starts the word, and a verb later in the label.
export function Negative2() {
  return (
    <>
      <Button variant="outline-mono">Leave workspace</Button>
      <Button>Deleted items</Button>
      <Button>Removed</Button>
      <Button>Undo delete</Button>
      <ConfirmationDialog title="Leave?" action="Leave" destructive={false} />
    </>
  );
}

// (c) An unknown variant or flag, and an icon-only button.
export function Negative3({ destructive }: { destructive: boolean }) {
  return (
    <>
      <Button variant={tone}>Delete</Button>
      <Button {...props}>Delete</Button>
      <ConfirmationDialog title="Delete?" action="Delete" destructive={destructive} />
      <ConfirmationDialog title="Delete?" action="Delete" {...props} />
      <Button variant="ghost" size="icon" aria-label="Delete">
        <TrashIcon />
      </Button>
    </>
  );
}
