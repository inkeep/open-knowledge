import { expect, test } from 'vitest';
import { refusingExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

const RLO = String.fromCodePoint(0x202e);
const SHOWN_RLO = `${String.fromCharCode(92)}u202e`;

function errorMessage(structured: unknown): string {
  return String((structured as { error?: { message?: unknown } }).error?.message);
}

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
