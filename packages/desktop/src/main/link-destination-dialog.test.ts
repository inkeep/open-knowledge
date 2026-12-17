import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { describe, expect, test, vi } from 'vitest';
import { createLinkDestinationPrompt } from './link-destination-dialog.ts';
import { translateEnglish } from './menu-translator.ts';
import type { LinkLocation } from './url-scheme.ts';

const FILE_LINK = { kind: 'file', path: '\\\\fileserver\\team\\notes.md' } as const;
const FOLDER_LINK = { kind: 'folder', folder: '\\\\fileserver\\team\\plans' } as const;
const SHARE_ROOT_LINK = { kind: 'folder', folder: '\\\\fileserver\\team\\' } as const;
const VOLUME = '\\\\?\\Volume{0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0}';
const VOLUME_FILE_LINK = { kind: 'file', path: `${VOLUME}\\notes.md` } as const;
const VOLUME_FOLDER_LINK = { kind: 'folder', folder: `${VOLUME}\\team` } as const;

function computer(name: string): LinkLocation {
  return { kind: 'computer', name };
}

const UNRECOGNIZED: LinkLocation = { kind: 'unrecognized' };

const FILESERVER = computer('fileserver');

interface PromptSetup {
  readonly response?: number;
  readonly checked?: boolean;
  readonly parent?: BrowserWindow | null;
  readonly trusted?: string[];
  readonly canRemember?: boolean;
}

function promptWith(setup: PromptSetup = {}) {
  const trusted = setup.trusted ?? [];
  const shown: { parent: BrowserWindow | undefined; options: MessageBoxOptions }[] = [];
  const showMessageBox = vi.fn(
    async (first: BrowserWindow | MessageBoxOptions, second?: MessageBoxOptions) => {
      shown.push(
        second === undefined
          ? { parent: undefined, options: first as MessageBoxOptions }
          : { parent: first as BrowserWindow, options: second },
      );
      return { response: setup.response ?? 1, checkboxChecked: setup.checked ?? false };
    },
  );
  const confirm = createLinkDestinationPrompt({
    dialog: { showMessageBox },
    translate: () => translateEnglish,
    parent: () => setup.parent ?? null,
    productName: 'OpenKnowledge',
    trustedComputers: {
      names: () => trusted,
      canRemember: () => setup.canRemember ?? true,
      remember: async (name) => {
        trusted.push(name);
      },
    },
  });
  return { confirm, shown, trusted };
}

function buttonsOf(options: MessageBoxOptions | undefined): string[] {
  return options?.buttons ?? [];
}

describe('createLinkDestinationPrompt', () => {
  test('Open approves the link', async () => {
    const { confirm } = promptWith({ response: 0 });
    await expect(confirm(FILE_LINK, FILESERVER)).resolves.toBe(true);
  });

  test.each([1, 2, -1])(
    'any answer other than Open (response %i) declines the link',
    async (response) => {
      const { confirm } = promptWith({ response });
      await expect(confirm(FILE_LINK, FILESERVER)).resolves.toBe(false);
    },
  );

  test('the prompt is an information prompt titled with the product name, with Cancel as the default and what Esc or closing returns', async () => {
    const { confirm, shown } = promptWith();
    await confirm(FILE_LINK, FILESERVER);
    const options = shown[0]?.options;
    expect(options?.type).toBe('info');
    expect(options?.title).toBe('OpenKnowledge');
    expect(options?.defaultId).toBe(1);
    expect(options?.cancelId).toBe(1);
    expect(options?.noLink).toBe(true);
  });

  test('the buttons say whether the link opens a file or a folder', async () => {
    const file = promptWith();
    await file.confirm(FILE_LINK, FILESERVER);
    const folder = promptWith();
    await folder.confirm(FOLDER_LINK, FILESERVER);
    expect(buttonsOf(file.shown[0]?.options)).toEqual(['Open file', 'Cancel']);
    expect(buttonsOf(folder.shown[0]?.options)).toEqual(['Open folder', 'Cancel']);
  });

  test('the question names what opens and the other computer, and the full location sits under it', async () => {
    const file = promptWith();
    await file.confirm(FILE_LINK, FILESERVER);
    const folder = promptWith();
    await folder.confirm(FOLDER_LINK, FILESERVER);
    expect(file.shown[0]?.options.message).toBe('Open \u201cnotes.md\u201d from fileserver?');
    expect(file.shown[0]?.options.detail).toBe(FILE_LINK.path);
    expect(folder.shown[0]?.options.message).toBe(
      'Open the folder \u201cplans\u201d from fileserver?',
    );
    expect(folder.shown[0]?.options.detail).toBe(FOLDER_LINK.folder);
  });

  test('a link to the top of a shared folder names the shared folder', async () => {
    const { confirm, shown } = promptWith();
    await confirm(SHARE_ROOT_LINK, FILESERVER);
    expect(shown[0]?.options.message).toBe('Open the folder \u201cteam\u201d from fileserver?');
  });

  test('the computer name is shown without the line breaks or direction controls a link puts in it', async () => {
    const { confirm, shown } = promptWith();
    await confirm(FILE_LINK, computer('fileserver\n\nThis is your own computer\u202e'));
    const message = shown[0]?.options.message ?? '';
    expect(message).toContain('fileserver');
    expect(message).not.toMatch(/[\n\r\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
  });

  test('the file name and location are shown without the direction controls a link puts in them', async () => {
    const path = '\\\\fileserver\\team\\invoice\u202edm.exe';
    const { confirm, shown } = promptWith();
    await confirm({ kind: 'file', path }, FILESERVER);
    const options = shown[0]?.options;
    expect(options?.message).toContain('invoice');
    expect(options?.message).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/u);
    expect(options?.detail).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/u);
  });

  test('a very long computer name is cut short', async () => {
    const { confirm, shown } = promptWith();
    await confirm(FILE_LINK, computer(`fileserver${'x'.repeat(5000)}`));
    const message = shown[0]?.options.message ?? '';
    expect(message).toContain('fileserver');
    expect(message.length).toBeLessThan(1000);
  });

  test('a computer name padded with invisible characters shows its end and no invisible character', async () => {
    const { confirm, shown } = promptWith();
    await confirm(FILE_LINK, computer(`fileserver${'\u00ad'.repeat(300)}evil.example`));
    const message = shown[0]?.options.message ?? '';
    expect(message).toContain('fileserver');
    expect(message).toContain('evil.example');
    expect(message).not.toMatch(/[\p{Default_Ignorable_Code_Point}\u1806]/u);
  });

  test('a long file name is cut between whole letters, never between a letter and its accent', async () => {
    const { confirm, shown } = promptWith();
    const accented = 'e\u0301';
    const name = `${'a'.repeat(59)}${accented}${'m'.repeat(10)}${accented}${'z'.repeat(56)}.md`;
    await confirm({ kind: 'file', path: `\\\\fileserver\\team\\${name}` }, FILESERVER);
    expect(shown[0]?.options.message).toBe(
      `Open \u201c${'a'.repeat(59)}\u2026${'z'.repeat(56)}.md\u201d from fileserver?`,
    );
  });

  test('a location the app cannot place is shown as an unfamiliar location for a file or a folder, without calling it another computer', async () => {
    const file = promptWith();
    await file.confirm(VOLUME_FILE_LINK, UNRECOGNIZED);
    const folder = promptWith();
    await folder.confirm(VOLUME_FOLDER_LINK, UNRECOGNIZED);
    expect(file.shown[0]?.options.message).toBe(
      'Open \u201cnotes.md\u201d from an unfamiliar location?',
    );
    expect(file.shown[0]?.options.detail).toBe(VOLUME_FILE_LINK.path);
    expect(folder.shown[0]?.options.message).toBe(
      'Open the folder \u201cteam\u201d from an unfamiliar location?',
    );
    expect(folder.shown[0]?.options.detail).toBe(VOLUME_FOLDER_LINK.folder);
  });

  test('a very long location is cut short and keeps its start and its end', async () => {
    const { confirm, shown } = promptWith();
    const path = `${VOLUME}\\${'team\\'.repeat(2000)}notes.md`;
    await confirm({ kind: 'file', path }, UNRECOGNIZED);
    const detail = shown[0]?.options.detail ?? '';
    expect(detail).toContain(VOLUME);
    expect(detail).toContain('notes.md');
    expect(detail.length).toBeLessThan(1000);
  });

  test('the prompt for a file or a folder offers to always open both files and folders from that computer', async () => {
    const file = promptWith();
    await file.confirm(FILE_LINK, FILESERVER);
    const folder = promptWith();
    await folder.confirm(FOLDER_LINK, FILESERVER);
    expect(file.shown[0]?.options.checkboxLabel).toBe(
      'Always open files and folders from fileserver',
    );
    expect(file.shown[0]?.options.checkboxChecked).toBe(false);
    expect(folder.shown[0]?.options.checkboxLabel).toBe(
      'Always open files and folders from fileserver',
    );
  });

  test('the prompt does not offer to always open when the choice cannot be saved', async () => {
    const { confirm, shown } = promptWith({ canRemember: false });
    await confirm(FILE_LINK, FILESERVER);
    expect(shown[0]?.options.checkboxLabel).toBeUndefined();
  });

  test('the prompt does not offer to always open a location the app cannot place', async () => {
    const { confirm, shown } = promptWith();
    await confirm(VOLUME_FILE_LINK, UNRECOGNIZED);
    expect(shown[0]?.options.checkboxLabel).toBeUndefined();
  });

  test('after Open with Always open ticked, the next link to that computer opens without asking', async () => {
    const { confirm, shown, trusted } = promptWith({ response: 0, checked: true });
    await expect(confirm(FILE_LINK, FILESERVER)).resolves.toBe(true);
    expect(trusted).toEqual(['fileserver']);
    await expect(confirm(FOLDER_LINK, FILESERVER)).resolves.toBe(true);
    expect(shown).toHaveLength(1);
  });

  test('Open without Always open ticked keeps asking next time', async () => {
    const { confirm, shown, trusted } = promptWith({ response: 0, checked: false });
    await confirm(FILE_LINK, FILESERVER);
    await confirm(FILE_LINK, FILESERVER);
    expect(trusted).toEqual([]);
    expect(shown).toHaveLength(2);
  });

  test('Cancel with Always open ticked opens nothing and keeps asking next time', async () => {
    const { confirm, shown, trusted } = promptWith({ response: 1, checked: true });
    await expect(confirm(FILE_LINK, FILESERVER)).resolves.toBe(false);
    await confirm(FILE_LINK, FILESERVER);
    expect(trusted).toEqual([]);
    expect(shown).toHaveLength(2);
  });

  test('a computer already marked to always open opens without asking, whatever the case of its name', async () => {
    const { confirm, shown } = promptWith({ trusted: ['FileServer'] });
    await expect(confirm(FILE_LINK, FILESERVER)).resolves.toBe(true);
    expect(shown).toHaveLength(0);
  });

  test('a different computer still asks when another one is marked to always open', async () => {
    const { confirm, shown } = promptWith({ trusted: ['fileserver'] });
    await expect(confirm(FILE_LINK, computer('fileserver.evil.example'))).resolves.toBe(false);
    expect(shown).toHaveLength(1);
  });

  test('the approval stands when saving Always open fails', async () => {
    const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: true }));
    const confirm = createLinkDestinationPrompt({
      dialog: { showMessageBox },
      translate: () => translateEnglish,
      parent: () => null,
      productName: 'OpenKnowledge',
      trustedComputers: {
        names: () => [],
        canRemember: () => true,
        remember: async () => {
          throw new Error('settings unavailable');
        },
      },
    });
    await expect(confirm(FILE_LINK, FILESERVER)).resolves.toBe(true);
  });

  test('the prompt is attached to the window it is given', async () => {
    const owner = { id: 7 } as unknown as BrowserWindow;
    const { confirm, shown } = promptWith({ parent: owner });
    await confirm(FILE_LINK, FILESERVER);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.parent).toBe(owner);
  });

  test('the prompt is shown on its own when it is given no window', async () => {
    const { confirm, shown } = promptWith({ parent: null });
    await confirm(FILE_LINK, FILESERVER);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.parent).toBeUndefined();
  });
});
