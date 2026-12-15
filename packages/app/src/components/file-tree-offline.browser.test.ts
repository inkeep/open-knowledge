import { expect, test } from 'vitest';
import { applyUploadStateIndicators } from './file-tree-upload-state';

function row(path: string): HTMLElement {
  const element = document.createElement('div');
  element.dataset.type = 'item';
  element.dataset.itemPath = path;
  return element;
}

test('a row not saved on this device tells assistive technology so, until it is saved', () => {
  const root = document.createElement('div');
  const saved = row('saved.md');
  const unsaved = row('unsaved.md');
  const described = row('described.md');
  described.setAttribute('aria-description', 'set elsewhere');
  root.append(saved, unsaved, described);

  applyUploadStateIndicators(
    root,
    new Map([
      [
        'unsaved.md',
        { fileName: 'unsaved.md', states: [{ kind: 'not-saved' }], daemon: undefined },
      ],
    ]),
    undefined,
  );
  expect(unsaved.getAttribute('aria-description')).toBe('It opens once the cloud can be reached.');
  expect(saved.hasAttribute('aria-description')).toBe(false);

  applyUploadStateIndicators(root, new Map(), undefined);
  expect(unsaved.hasAttribute('aria-description')).toBe(false);
  expect(described.getAttribute('aria-description')).toBe('set elsewhere');
});

test('a status mark names its file with invisible and direction controls spelled out', () => {
  const root = document.createElement('div');
  const spoofed = row('report\u202Efdp.csv');
  root.append(spoofed);

  applyUploadStateIndicators(
    root,
    new Map([
      [
        'report\u202Efdp.csv',
        { fileName: 'report\u202Efdp.csv', states: [{ kind: 'not-saved' }], daemon: undefined },
      ],
    ]),
    undefined,
  );

  const labelledBy = spoofed.getAttribute('aria-labelledby');
  const mark = labelledBy === null ? null : root.querySelector(`[id="${labelledBy}"]`);
  const name = mark?.getAttribute('aria-label') ?? '';
  expect(name.startsWith('report\\u202efdp.csv, ')).toBe(true);
  expect(name).not.toContain('\u202E');
});

test('a failure title names its file with invisible and direction controls spelled out', () => {
  const root = document.createElement('div');
  const spoofed = row('report\u202Efdp.csv');
  root.append(spoofed);

  applyUploadStateIndicators(
    root,
    new Map([
      [
        'report\u202Efdp.csv',
        { fileName: 'report\u202Efdp.csv', states: [{ kind: 'unfinished' }], daemon: undefined },
      ],
    ]),
    undefined,
  );

  const labelledBy = spoofed.getAttribute('aria-labelledby');
  const mark = labelledBy === null ? null : root.querySelector(`[id="${labelledBy}"]`);
  const name = mark?.getAttribute('aria-label') ?? '';
  expect(name).toBe("report\\u202efdp.csv, Couldn't finish uploading report\\u202efdp.csv");
});
