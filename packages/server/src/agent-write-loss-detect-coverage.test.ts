import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Node, Project, SyntaxKind } from 'ts-morph';
import { describe, expect, it } from 'vitest';
import { SERVER_SCAN_ROOT } from './agent-write-loss-detect-coverage.reads.ts';
import { listAgentWriteSpineFiles } from './agent-write-spine-files.test-helper.ts';
import { isFreshDocumentWrite } from './fresh-document-write.test-helper.ts';

const here = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', SERVER_SCAN_ROOT);

function newBrain(): Project {
  return new Project({
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: { noLib: true, allowJs: false },
  });
}

function calleeName(call: Node): string | null {
  if (!Node.isCallExpression(call)) return null;
  const expr = call.getExpression();
  if (Node.isIdentifier(expr)) return expr.getText();
  if (Node.isPropertyAccessExpression(expr)) return expr.getName();
  return null;
}

function threadsLossDetect(call: Node): boolean {
  if (!Node.isCallExpression(call)) return false;
  return call
    .getArguments()
    .some((arg) => Node.isCallExpression(arg) && calleeName(arg) === 'agentWriteLossDetect');
}

describe('agent-write loss-detect coverage', () => {
  it('every applyAgentMarkdownWrite spine call threads agentWriteLossDetect', () => {
    const brain = newBrain();
    const spineFiles = listAgentWriteSpineFiles(here);
    expect(spineFiles.length).toBeGreaterThan(0);
    const spineCalls = spineFiles.flatMap((path) =>
      brain
        .addSourceFileAtPath(join(here, path))
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .filter((c) => calleeName(c) === 'applyAgentMarkdownWrite'),
    );
    expect(spineCalls.length).toBeGreaterThanOrEqual(4);
    const missing = spineCalls
      .filter((c) => !isFreshDocumentWrite(c) && !threadsLossDetect(c))
      .map((c) => `${basename(c.getSourceFile().getFilePath())}:${c.getStartLineNumber()}`);
    expect(missing).toEqual([]);
  });

  it('flags a spine call that omits the loss detector (planted positive)', () => {
    const brain = newBrain();
    const sf = brain.createSourceFile(
      'planted-missing-loss-detect.ts',
      `declare function applyAgentMarkdownWrite(...a: unknown[]): void;
       function h(session: { dc: { document: unknown } }) {
         applyAgentMarkdownWrite(session.dc.document, 'x', 'append');
       }`,
    );
    const call = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => calleeName(c) === 'applyAgentMarkdownWrite');
    expect(call).toBeDefined();
    expect(call && threadsLossDetect(call)).toBe(false);
  });

  it('recognizes a spine call that threads the loss detector (positive control)', () => {
    const brain = newBrain();
    const sf = brain.createSourceFile(
      'planted-with-loss-detect.ts',
      `declare function applyAgentMarkdownWrite(...a: unknown[]): void;
       declare function agentWriteLossDetect(s: unknown): unknown;
       function h(session: { dc: { document: unknown } }) {
         applyAgentMarkdownWrite(
           session.dc.document,
           'x',
           'append',
           undefined,
           undefined,
           agentWriteLossDetect(session),
         );
       }`,
    );
    const call = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => calleeName(c) === 'applyAgentMarkdownWrite');
    expect(call).toBeDefined();
    expect(call && threadsLossDetect(call)).toBe(true);
  });
});
