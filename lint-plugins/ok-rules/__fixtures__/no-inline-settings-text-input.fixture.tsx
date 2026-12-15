// FIXTURE — drives `no-inline-settings-text-input.uncached.test.mjs` via
// shell-out to oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases (a text input inside a settings row or group, outside any
// dialog — rule must fire) paired with negative cases (the dialog-edit shape,
// non-text inputs, inputs outside rows). The exact positions list in the test
// catches both a weakened rule and a widened one.

declare const Input: any;
declare const Textarea: any;
declare const FieldControl: any;
declare const InputGroup: any;
declare const InputGroupInput: any;
declare const InputGroupTextarea: any;
declare const SettingsActionRow: any;
declare const SettingsActionGroup: any;
declare const SettingsRowLabel: any;
declare const Dialog: any;
declare const DialogContent: any;
declare const AlertDialogContent: any;
declare const Popover: any;
declare const PopoverContent: any;
declare const Switch: any;

// === Positive cases — must fire ===

// (1) An Input as a row's action, and a Textarea as a row child.
export function Positive1() {
  return (
    <SettingsActionGroup>
      <SettingsActionRow action={<Input defaultValue="acme" />}>
        <SettingsRowLabel label="Slug" />
      </SettingsActionRow>
      <SettingsActionRow action={null}>
        <Textarea defaultValue="About this workspace" />
      </SettingsActionRow>
    </SettingsActionGroup>
  );
}

// (2) A Base UI FieldControl and an input group directly in a settings group,
//     and an Input in a popover, which is not a dialog.
export function Positive2() {
  return (
    <SettingsActionGroup>
      <FieldControl name="name" />
      <InputGroup>
        <InputGroupInput type="email" />
        <InputGroupTextarea />
      </InputGroup>
      <Popover>
        <PopoverContent>
          <Input type="text" />
        </PopoverContent>
      </Popover>
    </SettingsActionGroup>
  );
}

// === Negative cases — must NOT fire ===

// (a) The sanctioned shape: the row holds the value and an edit dialog holds the input.
export function Negative1() {
  return (
    <SettingsActionRow
      action={
        <Dialog>
          <DialogContent>
            <FieldControl name="slug" />
            <Input />
          </DialogContent>
        </Dialog>
      }
    >
      <SettingsRowLabel label="Slug" />
      <AlertDialogContent>
        <Textarea />
      </AlertDialogContent>
    </SettingsActionRow>
  );
}

// (b) Inputs that are not text fields, and controls that are not inputs.
export function Negative2() {
  return (
    <SettingsActionGroup>
      <Input type="checkbox" />
      <Input type="file" />
      <Input type={'hidden'} />
      <SettingsActionRow action={<Switch />}>Sync</SettingsActionRow>
    </SettingsActionGroup>
  );
}

// (c) A text input outside any settings row, such as a list search box.
export function Negative3() {
  return (
    <div>
      <InputGroup>
        <InputGroupInput type="search" placeholder="Find a member" />
      </InputGroup>
      <Input />
    </div>
  );
}
