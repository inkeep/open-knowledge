import { expect, test } from 'vitest';
import { refusingExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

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

test.each([false, true])(
  'exec explains a rejected copy to a backslash name (existing: %s)',
  async (existing) => {
    const store = memoryStore({
      'notes.md': '# Notes',
      ...(existing ? { 'bad\\name.md': 'legacy' } : {}),
    });
    const result = await registeredExec(store).handler({ command: "cp notes.md 'bad\\name.md'" });

    expect(errorMessage(result.structuredContent)).toContain(
      'Invalid path component "bad\\\\name.md". Remove any of < > : " \\ | ? * from the name.',
    );
  },
);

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
