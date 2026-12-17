import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { withHarnessLocalHost } from './local-kind-characterization.test-helper';
import { agentWriteMdRequest } from './test-harness';

const MARKDOWN_LOOKING =
  'first line   \n\n\n\nsee [x](missing-target.md) and [[missing-page]]\n\ttabbed line\n';

const TEXT_DOCUMENTS = {
  'app.ts': `const a = 1;   \n\n\n\n// ${MARKDOWN_LOOKING}`,
  'config.json': `{\n  "note": "${MARKDOWN_LOOKING.replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"   \n}\n\n\n\n`,
  Makefile: `build:\n\techo building   \n\n\n\n# ${MARKDOWN_LOOKING}`,
} as const;

const PAGE_PATH = 'notes.md';
const PAGE_DOC_NAME = 'notes.md';

const fixture = new Map<string, Uint8Array>([
  [PAGE_PATH, new TextEncoder().encode(MARKDOWN_LOOKING)],
  ...Object.entries(TEXT_DOCUMENTS).map(
    ([path, text]) => [path, new TextEncoder().encode(text)] as const,
  ),
]);

const WriteAnswerSchema = z.object({
  brokenLinks: z.array(z.object({ href: z.string() })),
});

async function json<T>(response: Promise<Response>, schema: z.ZodType<T>): Promise<T> {
  const answer = await response;
  expect(answer.status, await answer.clone().text()).toBe(200);
  return schema.parse(await answer.json());
}

describe('text documents on the local host get no Markdown checks', () => {
  test('an agent write to a code, config or Makefile document answers no broken links', async () => {
    await withHarnessLocalHost(fixture, async ({ port }) => {
      const write = (documentPath: string, markdown: string) =>
        json(
          agentWriteMdRequest(port, { markdown, position: 'replace', documentPath }),
          WriteAnswerSchema,
        );

      const page = await write(PAGE_DOC_NAME, MARKDOWN_LOOKING);
      expect(page.brokenLinks.map((link) => link.href)).toContain('missing-target.md');

      for (const [path, text] of Object.entries(TEXT_DOCUMENTS)) {
        const answer = await write(path, `${text}// ${MARKDOWN_LOOKING}`);
        expect(answer.brokenLinks, path).toEqual([]);
      }
    });
  });
});
