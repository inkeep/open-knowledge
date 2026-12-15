// FIXTURE — drives `no-nested-card.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases (a card inside a card — rule must fire on the inner one)
// paired with negative cases (bordered shapes that are not cards, siblings,
// and a card inside portaled content). The exact positions list in the test
// catches both a weakened rule and a widened one.

declare const Card: any;
declare const SettingsActionGroup: any;
declare const SettingsActionRow: any;
declare const SettingsCard: any;
declare const SettingsTable: any;
declare const SettingsMembersTable: any;
declare const Dialog: any;
declare const DialogContent: any;
declare const PopoverContent: any;
declare const items: string[];

// === Positive cases — must fire ===

// (1) A kit group inside a kit card.
export function Positive1() {
  return (
    <SettingsCard title="Plan">
      <SettingsActionGroup>
        <SettingsActionRow action={null}>Seats</SettingsActionRow>
      </SettingsActionGroup>
    </SettingsCard>
  );
}

// (2) A hand-rolled card inside a kit group, deep in the tree and inside a map.
export function Positive2() {
  return (
    <SettingsActionGroup>
      <div className="px-4 py-3">
        {items.map((item) => (
          <div key={item} className="flex flex-col rounded-xl border">
            {item}
          </div>
        ))}
      </div>
    </SettingsActionGroup>
  );
}

// (3) A settings table inside a hand-rolled card, and a Card in a card prop.
export function Positive3() {
  return (
    <div className="divide-y rounded-lg border">
      <SettingsTable caption="Members" />
      <SettingsActionRow action={<Card>Usage</Card>}>Usage</SettingsActionRow>
    </div>
  );
}

// (4) Three levels: the middle and the inner card both fire.
export function Positive4() {
  return (
    <Card>
      <section className="rounded-2xl border p-4">
        <SettingsMembersTable caption="Owners" />
      </section>
    </Card>
  );
}

// === Negative cases — must NOT fire ===

// (a) A rounded-md bordered chip and a border-b divider inside a card.
export function Negative1() {
  return (
    <SettingsActionGroup>
      <span className="rounded-md border px-1.5 text-xs">Owner</span>
      <div className="border-b pb-2">Header</div>
      <div className="rounded-lg border-dashed">Drop files</div>
      <div className="rounded-lg bg-muted">Note</div>
    </SettingsActionGroup>
  );
}

// (b) Sibling cards are not nested.
export function Negative2() {
  return (
    <div className="flex flex-col gap-6">
      <SettingsActionGroup>
        <SettingsActionRow action={null}>Name</SettingsActionRow>
      </SettingsActionGroup>
      <div className="rounded-lg border">Usage</div>
      <Card>Plan</Card>
    </div>
  );
}

// (c) A card inside dialog or popover content renders in a portal, not inside the card.
export function Negative3() {
  return (
    <SettingsActionGroup>
      <SettingsActionRow
        action={
          <Dialog>
            <DialogContent>
              <div className="rounded-lg border">Preview</div>
            </DialogContent>
          </Dialog>
        }
      >
        Edit
      </SettingsActionRow>
      <PopoverContent>
        <Card>Details</Card>
      </PopoverContent>
    </SettingsActionGroup>
  );
}

// (d) A class string that is not static is not read.
export function Negative4({ className }: { className: string }) {
  return (
    <Card>
      <div className={className}>Body</div>
      <div className={`${className} rounded-lg border`}>Body</div>
    </Card>
  );
}
