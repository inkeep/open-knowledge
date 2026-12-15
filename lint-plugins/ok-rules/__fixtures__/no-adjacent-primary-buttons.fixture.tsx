// FIXTURE — drives `no-adjacent-primary-buttons.uncached.test.mjs` via shell-out
// to oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases (a primary button directly after another — rule must fire on
// the second) paired with negative cases (a non-primary neighbour, something
// between them, an unknown variant). The exact positions list in the test
// catches both a weakened rule and a widened one.

declare const Button: any;
declare const DialogAction: any;
declare const AlertDialogAction: any;
declare const DialogCancel: any;
declare const DialogFooter: any;
declare const Trans: any;
declare const save: () => void;
declare const publish: () => void;
declare const tone: 'default' | 'outline';
declare const props: Record<string, unknown>;

// === Positive cases — must fire ===

// (1) Two Buttons with no variant: both take the default, primary variant.
export function Positive1() {
  return (
    <div>
      <Button onClick={save}>Save</Button>
      <Button onClick={publish}>Publish</Button>
    </div>
  );
}

// (2) An explicit variant="default" beside a dialog action, across a comment.
export function Positive2() {
  return (
    <DialogFooter>
      <Button variant="default">Save draft</Button>
      {/* the confirm */}
      <DialogAction type="submit">Publish</DialogAction>
    </DialogFooter>
  );
}

// (3) Three in a fragment: the second and the third each fire.
export function Positive3() {
  return (
    <>
      <AlertDialogAction>One</AlertDialogAction>
      <Button variant={'default'}>Two</Button>
      <Button>Three</Button>
    </>
  );
}

// === Negative cases — must NOT fire ===

// (a) A primary beside an outline cancel, and a destructive beside a primary.
export function Negative1() {
  return (
    <DialogFooter>
      <DialogCancel>Cancel</DialogCancel>
      <Button variant="outline-mono">Later</Button>
      <Button>Save</Button>
      <Button variant="destructive">Delete</Button>
    </DialogFooter>
  );
}

// (b) Text, an element or an expression between two primaries breaks adjacency.
export function Negative2({ note }: { note: string }) {
  return (
    <div>
      <Button>Save</Button>
      or
      <Button>Publish</Button>
      <span />
      <Button>Archive</Button>
      {note}
      <Button>Export</Button>
    </div>
  );
}

// (c) A non-literal variant, or a spread that may carry one, is unknown and never primary.
export function Negative3() {
  return (
    <div>
      <Button variant={tone}>Save</Button>
      <Button>Publish</Button>
      <Button {...props}>Export</Button>
    </div>
  );
}

// (d) Primaries in different parents are not next to each other.
export function Negative4() {
  return (
    <div>
      <div>
        <Button>Save</Button>
      </div>
      <div>
        <Button>
          <Trans>Publish</Trans>
        </Button>
      </div>
    </div>
  );
}
