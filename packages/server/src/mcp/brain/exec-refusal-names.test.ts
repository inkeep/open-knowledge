import { expect, test } from 'vitest';
import { refusingExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { memoryStore, storedFilesOf } from '../../bash/crdt-fs.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

const flag = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
const RLO = String.fromCodePoint(0x202e);
const SHOWN_RLO = `${String.fromCharCode(92)}u202e`;

function errorMessage(structured: unknown): string {
  return String((structured as { error?: { message?: unknown } }).error?.message);
}

test('exec identifies a reserved folder in a new file path', async () => {
  const exec = registeredExec();

  const result = await exec.handler({ command: 'echo x > projects/aux/notes.md' });

  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'invalid-name',
      retryable: false,
      message:
        'Refused: /brain/projects/aux/notes.md. "aux" is a reserved Windows device name. Choose another folder name. Nothing was applied.',
    },
    wrote: [],
  });
});

test.each([
  [
    'mkdir -p docs/CON/deep',
    '"CON" is a reserved Windows device name. Choose another folder name.',
  ],
  [
    'mv notes.md AUX.md',
    '"AUX.md" uses a reserved Windows device name. Change the part of the file name before the first dot.',
  ],
  ["cp notes.md 'draft '", 'Invalid path component "draft ". Remove leading and trailing spaces.'],
  ['echo x > .md', 'Invalid path component ".md". Give the page a name before the extension.'],
])('exec explains the invalid destination of %s', async (command, detail) => {
  const result = await registeredExec().handler({ command });

  expect(result.isError).toBe(true);
  expect(errorMessage(result.structuredContent)).toContain(detail);
});

test('exec explains a new copy destination rejected by both name checks', async () => {
  const result = await registeredExec().handler({ command: "cp notes.md 'bad\\name.md'" });

  expect(errorMessage(result.structuredContent)).toContain(
    'Invalid path component "bad\\\\name.md". Remove any of < > : " \\ | ? * from the name.',
  );
});

test.each([
  ['cp notes.md', 'bad\\name.md'],
  ['cp notes.md', 'AUX.v2/bad\\name.md'],
  ['cp notes.md', 'AUX.v2/ bad\\name.md'],
  ['mv notes.md', 'AUX.v2/bad\\name.md'],
  ['echo x >', 'AUX.v2/bad\\name.md'],
])('exec identifies the backslash that prevents %s from overwriting %s', async (command, name) => {
  const store = memoryStore({ 'notes.md': '# Notes', [name]: 'legacy' });
  const result = await registeredExec(store).handler({ command: `${command} '${name}'` });

  expect(errorMessage(result.structuredContent)).toContain(
    `Invalid path component ${JSON.stringify(name.split('/').at(-1))}. Remove the backslash.`,
  );
});

test('exec explains why a move cannot overwrite a stored asset with a backslash', async () => {
  const store = memoryStore({ 'notes.md': '# Notes' }, [], {
    assets: { 'media/c\\d.txt': { byteLength: 1 } },
  });
  const files = { ...store, storesFiles: storedFilesOf(store) };
  const exec = registeredExec(files);
  const result = await exec.handler({ command: "mv notes.md 'media/c\\d.txt'" });

  expect(result.structuredContent).toMatchObject({ error: { code: 'invalid-name' }, wrote: [] });
  const message = errorMessage(result.structuredContent);
  expect(message).toContain(
    'A move cannot overwrite an existing asset. Choose another destination.',
  );
  expect(message).not.toContain('Remove the backslash.');
});

test.each(['cp', 'mv'])(
  'exec explains why %s needs a free destination for an asset',
  async (op) => {
    const store = memoryStore({ 'bad\\name.md': '# Legacy' }, [], {
      assets: { 'source.png': { byteLength: 1 } },
    });
    const result = await registeredExec(store).handler({
      command: `${op} source.png 'bad\\name.md'`,
    });

    expect(result.structuredContent).toMatchObject({ error: { code: 'invalid-name' }, wrote: [] });
    expect(errorMessage(result.structuredContent)).toContain(
      'An asset cannot replace an existing file. Choose another destination.',
    );
  },
);

test.each(['\u007f'.repeat(150), '\n'.repeat(180), '\t'.repeat(175)])(
  'exec shows the rejected backslash when the quoted component fits, case %#',
  async (prefix) => {
    const name = `${prefix}\\name.md`;
    const store = memoryStore({ 'notes.md': '# Notes', [name]: 'legacy' });
    const result = await registeredExec(store).handler({ command: `cp notes.md '${name}'` });

    expect(errorMessage(result.structuredContent)).toContain('\\\\name.md". Remove the backslash.');
  },
);

test('exec shows the full path and component when complete flags fit', async () => {
  const name = `${flag.repeat(18)}-draft.md`;
  const result = await registeredExec().handler({ command: `echo x > '${name}'` });

  expect(errorMessage(result.structuredContent)).toContain(
    `Refused: /brain/${name}. Invalid path component "${name}".`,
  );
});

test('exec preserves the escape for an unpaired surrogate when shortening a component', async () => {
  const name = String.fromCharCode(0xd800).repeat(200);
  const result = await registeredExec().handler({ command: `echo x > '${name}'` });

  const message = errorMessage(result.structuredContent);
  expect(message).toContain('Invalid path component "\\ud800');
  expect(message).toContain('Use valid Unicode text.');
  expect(message).not.toContain(String.fromCodePoint(0xfffd));
});

test('exec counts the extra bytes used to quote the component', async () => {
  const result = await registeredExec().handler({ command: `echo x > '${'"'.repeat(1024)}'` });

  expect(errorMessage(result.structuredContent)).toContain(
    `Invalid path component "${'\\"'.repeat(512)}…".`,
  );
});

test('exec preserves a distinguishing suffix near the preview limit', async () => {
  const name = `${'a'.repeat(995)}-chapter-twenty-four-final\u007f`;
  const result = await registeredExec().handler({ command: `echo x > '${name}'` });

  expect(errorMessage(result.structuredContent)).toContain(
    `Invalid path component "${'a'.repeat(995)}-chapter-twenty-four`,
  );
});

test.each(['\u007f', '\n'])(
  'exec bounds both previews when escaping %j expands them',
  async (character) => {
    const result = await registeredExec().handler({
      command: `echo x > '${character.repeat(1024)}'`,
    });
    const message = errorMessage(result.structuredContent);

    expect(message).toContain('Remove control characters.');
    expect(Buffer.byteLength(message)).toBeLessThan(2 * 1024 + 128);
  },
);

test('exec leaves no invisible tags when a preview cuts through a flag', async () => {
  const result = await registeredExec().handler({
    command: `echo x > '${'a'.repeat(1005)}${flag}'`,
  });
  const message = errorMessage(result.structuredContent);

  expect(message).toContain('Shorten the name');
  expect(message).not.toMatch(/[\u{e0000}-\u{e007f}]/u);
});

test('exec keeps advice for an overlong name within a 100 KB host response limit', async () => {
  const result = await registeredExec().handler({
    command: `echo x > draft-${'a'.repeat(60_000)}.md`,
  });

  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(100_000);
  const message = errorMessage(result.structuredContent);
  expect(message).toContain('Invalid path component "draft-');
  expect(message).toContain('Shorten the name to 255 UTF-8 bytes or fewer. Nothing was applied.');
});

test('exec escapes unsafe characters in both the path and the invalid component', async () => {
  const result = await registeredExec().handler({ command: `ln -s notes.md 'bad${RLO}\u0085.md'` });

  const message = errorMessage(result.structuredContent);
  expect(message).toContain(`/brain/bad${SHOWN_RLO}\\u0085.md`);
  expect(message).toContain(
    `Invalid path component "bad${SHOWN_RLO}\\u0085.md". Remove control characters.`,
  );
  expect(message).not.toContain(RLO);
  expect(message).not.toContain('\u0085');
});

test('a name refusal without a validator result gives no speculative reason', async () => {
  const exec = registeredExec(undefined, refusingExecCommit('invalid-name', 'moved.md'));

  const result = await exec.handler({ command: 'mv notes.md moved.md' });

  expect(errorMessage(result.structuredContent)).toBe(
    'Refused: /brain/moved.md is not a valid name here. Choose another file or folder name. Nothing was applied.',
  );
});

test('a refusal inside the command names a path with a bidi override escaped', async () => {
  const exec = registeredExec();

  const result = await exec.handler({ command: `echo x > '.ssh/id${RLO}x'` });

  const message = errorMessage(result.structuredContent);
  expect(result.structuredContent).toMatchObject({ error: { code: 'secret-path' } });
  expect(message).toContain(`.ssh/id${SHOWN_RLO}x`);
  expect(message).not.toContain(RLO);
});

test('a case-clash refusal at commit says the two names differ only in letter case or Unicode form and makes no claim about any computer', async () => {
  const exec = registeredExec(
    undefined,
    refusingExecCommit('case-clash', 'c/Straße.md', 'c/strasse.md'),
  );

  const result = await exec.handler({ command: 'mv notes.md moved.md' });

  expect(errorMessage(result.structuredContent)).toBe(
    "Refused: /brain/c/Straße.md differs from /brain/c/strasse.md only in letter case or Unicode form, so the two can't share a folder. Choose another name, or rename the existing one. Nothing was applied.",
  );
});

test('a refusal at commit names both clashing paths with their bidi overrides escaped', async () => {
  const exec = registeredExec(
    undefined,
    refusingExecCommit('case-clash', `img/LOGO${RLO}.png`, `img/logo${RLO}.png`),
  );

  const result = await exec.handler({ command: 'mv notes.md moved.md' });

  const message = errorMessage(result.structuredContent);
  expect(result.structuredContent).toMatchObject({ error: { code: 'case-clash' } });
  expect(message).toContain(`img/LOGO${SHOWN_RLO}.png`);
  expect(message).toContain(`img/logo${SHOWN_RLO}.png`);
  expect(message).not.toContain(RLO);
});
