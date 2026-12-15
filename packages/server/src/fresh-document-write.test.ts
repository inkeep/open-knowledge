import { Node, Project, SyntaxKind } from 'ts-morph';
import { expect, test } from 'vitest';
import { isFreshDocumentWrite } from './fresh-document-write.test-helper.ts';

test.each([
  [
    'const draft = new Document(name); applyAgentMarkdownWrite(docExtensions, draft, markdown);',
    true,
  ],
  ['const draft = resident; applyAgentMarkdownWrite(docExtensions, draft, markdown);', false],
  [
    'const draft = new Document(name); seed(); applyAgentMarkdownWrite(docExtensions, draft, markdown); function seed() { draft.getText("source").insert(0, "old"); }',
    false,
  ],
  [
    'const draft = new Document(name); applyAgentMarkdownWrite(docExtensions, draft, seed()); function seed() { draft.getText("source").insert(0, "old"); return "new"; }',
    false,
  ],
  [
    'const draft = new Document(name); try { seed(); applyAgentMarkdownWrite(docExtensions, draft, markdown); } function seed() { draft.getText("source").insert(0, "old"); }',
    false,
  ],
  [
    'const draft = new Document(name); try { throw new Error(); } finally { applyAgentMarkdownWrite(docExtensions, draft, markdown); }',
    false,
  ],
  [
    'const draft = new Document(name); try { const divergence = applyAgentMarkdownWrite(docExtensions, draft, input.markdown, input.position ?? "append"); } finally { draft.destroy(); }',
    true,
  ],
  [
    'for (let draft = new Document(name), i = 0; i < 2; i++) { applyAgentMarkdownWrite(docExtensions, draft, markdown); }',
    false,
  ],
  [
    'const draft = new Document(name); return { get text() { applyAgentMarkdownWrite(docExtensions, draft, markdown); return ""; } };',
    false,
  ],
  [
    'const draft = new Document(name); return { set text(value) { applyAgentMarkdownWrite(docExtensions, draft, value); } };',
    false,
  ],
  [
    'const draft = new Document(name); return class Writer { constructor() { applyAgentMarkdownWrite(docExtensions, draft, markdown); } };',
    false,
  ],
  [
    'const draft = new Document(name, resident); applyAgentMarkdownWrite(docExtensions, draft, markdown);',
    false,
  ],
  [
    'const draft = new Document(name); return () => applyAgentMarkdownWrite(docExtensions, draft, markdown);',
    false,
  ],
  [
    'const draft = new Document(name); for (const item of items) { applyAgentMarkdownWrite(docExtensions, draft, item); }',
    false,
  ],
  [
    'const draft = new Document(name); applyAgentMarkdownWrite(docExtensions, draft, seed(draft));',
    false,
  ],
  [
    'const draft = new Document(name); draft.getText("source").insert(0, "old"); applyAgentMarkdownWrite(docExtensions, draft, markdown);',
    false,
  ],
  [
    'const draft = new Document(name); inspect(draft); applyAgentMarkdownWrite(docExtensions, draft, markdown);',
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
    'class Document {} function write() { const draft = new Document(name); applyAgentMarkdownWrite(docExtensions, draft, markdown); }',
  );
  const call = source.getFirstDescendantByKindOrThrow(SyntaxKind.CallExpression);
  expect(isFreshDocumentWrite(call)).toBe(false);
});
