import type { Document } from '@hocuspocus/server';
import { stripFrontmatter } from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  AGENT_WRITE_ORIGIN,
  type AgentWriteLossDetect,
  applyAgentMarkdownWrite,
} from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { type DeriveLossObservation, detectPairedIntakeLoss } from './bridge-loss-detector.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { mdManager, schema } from './md-manager.ts';

const docExtensions = createDocExtensions();

const BLOCKS = [
  '## Entry heading',
  'A plain paragraph with **bold**, `code` and a [link](https://example.test/a).',
  '- one\n- two\n  - nested',
  '1. first\n2. second',
  '- loose one\n\n- loose two',
  '- [ ] open task\n- [x] done task',
  '* star item',
  '> quoted line',
  '> [!NOTE]\n> callout body',
  '| a | b |\n| --- | --- |\n| 1 | 2 |',
  '```ts\nconst x = { a: 1 };\n\nreturn x;\n```',
  '~~~\nunclosed fence',
  '    indented code',
  '$$\nx^2\n$$',
  '$$\nunclosed math',
  '<details>\n<summary>More</summary>\n\nInside details.\n\n</details>',
  '<details>\n<summary>Open</summary>',
  '</details>',
  '<Callout>\n\nJSX body\n\n</Callout>',
  '<Callout>',
  '</Callout>',
  '<!-- a comment -->',
  '<!--\nopen comment',
  'closing -->',
  '```html\n<!--\n```\n\nA <Badge /> after the fence.',
  '[shortcut] and [full][ref]',
  '[ref]: https://example.test/ref',
  'Text with a footnote[^1].',
  '[^1]: The footnote.',
  '---',
  'Setext heading\n===',
  '[[Wiki Link]] and @someone and #tag',
  '![image](https://example.test/i.png)',
  '{1 + 1}',
  '{\nopen expression',
  '}',
  '<div align="center">',
  '</div>',
  '<pre>\nraw',
  '</pre>',
  '<code>\nraw code',
  '</code>',
  'Inline <!-- open comment in a paragraph',
  '  indented continuation',
  'Hard break  \nnext line',
  '- list before blank lines\n\n\n',
  '> quote before blank lines\n\n\n',
  '    indented code before blank lines\n\n\n\n',
];

function asDocument(ydoc: Y.Doc, name = 'log.md'): Document {
  return {
    name,
    awareness: undefined,
    getText: (n: string) => ydoc.getText(n),
    getMap: (n: string) => ydoc.getMap(n),
    getXmlFragment: (n: string) => ydoc.getXmlFragment(n),
    transact: (fn: () => void, origin?: unknown) => ydoc.transact(fn, origin),
    on: ydoc.on.bind(ydoc),
    off: ydoc.off.bind(ydoc),
  } as unknown as Document;
}

function write(
  target: Document,
  markdown: string,
  position: 'replace' | 'append' | 'patch',
  lossDetect?: AgentWriteLossDetect,
): void {
  target.transact(() => {
    applyAgentMarkdownWrite(
      docExtensions,
      target,
      markdown,
      position,
      undefined,
      undefined,
      lossDetect,
      undefined,
    );
  }, AGENT_WRITE_ORIGIN);
}

function appendedSource(current: string, markdown: string): string {
  return `${current.replace(/\n+$/, '')}\n\n${markdown.replace(/^\n+/, '')}`;
}

function fragmentJson(doc: Pick<Y.Doc, 'getXmlFragment'>): unknown {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON();
}

function derivedFromScratch(source: string): unknown {
  const fresh = new Y.Doc();
  fresh.transact(() => composeAndWriteRawBody(fresh, source, 'agent'), AGENT_WRITE_ORIGIN);
  return fragmentJson(fresh);
}

function parsedInputs(run: () => void): string[] {
  const parse = vi.spyOn(mdManager, 'parse');
  try {
    run();
    return parse.mock.calls.map(([markdown]) => markdown);
  } finally {
    parse.mockRestore();
  }
}

function logEntry(index: number): string {
  return [
    `## 2026-11-${String(1 + (index % 28)).padStart(2, '0')} update ${index}`,
    '',
    `Shipped the **storage** change for [ticket ${index}](https://example.test/t/${index}) after \`pnpm check\` passed.`,
    '',
    `- follow-up ${index}: confirm the rollout`,
    '  - nested item with `run()`',
    '- *watch* the metrics',
    '',
    '| Metric | Before | After |',
    '| --- | --- | --- |',
    `| latency | ${100 + index} ms | ${50 + index} ms |`,
    '',
    `> quoted from thread ${index}`,
    '',
    '```ts',
    `const retries = ${index % 5};`,
    '',
    `await run('deploy', { retries });`,
    '```',
    '',
  ].join('\n');
}

afterEach(() => {
  vi.restoreAllMocks();
});

const FILLER = 'A filler paragraph.';

describe('agent append derives the same page as a whole-page derive', () => {
  for (const [earlierIndex, earlier] of BLOCKS.entries()) {
    test(`after block ${earlierIndex}: ${JSON.stringify(earlier.slice(0, 24))}`, () => {
      for (const page of [
        [FILLER, earlier],
        [earlier, FILLER],
        [FILLER, earlier, FILLER],
      ]) {
        for (const appended of BLOCKS) {
          const live = asDocument(new Y.Doc());
          write(live, 'Intro paragraph.', 'replace');
          for (const block of page) write(live, block, 'append');
          const before = live.getText('source').toString();
          write(live, appended, 'append');
          const after = live.getText('source').toString();
          const label = JSON.stringify({ page, appended });
          expect(after, label).toBe(appendedSource(before, appended));
          expect(fragmentJson(live), label).toEqual(derivedFromScratch(after));
        }
      }
    });
  }

  test('a frontmatter page keeps its frontmatter and derives the appended blocks', () => {
    const live = asDocument(new Y.Doc());
    write(live, '---\ntitle: Log\ntags: [a, b]\n---\n\n# Log', 'replace');
    write(live, logEntry(1), 'append');
    write(live, logEntry(2), 'append');
    const after = live.getText('source').toString();
    expect(stripFrontmatter(after).frontmatter).toBe('---\ntitle: Log\ntags: [a, b]\n---\n');
    expect(fragmentJson(live)).toEqual(derivedFromScratch(after));
  });

  test('a write that closes frontmatter at the page start derives the page without it', () => {
    const live = asDocument(new Y.Doc());
    write(live, '---\ntitle: Draft', 'replace');
    write(live, 'intro: first', 'append');

    write(live, '---\ntitle: Draft\n\nintro: first\n\nstatus: open\n---\n\nBody text.', 'patch');

    const after = live.getText('source').toString();
    expect(stripFrontmatter(after).body.trim()).toBe('Body text.');
    expect(fragmentJson(live)).toEqual(derivedFromScratch(after));
  });

  test('an append to a page whose fallback parse stopped splitting keeps the appended text as the whole page does', () => {
    const live = asDocument(new Y.Doc());
    write(live, 'Intro paragraph.', 'replace');
    const strayClosers = Array.from({ length: 21 }, () => '</Callout>');
    write(live, [...strayClosers, FILLER].join('\n\n'), 'append');

    write(live, '## Entry heading', 'append');

    const after = live.getText('source').toString();
    const derived = fragmentJson(live) as { content: unknown[] };
    expect(derived.content.at(-1)).toMatchObject({
      type: 'rawMdxFallback',
      content: [{ type: 'text', text: `${FILLER}\n\n## Entry heading` }],
    });
    expect(derived).toEqual(derivedFromScratch(after));
  });
});

describe('agent append cost', () => {
  test.each([
    { ending: 'one newline', suffix: '' },
    { ending: 'blank lines', suffix: '\n\n' },
  ])(
    'an append to a long log page whose entries end in $ending parses its last blocks and the entry, never the page',
    ({ suffix }) => {
      const entry = (index: number) => `${logEntry(index)}${suffix}`;
      const live = asDocument(new Y.Doc());
      write(live, `# Log\n\n${entry(0)}`, 'replace');
      for (let index = 1; index < 150; index++) write(live, entry(index), 'append');
      const page = live.getText('source').toString();

      const inputs = parsedInputs(() => write(live, entry(150), 'append'));

      const after = live.getText('source').toString();
      expect(after).toBe(appendedSource(page, entry(150)));
      expect(fragmentJson(live)).toEqual(derivedFromScratch(after));
      expect(inputs.length).toBeGreaterThan(0);
      expect(Math.max(...inputs.map((markdown) => markdown.length))).toBeLessThan(
        2 * entry(150).length,
      );
      expect(page.length).toBeGreaterThan(40 * entry(150).length);
    },
  );

  test('an append that reaches earlier blocks parses the whole page', () => {
    const live = asDocument(new Y.Doc());
    write(live, '# Log\n\nSee [the runbook].', 'replace');
    write(live, logEntry(1), 'append');
    const before = live.getText('source').toString();

    const inputs = parsedInputs(() =>
      write(live, '[the runbook]: https://example.test/runbook', 'append'),
    );

    const after = live.getText('source').toString();
    expect(inputs).toContain(stripFrontmatter(after).body);
    expect(after.length).toBeGreaterThan(before.length);
    expect(fragmentJson(live)).toEqual(derivedFromScratch(after));
  });

  test('a staged append against the live page derives from the tail once the page is known', () => {
    const live = new Y.Doc();
    const liveDocument = asDocument(live);
    const stagedWrite = (markdown: string, position: 'replace' | 'append') => {
      const staged = new Y.Doc();
      Y.applyUpdate(staged, Y.encodeStateAsUpdate(live));
      const before = Y.encodeStateVector(staged);
      const stagedDocument = asDocument(staged);
      return parsedInputs(() => {
        staged.transact(() => {
          applyAgentMarkdownWrite(
            docExtensions,
            {
              kind: 'staged',
              document: stagedDocument,
              liveDocument,
              onCommitted: (record) => record(),
            },
            markdown,
            position,
            undefined,
            undefined,
            undefined,
            undefined,
          );
        }, AGENT_WRITE_ORIGIN);
        Y.applyUpdate(live, Y.encodeStateAsUpdate(staged, before), AGENT_WRITE_ORIGIN);
      });
    };
    stagedWrite(`# Log\n\n${logEntry(0)}`, 'replace');
    for (let index = 1; index < 40; index++) stagedWrite(logEntry(index), 'append');
    const page = live.getText('source').toString();

    const inputs = stagedWrite(logEntry(40), 'append');

    const after = live.getText('source').toString();
    expect(after).toBe(appendedSource(page, logEntry(40)));
    expect(fragmentJson(live)).toEqual(derivedFromScratch(after));
    expect(inputs.length).toBeGreaterThan(0);
    expect(Math.max(...inputs.map((markdown) => markdown.length))).toBeLessThan(
      2 * logEntry(40).length,
    );
  });

  test('an edit between appends sends the next append through a whole-page derive', () => {
    const live = asDocument(new Y.Doc());
    write(live, `# Log\n\n${logEntry(0)}`, 'replace');
    write(live, logEntry(1), 'append');
    live.transact(() => live.getText('source').insert(0, 'x'));
    const edited = live.getText('source').toString();

    const inputs = parsedInputs(() => write(live, logEntry(2), 'append'));

    const after = live.getText('source').toString();
    expect(inputs).toContain(stripFrontmatter(after).body);
    expect(after).toBe(appendedSource(edited, logEntry(2)));
    expect(fragmentJson(live)).toEqual(derivedFromScratch(after));
  });

  test('an append on a host that detects derive loss still runs the detection', () => {
    const live = asDocument(new Y.Doc());
    const lost: DeriveLossObservation[] = [];
    const lossDetect: AgentWriteLossDetect = {
      reporter: (_docName, observation) => {
        if (detectPairedIntakeLoss(observation).length > 0) lost.push(observation);
      },
      writerId: null,
    };
    write(live, `# Log\n\n${logEntry(0)}`, 'replace', lossDetect);
    write(live, logEntry(1), 'append', lossDetect);
    live.transact(() => {
      const title = live.getXmlFragment('default').get(0) as Y.XmlElement;
      (title.get(0) as Y.XmlText).insert(0, 'Typed ');
    });

    write(live, logEntry(2), 'append', lossDetect);

    expect(lost).toHaveLength(1);
  });
});
