import { isTestOnlySourceFile } from '../../../test-support/test-only-source-file.mjs';
/** Structural enforcement of the paired-write contract (precedent #ytext-is-truth). */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type CallExpression,
  type Expression,
  Node,
  Project,
  type SourceFile,
  SyntaxKind,
} from 'ts-morph';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  LOCAL_RUNTIME_SOURCE,
  SERVER_SCAN_ROOT,
  SQLITE_PERSISTENCE_SOURCE,
} from './paired-write-enforcement.reads.ts';

const SANCTIONED_PRIMITIVES = new Set<string>([
  'composeAndWriteRawBody',
  'replaceRawBody',
  'deriveFragmentFromYtext',
]);

const TRANSITIVE_PRIMITIVE_CALLERS = new Set<string>([
  'applyDiskContentToDoc',
  'applyDiskContent',
  'applyAgentMarkdownWrite',
]);

const SANCTIONED_TRANSACT_EXECUTORS = new Set<string>([
  'writeBrainContent',
  'application.writeContent',
]);

const CAPTURE_ELIGIBLE_ORIGIN_PROPS = new Set<string>(['session.origin', 'session.undoOrigin']);

const CAPTURE_ELIGIBLE_ORIGIN_HEADS = new Set<string>(['undoOrigin']);

const CAPTURE_EXEMPT_SURFACES = new Map<string, string>([
  [
    'writeDocumentInSession',
    'The ACP (Agent Client Protocol) file-write path on ThreadManager, constructed ' +
      'without a capture seam. ACP is not wired into the M0 cloud bundle, ' +
      'so threading capture into it is a separate effort.',
  ],
]);

const CAPTURE_WINDOW_BRACKETED_SURFACES = new Map<string, string>([
  [
    'applyPublication',
    'The staged-publication call-site test checks the SQLite replay window for the resident.',
  ],
  [
    'applyAgentUndoInner',
    'The server-side undo write surface: its single transact runs under ' +
      'session.undoOrigin and must not nest inside a provider transact, so the undo ' +
      'handler brackets it in the provider undo-capture window (captureBrainUndo) ' +
      'rather than routing it through a sanctioned executor. Bracket enforced by the ' +
      'undo-entry-point bracket test.',
  ],
]);

const UNDO_ENTRY_POINT = 'applyAgentUndo';

const SANCTIONED_UNDO_DISPATCHERS = new Set<string>(['captureBrainUndo']);

const SANCTIONED_NON_PRIMITIVE_ORIGINS = new Set<string>([
  'OBSERVER_SYNC_ORIGIN',
  'EFFECT_CAPTURE_ORIGIN',
  // WARN: Staging-only source edits run on isolated clones; commitStagedWrites persists their deltas.
  'STAGED_SOURCE_ORIGIN',
  // WARN: Undo previews run on a throwaway copy of the document and are never persisted.
  'UNDO_PREVIEW_ORIGIN',
]);

const KNOWN_PAIRED_WRITE_ORIGINS = new Set<string>([
  'ROLLBACK_ORIGIN',
  'FILE_WATCHER_ORIGIN',
  'AGENT_WRITE_ORIGIN',
  'undoOrigin',
  'STAGED_DERIVE_ORIGIN',
  'COMMITTED_PUBLICATION_ORIGIN',
]);

const KNOWN_PAIRED_WRITE_ORIGIN_PROPS = new Set<string>(['session.origin', 'session.undoOrigin']);

interface TransactCall {
  readonly file: string;
  readonly line: number;
  readonly originExpr: string;
  readonly fnBody: Node | undefined;
  readonly enclosingFn: string | undefined;
  readonly enclosingSurface: string | undefined;
}

function enclosingCaptureSurface(node: Node): string | undefined {
  const fn = node.getFirstAncestorByKind(SyntaxKind.FunctionDeclaration);
  if (fn?.getName()) return fn.getName();
  return node.getFirstAncestorByKind(SyntaxKind.MethodDeclaration)?.getName();
}

const OK_ROOT = join(import.meta.dir, '..', '..', '..');
const SERVER_SRC_DIR = join(OK_ROOT, SERVER_SCAN_ROOT);

function loadServerSourceFiles(): ReadonlyArray<readonly [string, SourceFile]> {
  const project = new Project({
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: {
      noLib: true,
      allowJs: false,
    },
  });
  const out: Array<readonly [string, SourceFile]> = [];
  const glob = new Bun.Glob('**/*.ts');
  for (const rel of glob.scanSync({ cwd: SERVER_SRC_DIR, absolute: false, onlyFiles: true })) {
    if (isTestOnlySourceFile(rel) || rel.endsWith('.d.ts')) continue;
    const abs = join(SERVER_SRC_DIR, rel);
    const sf = project.addSourceFileAtPath(abs);
    out.push([abs, sf] as const);
  }
  return out;
}

function renderAccessChain(node: Node): string {
  if (node.isKind(SyntaxKind.Identifier)) return node.getText();
  if (node.isKind(SyntaxKind.PropertyAccessExpression)) {
    return `${renderAccessChain(node.getExpression())}.${node.getName()}`;
  }
  if (node.isKind(SyntaxKind.CallExpression)) {
    return renderAccessChain(node.getExpression());
  }
  return node.getText();
}

function isTransactPropertyAccess(node: Expression): boolean {
  return node.isKind(SyntaxKind.PropertyAccessExpression) && node.getName() === 'transact';
}

function findTransactCalls(file: string, sf: SourceFile): TransactCall[] {
  const calls: TransactCall[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (!isTransactPropertyAccess(call.getExpression())) continue;
    const args = call.getArguments();
    if (args.length < 2) continue;
    const fnArg = args[0];
    const originArg = args[1];
    const fnBody =
      fnArg &&
      (fnArg.isKind(SyntaxKind.ArrowFunction) || fnArg.isKind(SyntaxKind.FunctionExpression))
        ? fnArg.getBody()
        : undefined;
    calls.push({
      file,
      line: call.getStartLineNumber(),
      originExpr: originArg ? renderAccessChain(originArg) : '<missing>',
      fnBody,
      enclosingFn: call.getFirstAncestorByKind(SyntaxKind.FunctionDeclaration)?.getName(),
      enclosingSurface: enclosingCaptureSurface(call),
    });
  }
  return calls;
}

function forwardsCheckedMutation(call: TransactCall): boolean {
  if (call.enclosingFn === undefined || !SANCTIONED_TRANSACT_EXECUTORS.has(call.enclosingFn))
    return false;
  if (call.fnBody === undefined) return false;
  return (
    call.fnBody.isKind(SyntaxKind.CallExpression) &&
    call.fnBody.getExpression().getText() === 'mutate' &&
    call.fnBody.getArguments().length === 1 &&
    call.fnBody.getArguments()[0]?.getText() === 'session.dc.document'
  );
}

function executorMutationArgument(call: CallExpression, name: string): Node | undefined {
  return call.getArguments()[name === 'writeBrainContent' ? 4 : 3];
}

function bodyCallsSanctionedPrimitive(body: Node | undefined): {
  matched: boolean;
  matchedName: string | null;
} {
  if (body === undefined) return { matched: false, matchedName: null };
  let matched = false;
  let matchedName: string | null = null;
  body.forEachDescendant((node, traversal) => {
    if (matched) {
      traversal.stop();
      return;
    }
    if (!node.isKind(SyntaxKind.CallExpression)) return;
    const callExpr = node as CallExpression;
    const callee = callExpr.getExpression();
    const calleeName = callee.isKind(SyntaxKind.Identifier)
      ? callee.getText()
      : callee.isKind(SyntaxKind.PropertyAccessExpression)
        ? callee.getName()
        : null;
    if (calleeName === null) return;
    if (SANCTIONED_PRIMITIVES.has(calleeName) || TRANSITIVE_PRIMITIVE_CALLERS.has(calleeName)) {
      matched = true;
      matchedName = calleeName;
      traversal.stop();
    }
  });
  return { matched, matchedName };
}

type CaptureCoverageStatus = 'not-eligible' | 'routed' | 'bracketed' | 'exempt' | 'bypass';

function classifyCaptureCoverage(call: TransactCall): {
  status: CaptureCoverageStatus;
  surface: string | undefined;
} {
  const segs = call.originExpr.split('.');
  const head = segs[segs.length - 1] ?? call.originExpr;
  const trail = segs.length >= 2 ? `${segs[segs.length - 2]}.${head}` : head;
  const eligible =
    CAPTURE_ELIGIBLE_ORIGIN_PROPS.has(trail) || CAPTURE_ELIGIBLE_ORIGIN_HEADS.has(head);
  const surface = call.enclosingSurface;
  if (!eligible) return { status: 'not-eligible', surface };
  if (surface !== undefined && SANCTIONED_TRANSACT_EXECUTORS.has(surface))
    return { status: 'routed', surface };
  if (surface !== undefined && CAPTURE_WINDOW_BRACKETED_SURFACES.has(surface))
    return { status: 'bracketed', surface };
  if (surface !== undefined && CAPTURE_EXEMPT_SURFACES.has(surface))
    return { status: 'exempt', surface };
  return { status: 'bypass', surface };
}

function findUndoEntryCalls(sf: SourceFile): CallExpression[] {
  const out: CallExpression[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (callee.isKind(SyntaxKind.Identifier) && callee.getText() === UNDO_ENTRY_POINT) {
      out.push(call);
    }
  }
  return out;
}

function isUndoCallBracketed(call: CallExpression): boolean {
  for (const anc of call.getAncestors()) {
    if (!anc.isKind(SyntaxKind.ArrowFunction) && !anc.isKind(SyntaxKind.FunctionExpression))
      continue;
    const parent = anc.getParent();
    if (!parent?.isKind(SyntaxKind.CallExpression)) continue;
    const callee = parent.getExpression();
    const name = callee.isKind(SyntaxKind.Identifier)
      ? callee.getText()
      : callee.isKind(SyntaxKind.PropertyAccessExpression)
        ? callee.getName()
        : null;
    if (name === null || !SANCTIONED_UNDO_DISPATCHERS.has(name)) continue;
    if (parent.getArguments().some((arg) => arg === anc)) return true;
  }
  return false;
}

function stagedPublicationWindowFailures(source: SourceFile): string[] {
  const calls = source.getDescendantsOfKind(SyntaxKind.CallExpression);
  const factories = calls.filter(
    (call) => renderAccessChain(call.getExpression()) === 'write.stagedWritePublisher',
  );
  const listeners = calls.filter(
    (call) => renderAccessChain(call.getExpression()) === 'attachResidualListener',
  );
  const [factory] = factories;
  const [listener] = listeners;
  if (!factory || factories.length !== 1 || !listener || listeners.length !== 1)
    return ['Expected one SQLite staged publisher factory and one residual listener.'];

  const publisher = factory.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)?.getSymbol();
  const [resident] = factory.getArguments();
  const [options] = listener.getArguments();
  const captureWindow = options
    ?.asKind(SyntaxKind.ObjectLiteralExpression)
    ?.getProperty('captureWindows');
  const registry = Node.isShorthandPropertyAssignment(captureWindow)
    ? captureWindow.getValueSymbol()
    : undefined;
  const residentBinding = resident?.getSymbol();
  if (!publisher || !residentBinding || !registry)
    return ['Could not resolve the staged publisher, resident or residual capture window.'];

  const replays = calls.filter((call) => call.getExpression().getSymbol() === publisher);
  const fallback = source.getFunction('applyCommittedUpdate')?.getSymbol();
  const fallbackCalls =
    fallback === undefined
      ? []
      : calls.filter((call) => call.getExpression().getSymbol() === fallback);
  if (replays.length === 0 || fallbackCalls.length === 0)
    return ['Expected both paired and plain SQLite staged replay calls.'];

  return [...replays, ...fallbackCalls].flatMap((replay) => {
    const callback = replay.getFirstAncestor(Node.isFunctionLikeDeclaration);
    const bracket = callback?.getParentIfKind(SyntaxKind.CallExpression);
    const method = bracket?.getExpression();
    if (callback && bracket && Node.isPropertyAccessExpression(method)) {
      const [document, run] = bracket.getArguments();
      if (
        method.getName() === 'bracket' &&
        method.getExpression().getSymbol() === registry &&
        document?.getSymbol() === residentBinding &&
        (replay.getExpression().getSymbol() !== fallback ||
          replay.getArguments()[0]?.getSymbol() === residentBinding) &&
        run === callback &&
        callback.getDescendantsOfKind(SyntaxKind.AwaitExpression).length === 0
      )
        return [];
    }
    return [
      `${source.getFilePath()}:${replay.getStartLineNumber()} staged replay must run inside ` +
        'the residual capture window for its resident before the callback yields.',
    ];
  });
}

function directPublicationFailures(source: SourceFile): string[] {
  const imported = source
    .getImportDeclarations()
    .flatMap((declaration) =>
      declaration
        .getNamedImports()
        .filter((binding) => binding.getName() === 'applyCommittedPublication'),
    );
  const [binding] = imported;
  if (!binding || imported.length !== 1)
    return ['Expected one direct committed publication import.'];
  const target = (binding.getAliasNode() ?? binding.getNameNode()).getSymbol();
  if (!target) return ['Could not resolve the direct committed publication import.'];
  const calls = source
    .getDescendantsOfKind(SyntaxKind.CallExpression)
    .filter((call) => call.getExpression().getSymbol() === target);
  if (calls.length === 0) return ['No direct committed publication call was found.'];
  return calls
    .filter((call) => call.getArguments().length > 6)
    .map(
      (call) =>
        `${source.getFilePath()}:${call.getStartLineNumber()} direct committed publication cannot supply a writer.`,
    );
}

describe('paired-write enforcement', () => {
  let sources: ReadonlyArray<readonly [string, SourceFile]>;

  beforeAll(() => {
    sources = loadServerSourceFiles();
  }, 30_000);

  test.each([
    ['() => mutate(session.dc.document)', true],
    ['someFn', false],
    ['() => unsafeWrite(session.dc.document)', false],
    ['() => mutate(otherDocument)', false],
    ['() => { mutate(session.dc.document); unsafeWrite(); }', false],
  ])('checks the exact executor mutation forwarder %s', (mutate, admitted) => {
    const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
    const source = project.createSourceFile(
      'forwarder.ts',
      `function writeBrainContent() { session.dc.document.transact(${mutate}, session.origin); }`,
    );
    const calls = findTransactCalls('forwarder.ts', source);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error('The forwarder fixture must contain a transaction.');
    expect(forwardsCheckedMutation(call)).toBe(admitted);
  });

  test.each([
    ['writeBrainContent', 'persistence, session, name, attribution, mutate, authority'],
    ['application.writeContent', 'session, name, attribution, mutate, authority'],
  ])('checks the mutation slot before optional authorization on %s', (name, args) => {
    const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
    const source = project.createSourceFile('executor.ts', `${name}(${args});`);
    const call = source.getFirstDescendantByKindOrThrow(SyntaxKind.CallExpression);
    expect(executorMutationArgument(call, name)?.getText()).toBe('mutate');
  });

  test('every transact() call site has a recognized origin', () => {
    const failures: string[] = [];
    for (const [file, sf] of sources) {
      for (const call of findTransactCalls(file, sf)) {
        const segs = call.originExpr.split('.');
        const head = segs[segs.length - 1] ?? call.originExpr;
        const trail = segs.length >= 2 ? `${segs[segs.length - 2]}.${head}` : head;
        const recognized =
          KNOWN_PAIRED_WRITE_ORIGINS.has(head) ||
          SANCTIONED_NON_PRIMITIVE_ORIGINS.has(head) ||
          KNOWN_PAIRED_WRITE_ORIGIN_PROPS.has(trail);
        if (!recognized) {
          failures.push(
            `${relative(SERVER_SRC_DIR, file)}:${call.line} — unrecognized origin "${call.originExpr}". ` +
              `Add it to KNOWN_PAIRED_WRITE_ORIGINS, SANCTIONED_NON_PRIMITIVE_ORIGINS, or ` +
              `KNOWN_PAIRED_WRITE_ORIGIN_PROPS in paired-write-enforcement.test.ts ` +
              `with a comment justifying its category.`,
          );
        }
      }
    }
    expect(
      failures,
      `Found ${failures.length} unrecognized transact origin(s):\n  ${failures.join('\n  ')}`,
    ).toEqual([]);
  });

  test('paired-write origins route through a sanctioned primitive', () => {
    const failures: string[] = [];
    for (const [file, sf] of sources) {
      for (const call of findTransactCalls(file, sf)) {
        const head = call.originExpr.split('.').pop() ?? call.originExpr;
        const trail = (() => {
          const segs = call.originExpr.split('.');
          return segs.length >= 2 ? `${segs[segs.length - 2]}.${segs[segs.length - 1]}` : head;
        })();

        const isPaired =
          KNOWN_PAIRED_WRITE_ORIGINS.has(head) || KNOWN_PAIRED_WRITE_ORIGIN_PROPS.has(trail);
        if (!isPaired) continue;

        if (forwardsCheckedMutation(call)) continue;
        const { matched, matchedName } = bodyCallsSanctionedPrimitive(call.fnBody);
        if (!matched) {
          failures.push(
            `${relative(SERVER_SRC_DIR, file)}:${call.line} — paired-write origin "${call.originExpr}" ` +
              `does not route through any sanctioned primitive ` +
              `(${[...SANCTIONED_PRIMITIVES, ...TRANSITIVE_PRIMITIVE_CALLERS].join(', ')}). ` +
              `Refactor to call composeAndWriteRawBody / replaceRawBody / deriveFragmentFromYtext.`,
          );
        } else {
          const known =
            SANCTIONED_PRIMITIVES.has(matchedName ?? '') ||
            TRANSITIVE_PRIMITIVE_CALLERS.has(matchedName ?? '');
          if (!known) {
            failures.push(
              `${relative(SERVER_SRC_DIR, file)}:${call.line} — internal classifier bug: ` +
                `matched callee "${matchedName}" not in primitive set.`,
            );
          }
        }
      }
    }
    expect(
      failures,
      `Found ${failures.length} paired-write transact site(s) bypassing sanctioned primitives:\n  ` +
        failures.join('\n  '),
    ).toEqual([]);
  });

  test('sanctioned transact executors receive a sanctioned mutate closure', () => {
    const failures: string[] = [];
    const callCounts = new Map<string, number>();
    for (const executor of SANCTIONED_TRANSACT_EXECUTORS) callCounts.set(executor, 0);

    for (const [file, sf] of sources) {
      for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        const name = renderAccessChain(callee);
        if (!SANCTIONED_TRANSACT_EXECUTORS.has(name)) continue;
        callCounts.set(name, (callCounts.get(name) ?? 0) + 1);

        const mutateArg = executorMutationArgument(call, name);
        const mutateBody =
          mutateArg &&
          (mutateArg.isKind(SyntaxKind.ArrowFunction) ||
            mutateArg.isKind(SyntaxKind.FunctionExpression))
            ? mutateArg.getBody()
            : undefined;
        const { matched } = bodyCallsSanctionedPrimitive(mutateBody);
        const enclosing = call.getFirstAncestorByKind(SyntaxKind.FunctionDeclaration)?.getName();
        const forwardsCheckedClosure =
          (name === 'writeBrainContent' || name === 'application.writeContent') &&
          mutateArg?.isKind(SyntaxKind.Identifier) &&
          mutateArg.getText() === 'mutate' &&
          enclosing === 'createBrainApplication' &&
          call.getFirstAncestorByKind(SyntaxKind.PropertyAssignment)?.getName() === 'writeContent';
        if (!matched && !forwardsCheckedClosure) {
          failures.push(
            `${relative(SERVER_SRC_DIR, file)}:${call.getStartLineNumber()} — call to ` +
              `sanctioned executor "${name}" passes a mutate that does not route through a ` +
              `sanctioned primitive (${[...SANCTIONED_PRIMITIVES, ...TRANSITIVE_PRIMITIVE_CALLERS].join(', ')}).`,
          );
        }
      }
    }

    for (const [executor, count] of callCounts) {
      if (count === 0) {
        failures.push(
          `sanctioned executor "${executor}" is in SANCTIONED_TRANSACT_EXECUTORS but has no ` +
            `call sites — remove the stale allowlist entry.`,
        );
      }
    }

    expect(
      failures,
      `Found ${failures.length} executor issue(s):\n  ${failures.join('\n  ')}`,
    ).toEqual([]);
  });

  test('all three sanctioned primitives are exported from bridge-intake.ts', () => {
    const project = new Project({
      skipFileDependencyResolution: true,
      skipLoadingLibFiles: true,
      skipAddingFilesFromTsConfig: true,
      compilerOptions: {
        noLib: true,
        allowJs: false,
      },
    });
    const intakePath = join(SERVER_SRC_DIR, 'bridge-intake.ts');
    const sf = project.addSourceFileAtPath(intakePath);
    const exportedNames = new Set<string>();
    for (const fn of sf.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
      if (!fn.hasExportKeyword()) continue;
      const name = fn.getName();
      if (name) exportedNames.add(name);
    }
    for (const primitive of SANCTIONED_PRIMITIVES) {
      expect(exportedNames.has(primitive)).toBe(true);
    }
  });

  test('allowlists do not overlap (catches accidental double-classification)', () => {
    for (const name of KNOWN_PAIRED_WRITE_ORIGINS) {
      expect(SANCTIONED_NON_PRIMITIVE_ORIGINS.has(name)).toBe(false);
    }
    for (const prop of KNOWN_PAIRED_WRITE_ORIGIN_PROPS) {
      const trailingHead = prop.split('.').pop() ?? prop;
      expect(SANCTIONED_NON_PRIMITIVE_ORIGINS.has(trailingHead)).toBe(false);
    }
  });

  test('every capture-eligible content write routes through a sanctioned executor, is bracketed, or is capture-exempt', () => {
    const failures: string[] = [];
    const exemptSurfacesHit = new Set<string>();
    const bracketedSurfacesHit = new Set<string>();
    for (const [file, sf] of sources) {
      for (const call of findTransactCalls(file, sf)) {
        const { status, surface } = classifyCaptureCoverage(call);
        if (status === 'not-eligible' || status === 'routed') continue;
        if (status === 'bracketed') {
          if (surface) bracketedSurfacesHit.add(surface);
          continue;
        }
        if (status === 'exempt') {
          if (surface) exemptSurfacesHit.add(surface);
          continue;
        }
        failures.push(
          `${relative(SERVER_SRC_DIR, file)}:${call.line} — capture-eligible write in ` +
            `"${surface ?? '<unknown surface>'}" (origin "${call.originExpr}") neither routes ` +
            `through a sanctioned executor, is capture-window bracketed, nor is capture-exempt, so it ` +
            `is silently dropped under the cloud profile. Route it through a sanctioned executor, add ` +
            `"${surface}" to CAPTURE_WINDOW_BRACKETED_SURFACES (and bracket its call site), or add ` +
            `it to CAPTURE_EXEMPT_SURFACES in paired-write-enforcement.test.ts with a reason.`,
        );
      }
    }
    for (const surface of CAPTURE_EXEMPT_SURFACES.keys()) {
      if (!exemptSurfacesHit.has(surface)) {
        failures.push(
          `capture-exempt surface "${surface}" has no capture-eligible transact site — remove ` +
            `the stale CAPTURE_EXEMPT_SURFACES entry (its handler was routed or deleted).`,
        );
      }
    }
    for (const surface of CAPTURE_WINDOW_BRACKETED_SURFACES.keys()) {
      if (!bracketedSurfacesHit.has(surface)) {
        failures.push(
          `capture-window-bracketed surface "${surface}" has no capture-eligible transact site — ` +
            `remove the stale CAPTURE_WINDOW_BRACKETED_SURFACES entry (its surface was routed or deleted).`,
        );
      }
    }
    expect(
      failures,
      `Found ${failures.length} capture-coverage issue(s):\n  ${failures.join('\n  ')}`,
    ).toEqual([]);
  });

  test('capture-coverage scan flags a deliberately introduced bypass (planted positive)', () => {
    const project = new Project({
      skipFileDependencyResolution: true,
      skipLoadingLibFiles: true,
      skipAddingFilesFromTsConfig: true,
      compilerOptions: { noLib: true, allowJs: false },
    });

    const bypass = project.createSourceFile(
      'planted-bypass.ts',
      `async function handleBrandNewWrite(body) {
         const session = await getSession(body.documentPath);
         session.dc.document.transact(() => {
           applyAgentMarkdownWrite(session.dc.document, body.markdown, 'replace');
         }, session.origin);
       }`,
    );
    const bypassCalls = findTransactCalls('planted-bypass.ts', bypass);
    expect(bypassCalls).toHaveLength(1);
    const bypassResult = classifyCaptureCoverage(bypassCalls[0]);
    expect(bypassResult.status).toBe('bypass');
    expect(bypassResult.surface).toBe('handleBrandNewWrite');

    const routed = project.createSourceFile(
      'planted-routed.ts',
      `function writeBrainContent(persistence, session, name, attr, mutate) {
         session.dc.document.transact(mutate, session.origin);
       }`,
    );
    const routedCalls = findTransactCalls('planted-routed.ts', routed);
    expect(routedCalls).toHaveLength(1);
    expect(classifyCaptureCoverage(routedCalls[0]).status).toBe('routed');

    const exempt = project.createSourceFile(
      'planted-exempt.ts',
      `async function writeDocumentInSession(body) {
         const session = await getSession(body.documentPath);
         session.dc.document.transact(() => {
           composeAndWriteRawBody(session.dc.document, body.content, 'agent');
         }, session.origin);
       }`,
    );
    const exemptCalls = findTransactCalls('planted-exempt.ts', exempt);
    expect(exemptCalls).toHaveLength(1);
    expect(classifyCaptureCoverage(exemptCalls[0]).status).toBe('exempt');
  });

  test('the three capture-surface categories do not overlap', () => {
    for (const executor of SANCTIONED_TRANSACT_EXECUTORS) {
      expect(CAPTURE_WINDOW_BRACKETED_SURFACES.has(executor)).toBe(false);
      expect(CAPTURE_EXEMPT_SURFACES.has(executor)).toBe(false);
    }
    for (const surface of CAPTURE_WINDOW_BRACKETED_SURFACES.keys()) {
      expect(CAPTURE_EXEMPT_SURFACES.has(surface)).toBe(false);
    }
  });

  test('SQLite staged publication runs in the residual capture window for its resident', () => {
    const project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true });
    const source = project.createSourceFile(
      SQLITE_PERSISTENCE_SOURCE,
      readFileSync(join(OK_ROOT, 'packages/sqlite-storage/src/persistence/persistence.ts'), 'utf8'),
    );
    const failures = stagedPublicationWindowFailures(source);
    expect(failures, failures.join('\n')).toEqual([]);
  });

  test.each([
    [
      'same resident and registry',
      'return captureWindows.bracket(resident, async () => replay() ?? applyCommittedUpdate(resident));',
      0,
    ],
    [
      'bare call beside a bracketed call',
      'if (origin) return replay(); return captureWindows.bracket(resident, async () => replay() ?? applyCommittedUpdate(resident));',
      1,
    ],
    [
      'plain fallback outside the window',
      'return (await captureWindows.bracket(resident, async () => replay())) ?? applyCommittedUpdate(resident);',
      1,
    ],
    [
      'wrong resident',
      'return captureWindows.bracket(otherDoc, async () => replay() ?? applyCommittedUpdate(resident));',
      2,
    ],
    [
      'wrong registry',
      'return otherWindows.bracket(resident, async () => replay() ?? applyCommittedUpdate(resident));',
      2,
    ],
    [
      'plain fallback targets a different resident',
      'return captureWindows.bracket(resident, async () => replay() ?? applyCommittedUpdate(otherDoc));',
      1,
    ],
    [
      'callback yields before replay',
      'return captureWindows.bracket(resident, async () => { await ready; return replay() ?? applyCommittedUpdate(resident); });',
      2,
    ],
    ['no replay', 'return undefined;', 1],
  ])('counts staged publication violations for %s', (_case, body, violations) => {
    const project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true });
    const source = project.createSourceFile(
      'staged-publication.ts',
      `function applyCommittedUpdate(document) {}
      async function publish(write, resident, otherDoc, captureWindows, otherWindows, origin, ready) {
        attachResidualListener({ doc: resident, captureWindows });
        const replay = write.stagedWritePublisher?.(resident, 'notes', origin);
        ${body}
      }`,
    );
    expect(stagedPublicationWindowFailures(source)).toHaveLength(violations);
  });

  test('the folder runtime uses direct committed publication without a writer', () => {
    const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
    const source = project.createSourceFile(
      LOCAL_RUNTIME_SOURCE,
      readFileSync(join(OK_ROOT, 'packages/local-brain/src/runtime.ts'), 'utf8'),
    );
    const failures = directPublicationFailures(source);
    expect(failures, failures.join('\n')).toEqual([]);
  });

  test.each([
    ['resident, name, update, extensions, embeds, flash', 0],
    ['resident, name, update, extensions, embeds, flash, writer', 1],
  ])('counts direct committed publication violations for %s', (args, violations) => {
    const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
    const source = project.createSourceFile(
      'local-runtime.ts',
      `import { applyCommittedPublication as apply } from 'server';
      apply(${args});`,
    );
    expect(directPublicationFailures(source)).toHaveLength(violations);
  });

  test('every undo entry-point call is bracketed by a sanctioned capture-window dispatcher', () => {
    const failures: string[] = [];
    let undoCallCount = 0;
    for (const [file, sf] of sources) {
      for (const call of findUndoEntryCalls(sf)) {
        undoCallCount++;
        if (!isUndoCallBracketed(call)) {
          failures.push(
            `${relative(SERVER_SRC_DIR, file)}:${call.getStartLineNumber()} — call to ` +
              `${UNDO_ENTRY_POINT} is not lexically inside a sanctioned undo dispatcher ` +
              `(${[...SANCTIONED_UNDO_DISPATCHERS].join(', ')}) window argument, so its durable ` +
              `append is not awaited and an acknowledged undo can be silently lost on restart. ` +
              `Bracket the call via a sanctioned dispatcher, or add the dispatcher to ` +
              `SANCTIONED_UNDO_DISPATCHERS in paired-write-enforcement.test.ts.`,
          );
        }
      }
    }
    if (undoCallCount === 0) {
      failures.push(
        `no call to ${UNDO_ENTRY_POINT} found in server src — the undo-bracket contract is ` +
          `vacuously green. Update UNDO_ENTRY_POINT if the entry point was renamed.`,
      );
    }
    expect(
      failures,
      `Found ${failures.length} undo-bracket issue(s):\n  ${failures.join('\n  ')}`,
    ).toEqual([]);
  });

  test('undo-bracket check flags a bare or wrong-dispatcher undo call (planted positive)', () => {
    const project = new Project({
      skipFileDependencyResolution: true,
      skipLoadingLibFiles: true,
      skipAddingFilesFromTsConfig: true,
      compilerOptions: { noLib: true, allowJs: false },
    });

    const bracketed = project.createSourceFile(
      'planted-undo-bracketed.ts',
      `function h() {
         return captureBrainUndo(session, documentPath, attribution, () =>
           applyAgentUndo(session, scope, undefined, count),
         );
       }`,
    );
    const bracketedCalls = findUndoEntryCalls(bracketed);
    expect(bracketedCalls).toHaveLength(1);
    expect(isUndoCallBracketed(bracketedCalls[0])).toBe(true);

    const bare = project.createSourceFile(
      'planted-undo-bare.ts',
      `function h() {
         const undone = applyAgentUndo(session, scope, undefined, count);
         return undone;
       }`,
    );
    const bareCalls = findUndoEntryCalls(bare);
    expect(bareCalls).toHaveLength(1);
    expect(isUndoCallBracketed(bareCalls[0])).toBe(false);

    const wrongDispatcher = project.createSourceFile(
      'planted-undo-wrong-dispatcher.ts',
      `function h() {
         return someRenamedDispatcher(session, documentPath, attribution, () =>
           applyAgentUndo(session, scope, undefined, count),
         );
       }`,
    );
    const wrongCalls = findUndoEntryCalls(wrongDispatcher);
    expect(wrongCalls).toHaveLength(1);
    expect(isUndoCallBracketed(wrongCalls[0])).toBe(false);
  });
});
