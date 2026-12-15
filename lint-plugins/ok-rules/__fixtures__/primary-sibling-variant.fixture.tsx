// FIXTURE — drives `primary-sibling-variant.uncached.test.mjs` via shell-out
// to oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases (a text button in regular type that renders beside a primary
// button — rule must fire on it) paired with negative cases (a monospace or
// icon-only neighbour, no primary in the row, a primary in another parent, a
// branch that never renders with the primary, a dialog footer, a primary set
// in regular type, an unknown variant). The exact positions list in the test
// catches both a weakened rule and a widened one.

declare const Button: any;
declare const DialogAction: any;
declare const DialogFooter: any;
declare const AlertDialogFooter: any;
declare const Trans: any;
declare const XIcon: any;
declare const Spinner: any;
declare const ImportedAction: any;
declare const saving: boolean;
declare const retry: (() => void) | undefined;
declare const tone: 'ghost' | 'outline';
declare const props: Record<string, unknown>;

// === Positive cases — must fire ===

// (1) A ghost text button beside a primary, written directly in the row.
export function Positive1() {
  return (
    <div>
      <Button>Try again</Button>
      <Button variant="ghost">Report a problem</Button>
    </div>
  );
}

// (2) Every regular-type variant beside a dialog action fires, translated copy included.
export function Positive2() {
  return (
    <div>
      <Button variant="outline">Back</Button>
      <Button variant="secondary">Compare</Button>
      <Button variant="link-muted">
        <Trans>Other options</Trans>
      </Button>
      <DialogAction type="submit">Publish</DialogAction>
    </div>
  );
}

// (3) A primary that renders only sometimes, and a text button in a fragment.
export function Positive3() {
  return (
    <div>
      {retry !== undefined && saving && <Button onClick={retry}>Retry</Button>}
      <>
        <Button variant="ghost">Dismiss</Button>
      </>
    </div>
  );
}

// (4) A text button behind a ternary branch that renders with the primary.
export function Positive4() {
  return (
    <div>
      <Button>Save</Button>
      {saving ? (
        <Button variant="outline">
          <Spinner /> Saving
        </Button>
      ) : null}
    </div>
  );
}

// (5) A same-file component whose button is the row's text button; reported where it is written.
function ReportIssue() {
  if (!saving) return null;
  return <Button variant="ghost">Report</Button>;
}

const RowLink = () => <Button variant="link">Learn more</Button>;

export function Positive5() {
  return (
    <div>
      <Button>Try again</Button>
      <ReportIssue />
      <RowLink />
    </div>
  );
}

// (6) A leading icon does not make a text button icon-only.
export function Positive6() {
  return (
    <div>
      <Button>Save</Button>
      <Button variant="ghost">
        <XIcon /> Discard
      </Button>
    </div>
  );
}

// (7) A row a same-file component returns is checked where it is written, even when a dialog footer renders the component.
function FooterActions() {
  return (
    <>
      <Button variant="outline">Cancel</Button>
      <Button>Save</Button>
    </>
  );
}

export function Positive7() {
  return (
    <DialogFooter>
      <FooterActions />
    </DialogFooter>
  );
}

// (8) Classes that leave a primary in monospace capitals, or a class name the rule cannot read, do not exempt its row.
export function Positive8() {
  return (
    <>
      <div>
        <Button className="h-7 text-xs">Download</Button>
        <Button variant="outline" className="h-7 text-xs">
          Not now
        </Button>
      </div>
      <div>
        <Button className={`${tone} normal-case`}>Allow</Button>
        <Button variant="outline">Deny</Button>
      </div>
    </>
  );
}

// === Negative cases — must NOT fire ===

// (a) Monospace neighbours: outline-mono, ghost-mono, destructive and another primary.
export function Negative1() {
  return (
    <div>
      <Button>Save</Button>
      <Button variant="outline-mono">Later</Button>
      <Button variant="ghost-mono">Skip</Button>
      <Button variant="destructive">Delete</Button>
      <DialogAction>Publish</DialogAction>
    </div>
  );
}

// (b) Icon-only neighbours: an icon size, or nothing but an icon inside.
export function Negative2() {
  return (
    <div>
      <Button>Save</Button>
      <Button variant="ghost" size="icon-sm" aria-label="Close">
        <XIcon />
      </Button>
      <Button variant="outline" aria-label="Dismiss">
        <XIcon />
      </Button>
    </div>
  );
}

// (c) No primary in the row, and a primary wrapped in its own parent.
export function Negative3() {
  return (
    <div>
      <div>
        <Button variant="ghost">Cancel</Button>
        <Button variant="outline">Back</Button>
      </div>
      <div>
        <Button>Save</Button>
      </div>
      <Button variant="ghost">Details</Button>
    </div>
  );
}

// (d) The two sides of one ternary never render together.
export function Negative4() {
  return <div>{saving ? <Button>Saving</Button> : <Button variant="ghost">Edit</Button>}</div>;
}

// (e) A component's returns are alternatives; another file's component is not followed.
function RetryOrEdit() {
  if (retry !== undefined) return <Button onClick={retry}>Retry</Button>;
  return <Button variant="ghost">Edit</Button>;
}

export function Negative5() {
  return (
    <div>
      <RetryOrEdit />
      <Button variant="outline-mono">Back</Button>
      <ImportedAction />
    </div>
  );
}

// (f) A dialog footer sets the type of every button inside it, nested rows included.
export function Negative6() {
  return (
    <>
      <DialogFooter>
        <Button variant="outline">Cancel</Button>
        <DialogAction>Save</DialogAction>
      </DialogFooter>
      <AlertDialogFooter>
        <Button variant="ghost">Keep</Button>
        <Button>Discard</Button>
      </AlertDialogFooter>
      <DialogFooter>
        <div className="flex gap-2">
          <Button variant="ghost">Back</Button>
          <DialogAction>Next</DialogAction>
        </div>
      </DialogFooter>
      <AlertDialogFooter>
        {saving ? null : (
          <>
            <Button variant="outline">Stop</Button>
            <Button>Discard</Button>
          </>
        )}
      </AlertDialogFooter>
    </>
  );
}

// (g) A non-literal variant, or a spread that may carry one, is unknown.
export function Negative7() {
  return (
    <div>
      <Button>Save</Button>
      <Button variant={tone}>Back</Button>
      <Button {...props}>Export</Button>
    </div>
  );
}

// (h) A primary whose own class name sets regular type keeps the buttons beside it in regular type.
export function Negative8() {
  return (
    <>
      <div>
        <Button variant="outline" className="text-xs">
          Deny
        </Button>
        <Button className="text-xs normal-case font-sans">Allow once</Button>
      </div>
      <div>
        <Button className="font-sans">Allow</Button>
        <Button variant="ghost">Later</Button>
      </div>
      <div>
        <Button className="normal-case">Allow</Button>
        <Button variant="outline">Not now</Button>
      </div>
    </>
  );
}
