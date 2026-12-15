import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Node, Project, SyntaxKind } from 'ts-morph';
import { describe, expect, it } from 'vitest';
import { SERVER_SCAN_ROOT } from './agent-write-pre-drain-coverage.reads.ts';
import { listAgentWriteSpineFiles } from './agent-write-spine-files.test-helper.ts';
import { isFreshDocumentWrite } from './fresh-document-write.test-helper.ts';

const here = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', SERVER_SCAN_ROOT);

const FULL_BODY_OVERWRITE = new Set(['replace', 'patch']);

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

function positionLiterals(call: Node): Set<string> {
  const out = new Set<string>();
  if (!Node.isCallExpression(call)) return out;
  const arg = call.getArguments()[3];
  if (!arg) return out;
  for (const lit of [
    ...(Node.isStringLiteral(arg) ? [arg] : []),
    ...arg.getDescendantsOfKind(SyntaxKind.StringLiteral),
  ]) {
    out.add(lit.getLiteralText());
  }
  return out;
}

function isFunctionLike(n: Node): boolean {
  return (
    Node.isFunctionDeclaration(n) ||
    Node.isFunctionExpression(n) ||
    Node.isArrowFunction(n) ||
    Node.isMethodDeclaration(n)
  );
}

const TRANSACT_CALLBACK_CALLEES = new Set(['transact', 'writeContent']);

function handlerScope(call: Node): Node | undefined {
  for (const anc of call.getAncestors()) {
    if (!isFunctionLike(anc)) continue;
    const parent = anc.getParent();
    if (
      parent &&
      Node.isCallExpression(parent) &&
      TRANSACT_CALLBACK_CALLEES.has(calleeName(parent) ?? '')
    ) {
      continue;
    }
    return anc;
  }
  return undefined;
}

describe('agent-write pre-drain coverage', () => {
  it('every pre-drainable applyAgentMarkdownWrite spine call is preceded by agentWritePreDrain', () => {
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

    const preDrainable = spineCalls.filter((call) => {
      if (isFreshDocumentWrite(call)) return false;
      const positions = positionLiterals(call);
      return positions.size === 0 || [...positions].some((p) => !FULL_BODY_OVERWRITE.has(p));
    });
    expect(preDrainable.length).toBeGreaterThanOrEqual(1);

    const missing = preDrainable
      .filter((call) => {
        const scope = handlerScope(call);
        if (!scope) return true;
        return !scope
          .getDescendantsOfKind(SyntaxKind.CallExpression)
          .some((c) => calleeName(c) === 'agentWritePreDrain' && c.getStart() < call.getStart());
      })
      .map((c) => `${basename(c.getSourceFile().getFilePath())}:${c.getStartLineNumber()}`);
    expect(missing).toEqual([]);
  });

  it('does not exempt a site that writes at a pre-drainable position (planted positive)', () => {
    const brain = newBrain();
    const sf = brain.createSourceFile(
      'planted-append-without-pre-drain.ts',
      `declare function applyAgentMarkdownWrite(...a: unknown[]): void;
       function h(doc: unknown) {
         applyAgentMarkdownWrite(docExtensions, doc, 'x', 'append');
       }`,
    );
    const call = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => calleeName(c) === 'applyAgentMarkdownWrite');
    expect(call).toBeDefined();
    const positions = call ? positionLiterals(call) : new Set<string>();
    expect([...positions]).toEqual(['append']);
    expect([...positions].some((p) => !FULL_BODY_OVERWRITE.has(p))).toBe(true);
  });

  it('exempts a site that only ever writes a full-body overwrite (negative control)', () => {
    const brain = newBrain();
    const sf = brain.createSourceFile(
      'planted-patch-only.ts',
      `declare function applyAgentMarkdownWrite(...a: unknown[]): void;
       function h(doc: unknown) {
         applyAgentMarkdownWrite(docExtensions, doc, 'x', 'patch');
       }`,
    );
    const call = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => calleeName(c) === 'applyAgentMarkdownWrite');
    expect(call).toBeDefined();
    const positions = call ? positionLiterals(call) : new Set<string>();
    expect([...positions].some((p) => !FULL_BODY_OVERWRITE.has(p))).toBe(false);
  });

  it('refuses to exempt an unanalysable position (fail-closed)', () => {
    const brain = newBrain();
    const sf = brain.createSourceFile(
      'planted-dynamic-position.ts',
      `declare function applyAgentMarkdownWrite(...a: unknown[]): void;
       function h(doc: unknown, pos: string) {
         applyAgentMarkdownWrite(docExtensions, doc, 'x', pos);
       }`,
    );
    const call = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .find((c) => calleeName(c) === 'applyAgentMarkdownWrite');
    expect(call).toBeDefined();
    expect(call ? positionLiterals(call).size : -1).toBe(0);
  });
});
