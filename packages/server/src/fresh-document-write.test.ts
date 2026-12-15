import { Node, Project, SyntaxKind } from 'ts-morph';
import { expect, test } from 'vitest';
import { isFreshDocumentWrite } from './fresh-document-write.test-helper.ts';

test.each([
  ['const draft = new Document(name); applyAgentMarkdownWrite(draft, markdown);', true],
  ['const draft = resident; applyAgentMarkdownWrite(draft, markdown);', false],
  [
    'const draft = new Document(name); seed(); applyAgentMarkdownWrite(draft, markdown); function seed() { draft.getText("source").insert(0, "old"); }',
    false,
  ],
  [
    'const draft = new Document(name); applyAgentMarkdownWrite(draft, seed()); function seed() { draft.getText("source").insert(0, "old"); return "new"; }',
    false,
  ],
  [
    'const draft = new Document(name); try { seed(); applyAgentMarkdownWrite(draft, markdown); } function seed() { draft.getText("source").insert(0, "old"); }',
    false,
  ],
  [
    'const draft = new Document(name); try { throw new Error(); } finally { applyAgentMarkdownWrite(draft, markdown); }',
    false,
  ],
  [
    'const draft = new Document(name); try { const divergence = applyAgentMarkdownWrite(draft, input.markdown, input.position ?? "append"); } finally { draft.destroy(); }',
    true,
  ],
  [
    'for (let draft = new Document(name), i = 0; i < 2; i++) { applyAgentMarkdownWrite(draft, markdown); }',
    false,
  ],
  [
    'const draft = new Document(name); return { get text() { applyAgentMarkdownWrite(draft, markdown); return ""; } };',
    false,
  ],
  [
    'const draft = new Document(name); return { set text(value) { applyAgentMarkdownWrite(draft, value); } };',
    false,
  ],
  [
    'const draft = new Document(name); return class Writer { constructor() { applyAgentMarkdownWrite(draft, markdown); } };',
    false,
  ],
  ['const draft = new Document(name, resident); applyAgentMarkdownWrite(draft, markdown);', false],
  [
    'const draft = new Document(name); return () => applyAgentMarkdownWrite(draft, markdown);',
    false,
  ],
  [
    'const draft = new Document(name); for (const item of items) { applyAgentMarkdownWrite(draft, item); }',
    false,
  ],
  ['const draft = new Document(name); applyAgentMarkdownWrite(draft, seed(draft));', false],
  [
    'const draft = new Document(name); draft.getText("source").insert(0, "old"); applyAgentMarkdownWrite(draft, markdown);',
    false,
  ],
  [
    'const draft = new Document(name); inspect(draft); applyAgentMarkdownWrite(draft, markdown);',
    false,
  ],
])('classifies untouched constructed documents: %s', (body, fresh) => {
  const brain = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
  const source = brain.createSourceFile(
    'fixture.ts',
    `import { Document } from '@hocuspocus/server'; function write() { ${body} }`,
  );
  const call = source
    .getDescendantsOfKind(SyntaxKind.CallExpression)
    .find(
      (candidate) =>
        Node.isIdentifier(candidate.getExpression()) &&
        candidate.getExpression().getText() === 'applyAgentMarkdownWrite',
    );
  expect(call && isFreshDocumentWrite(call)).toBe(fresh);
});

test('rejects a local constructor with the same name', () => {
  const brain = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
  const source = brain.createSourceFile(
    'fixture.ts',
    'class Document {} function write() { const draft = new Document(name); applyAgentMarkdownWrite(draft, markdown); }',
  );
  const call = source.getFirstDescendantByKindOrThrow(SyntaxKind.CallExpression);
  expect(isFreshDocumentWrite(call)).toBe(false);
});
