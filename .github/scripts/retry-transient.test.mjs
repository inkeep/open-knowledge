import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Node, Project, SyntaxKind } from 'ts-morph';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createFuseFailure,
  FUSE_FAILURE_MARKER,
} from '../../packages/desktop/scripts/packaging-diagnostics.mjs';
import { installSignalBoundary } from '../../test-support/held-signal-boundary.test-helper.ts';
import {
  classifyEvidence,
  computeRetryDelayMs,
  createOwnedTreeController,
  DEFAULT_MAX_ATTEMPTS,
  FailureEvidence,
  parseArgs,
  processesInGroup,
  RETRY_ON_STOP_OUTCOMES,
  runWithRetry,
  STOP_OUTCOMES,
} from './retry-transient.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, '.github', 'scripts', 'retry-transient.mjs');
const afterPackSource = readFileSync(
  join(REPO_ROOT, 'packages', 'desktop', 'scripts', 'afterPack.mjs'),
  'utf8',
);
const afterSignSource = readFileSync(
  join(REPO_ROOT, 'packages', 'desktop', 'scripts', 'afterSign.mjs'),
  'utf8',
);
const desktopRelease = readFileSync(
  join(REPO_ROOT, '.github', 'workflows', 'desktop-release.yml'),
  'utf8',
);
const WORKFLOW_JOBS = [
  ['build-macos', '65', 'Build + sign + notarize DMG/ZIP'],
  ['build-windows', '35', 'Package NSIS installers (x64 + arm64, signed)'],
  ['build-linux', '35', 'Package $' + '{{ matrix.targets }}'],
];
const workflowJob = (name) => {
  const start = desktopRelease.indexOf(`\n  ${name}:`);
  if (start === -1) throw new Error(`missing job ${name}`);
  const rest = desktopRelease.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};
const workflowStep = (body, name) => {
  const start = body.indexOf(`- name: ${name}`);
  if (start === -1) throw new Error(`missing step ${name}`);
  const rest = body.slice(start);
  const ends = [rest.indexOf('\n      - name: ', 1), rest.indexOf('\n      - uses: ', 1)].filter(
    (index) => index !== -1,
  );
  return ends.length === 0 ? rest : rest.slice(0, Math.min(...ends));
};
const workflowTiming = ([jobName]) => {
  const body = workflowJob(jobName);
  const budget = /PACKAGING_BUDGET_MINUTES: "(\d+)"/.exec(
    workflowStep(body, 'Start packaging deadline'),
  )?.[1];
  if (!budget) throw new Error(`missing workflow timing for ${jobName}`);
  return { budgetMs: Number(budget) * 60_000 };
};
const wrapperInvocation = (packageStep) => {
  const line = packageStep.split('\n').find((candidate) => /^\s*node "\$WRAPPER" /.test(candidate));
  if (!line) throw new Error('packaging step has no wrapper invocation');
  return line.trim();
};
const expandInvocation = (invocation, env) => {
  const expanded = spawnSync(
    'bash',
    [
      '--noprofile',
      '--norc',
      '-c',
      `set -euo pipefail\nnode() { printf '%s\\0' "$@"; }\n${invocation}`,
    ],
    { encoding: 'utf8', env: { ...process.env, ...env } },
  );
  if (expanded.status !== 0)
    throw new Error(`bash could not expand ${invocation}: ${expanded.stderr}`);
  return expanded.stdout.split('\0').slice(0, -1);
};
const scratch = mkdtempSync(join(tmpdir(), 'retry-transient-'));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

const nodeCmd = (src) => [process.execPath, '-e', src];
const childSelfExitMs = 60_000;
const readinessTimeoutDefaultMs = 5_000;
function inspectFuseThrows(source, ownedFunctions, boundaryName) {
  const project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true });
  const file = project.createSourceFile('/fuses.ts', source);
  const imported = file
    .getImportDeclaration('./packaging-diagnostics.mjs')
    ?.getNamedImports()
    .find((specifier) => specifier.getName() === 'createFuseFailure');
  const factory = (imported?.getAliasNode() ?? imported?.getNameNode())?.getSymbol();
  const unwrap = (node) => {
    while (
      node &&
      (Node.isParenthesizedExpression(node) ||
        Node.isAsExpression(node) ||
        Node.isSatisfiesExpression(node) ||
        Node.isNonNullExpression(node) ||
        Node.isTypeAssertion(node) ||
        Node.isExpressionWithTypeArguments(node))
    )
      node = node.getExpression();
    return node;
  };
  const resolve = (input, seen = new Set()) => {
    const node = unwrap(input);
    if (!node || seen.has(node)) return undefined;
    const next = new Set(seen).add(node);
    if (Node.isIdentifier(node)) {
      const declaration = node.getSymbol()?.getDeclarations()[0];
      if (
        declaration &&
        Node.isVariableDeclaration(declaration) &&
        declaration.getVariableStatement()?.getDeclarationKind() === 'const'
      )
        return resolve(declaration.getInitializer(), next);
      if (declaration && Node.isBindingElement(declaration)) {
        const owner = declaration.getParent().getParent();
        const object = Node.isVariableDeclaration(owner)
          ? unwrap(owner.getInitializer())
          : undefined;
        const key =
          declaration.getPropertyNameNode()?.getSymbol()?.getName() ?? declaration.getName();
        const property =
          object && Node.isObjectLiteralExpression(object)
            ? object.getType().getProperty(key)?.getDeclarations()[0]
            : undefined;
        if (property && Node.isPropertyAssignment(property))
          return resolve(property.getInitializer(), next);
      }
    }
    return node;
  };
  const statements = file.getStatements();
  const roots = ownedFunctions.map((name) => file.getFunction(name));
  const start = statements.indexOf(roots[0]);
  const end = statements.indexOf(file.getFunction(boundaryName));
  const throws = statements
    .slice(start, end)
    .flatMap((statement) =>
      [statement, ...statement.getDescendantsOfKind(SyntaxKind.ThrowStatement)].filter(
        Node.isThrowStatement,
      ),
    );
  const census = Object.entries({
    createFuseFailure: !!factory,
    ...Object.fromEntries(
      ownedFunctions.map((name, index) => [
        name,
        !!roots[index]?.getBody() &&
          roots[index].getDescendantsOfKind(SyntaxKind.ThrowStatement).length > 0 &&
          (index > 0 || end < 0 || start < end),
      ]),
    ),
    [boundaryName]: end >= 0,
    forwarding: file
      .getExportDeclarations()
      .every((declaration) => !declaration.getModuleSpecifier()),
    syntax: project.getProgram().getSyntacticDiagnostics(file).length === 0,
  }).flatMap(([name, holds]) => (holds ? [] : [name]));
  const violations = throws
    .filter((statement) => {
      const value = resolve(statement.getExpression());
      return (
        !value ||
        !Node.isCallExpression(value) ||
        resolve(value.getExpression())?.getSymbol() !== factory
      );
    })
    .map((statement) => statement.getStartLineNumber());
  return { census, throws: throws.length, violations };
}

const run = (overrides = {}) => {
  const lines = [];
  const now = Date.now();
  return runWithRetry({
    command: nodeCmd('process.exit(0)'),
    deadlineEpochMs: now + 120_000,
    attemptTimeoutMs: 10_000,
    cleanupReserveMs: 100,
    cleanupGraceMs: 20,
    pollIntervalMs: 2,
    sleepFn: () => Promise.resolve(),
    randomFn: () => 0,
    log: (line) => lines.push(line),
    ...overrides,
  }).then((result) => ({ ...result, lines, log: lines.join('\n') }));
};

const inspect = (text, options) => {
  const evidence = new FailureEvidence(options);
  evidence.ingest(Buffer.from(text));
  evidence.finish();
  return { evidence, classification: classifyEvidence(evidence) };
};

describe('failure evidence classification', () => {
  test.each([408, 429, 500, 502, 503, 504, 521, 522, 524])(
    'classifies structured HTTP %s as transient',
    (status) => {
      expect(inspect(`HTTPError: Response code ${status} (service response)`).classification).toBe(
        'transient',
      );
    },
  );

  test.each(['502 Bad Gateway', '503 Service Unavailable', '504 Gateway Time-out'])(
    'keeps structured status-line coverage: %s',
    (text) => {
      expect(inspect(text).classification).toBe('transient');
    },
  );

  test.each([
    'getaddrinfo EAI_AGAIN github.com',
    'getaddrinfo ENOTFOUND github.com',
    'connect ECONNREFUSED 127.0.0.1:443',
    'connect ENETUNREACH 10.0.0.1:443',
    'connect EHOSTUNREACH 10.0.0.1:443',
    'read ECONNABORTED',
    'read ECONNRESET',
    'connect ETIMEDOUT',
    'write EPIPE',
    'cause: UND_ERR_CONNECT_TIMEOUT',
    'cause: UND_ERR_HEADERS_TIMEOUT',
    'cause: UND_ERR_BODY_TIMEOUT',
    'cause: UND_ERR_SOCKET',
    'curl: (28) Operation timed out',
    'curl: (56) Recv failure: Connection reset by peer',
  ])('classifies scoped network evidence as transient: %s', (text) => {
    expect(inspect(text).classification).toBe('transient');
  });

  test.each([-1001, -1003, -1004, -1005, -1006, -1008, -1009, -1011])(
    'classifies NSURLErrorDomain Code=%s as transient',
    (code) => {
      expect(inspect(`Error Domain=NSURLErrorDomain Code=${code}`).classification).toBe(
        'transient',
      );
    },
  );

  test.each([-1201, -1202, -1203, -1204, -1205, -1206])(
    'classifies bare NSURLErrorDomain TLS trust Code=%s as terminal',
    (code) => {
      expect(inspect(`Error Domain=NSURLErrorDomain Code=${code}`).classification).toBe('terminal');
    },
  );

  test('leaves generic NSURLErrorDomain secure-connection failure unknown', () => {
    expect(inspect('Error Domain=NSURLErrorDomain Code=-1200').classification).toBe('unknown');
  });

  test.each([
    'A timestamp was expected but was not found',
    'The timestamp service is not available',
    'HTTPError(statusCode: nil)',
    'The request timed out',
    'The network connection was lost',
    'Could not connect to the server',
    'socket hang up',
    'Client network socket disconnected before secure TLS connection was established',
    'unexpected EOF',
    'You have exceeded a secondary rate limit',
    'abuse detection mechanism',
    'was submitted too quickly',
  ])('keeps narrow transient phrase coverage: %s', (text) => {
    expect(inspect(text).classification).toBe('transient');
  });

  test.each([
    'HTTP 401 Unauthorized',
    'HTTP 400 Bad Request',
    'HTTPError: Response code 422 (Unprocessable Entity)',
    'response status: 404',
    'statusCode=413',
    'error TS2345: Argument of type string is not assignable',
    'electron-vite build failed',
    'Invalid configuration object',
    'configuration is invalid',
    '⨯ Invalid configuration object. electron-builder 26.0.1 has been initialized using a configuration object that does not match the API schema.',
    'Error: unknown option "--foo"',
    ' ERR_PNPM_OUTDATED_LOCKFILE Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date',
    'authentication failed for signing service',
    'invalid credentials supplied to Azure Trusted Signing',
    'The specified item could not be found in the keychain',
    'certificate has expired',
    'certificate not trusted',
    'notarization failed with status: Invalid',
    'notarytool submission completed\nstatus: Invalid',
    'notarytool submission completed\n{"status":"Invalid"}',
    'entitlement com.apple.security.foo is not permitted',
    'Electron fuse verification failed',
    '[afterSign] fuse verification failed (D17 paranoid check):\n  RunAsNode: expected ENABLE (target=true), got DISABLE [OK_PACKAGING_FUSE_FAILURE]',
    '[afterSign] fuse verification read failed on /tmp/OpenKnowledge: EACCES [OK_PACKAGING_FUSE_FAILURE]',
    '[afterPack] fuse flip failed on /tmp/OpenKnowledge: Could not find sentinel [OK_PACKAGING_FUSE_FAILURE]',
    'Electron fuse mismatch',
    'Electron fuse mismatches target',
    'Electron fuse mismatched target',
    'integrity check failed: checksum mismatch',
    'sha512 checksum mismatch, expected AAA, got BBB',
    'sha512 hash mismatch, expected AAA, got BBB',
    'Error: Cannot find module ./missing',
    'bash: pnpm: command not found',
    'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "electron-builder" not found',
    'spawn electron-builder ENOENT',
    'ENOSPC: no space left on device',
    '[desktop-builder] beta-mac.yml: The macOS update manifest is not a YAML mapping [OK_PACKAGING_UPDATE_MANIFEST_FAILURE]',
  ])('classifies explicit terminal evidence as terminal: %s', (text) => {
    expect(inspect(text).classification).toBe('terminal');
  });

  test('classifies errors from the owned fuse-failure factory', () => {
    const error = createFuseFailure('fuse detail changed');
    expect(error.message).toBe(`fuse detail changed [${FUSE_FAILURE_MARKER}]`);
    expect(inspect(error.message).classification).toBe('terminal');
  });

  test('routes every throw in the owned fuse functions through the shared factory', () => {
    for (const [source, owned, boundary, minimum] of [
      [afterPackSource, ['flipElectronFuses', 'assertAdHocSealCoversBundle'], 'afterPack', 3],
      [afterSignSource, ['verifyFuses'], 'afterSign', 2],
    ]) {
      const result = inspectFuseThrows(source, owned, boundary);
      expect(result, `${boundary}.mjs`).toMatchObject({ census: [], violations: [] });
      expect(result.throws, `${boundary}.mjs`).toBeGreaterThanOrEqual(minimum);
    }
  });

  test.each([
    '[afterSign] getCurrentFuseWire failed on /tmp/OpenKnowledge: EACCES',
    '[afterSign] Fuse verification failed (D17 paranoid check):\n  RunAsNode: expected ENABLE (target=true), got DISABLE',
    '[afterPack] fuse flip failed on /tmp/OpenKnowledge: Could not find sentinel',
  ])('classifies old-tag fuse failures without the owned marker: %s', (text) => {
    expect(inspect(text).classification).toBe('terminal');
  });

  test.each([
    'warning: optional tool: command not found\nsocket hang up',
    'download retry noted checksum mismatch\nECONNRESET',
    'warning: unknown option "--foo"\nsocket hang up',
  ])('does not let incidental terminal-like prose outrank network evidence: %s', (text) => {
    expect(inspect(text).classification).toBe('transient');
  });

  test.each([
    '[afterSign] fuse verification passed — all 6 fuses match targetFuses',
    '[afterSign] fuse verification done; no notarize step on platform "linux"',
    '[afterSign] signed + notarized + stapled + fuse-verified successfully',
    '[afterPack] skipping per-arch temp "/tmp/app-temp" — fuses flip on the merged universal app',
    '[afterPack] flipping fuses on /tmp/OpenKnowledge',
    '[afterPack] fuses flipped successfully; electron-builder will re-sign next',
    '[afterPack] fuses done; skipping darwin-only helper-bundle + node-pty steps on "linux"',
    'fuse: failed to exec fusermount: No such file or directory',
  ])('does not classify excluded fuse output as terminal: %s', (text) => {
    expect(inspect(`${text}\nHTTP 500`).classification).toBe('transient');
  });

  test.each(['unknown option "--foo"', 'bash: pnpm: command not found'])(
    'does not treat a chunk-carry boundary as a line boundary: %s',
    (phrase) => {
      const evidence = new FailureEvidence();
      evidence.ingest(
        Buffer.from(`${'x'.repeat(2048)}${phrase}${'y'.repeat(2048 - phrase.length)}`),
      );
      evidence.ingest(Buffer.from('\nsocket hang up'));
      evidence.finish();
      expect(classifyEvidence(evidence)).toBe('transient');
    },
  );

  test('does not treat a chunk-carry boundary as a module-error line start', () => {
    const phrase = 'Error: Cannot find module ./missing';
    const evidence = new FailureEvidence();
    evidence.ingest(Buffer.from(`${'x'.repeat(2048)}${phrase}${'y'.repeat(2048 - phrase.length)}`));
    evidence.ingest(Buffer.from('\nsocket hang up'));
    evidence.finish();
    expect(classifyEvidence(evidence)).toBe('transient');
  });

  test('does not treat a chunk-carry boundary as a decorated-status line start', () => {
    const phrase = '⨯ 502 Bad Gateway';
    const evidence = new FailureEvidence();
    evidence.ingest(Buffer.from(`${'x'.repeat(2048)}${phrase}${'y'.repeat(2048 - phrase.length)}`));
    evidence.finish();
    expect(classifyEvidence(evidence)).toBe('unknown');
  });

  test.each([
    ['Error: unknown option "--foo"', 'terminal'],
    ['Error: Cannot find module ./missing', 'terminal'],
    ['bash: pnpm: command not found', 'terminal'],
    ['⨯ 502 Bad Gateway', 'transient'],
  ])('retains a real line boundary across chunks: %s', (line, classification) => {
    const evidence = new FailureEvidence();
    evidence.ingest(Buffer.from('progress without a newline'));
    evidence.ingest(Buffer.from(`\n${line}`));
    evidence.finish();
    expect(classifyEvidence(evidence)).toBe(classification);
  });

  test('distinguishes permission-denied and rate-limited HTTP 403', () => {
    expect(inspect('HTTP 403 Forbidden').classification).toBe('terminal');
    expect(inspect('HTTP 403 Forbidden\nsecondary rate limit exceeded').classification).toBe(
      'transient',
    );
    expect(inspect('HTTP 403 Forbidden\nRetry-After: 45').classification).toBe('terminal');
    expect(inspect('HTTP 403 Forbidden\nX-RateLimit-Remaining: 0').classification).toBe(
      'transient',
    );
    expect(inspect('HTTP 403 Forbidden\nRetry-After: tomorrow').classification).toBe('terminal');
  });

  test.each(['⨯ 502 Bad Gateway', 'Error: 503 Service Unavailable'])(
    'accepts explicit decorated status lines: %s',
    (text) => expect(inspect(text).classification).toBe('transient'),
  );

  test('rejects arbitrary decorated status lines', () => {
    expect(inspect('download failed: 502 Bad Gateway').classification).toBe('unknown');
  });

  test('matched reasons follow classifier precedence for mixed evidence', async () => {
    const terminal = await run({
      command: nodeCmd('console.error("certificate has expired\\nHTTP 404");process.exit(1)'),
    });
    expect(terminal.log).toContain('reason=rule:certificate outcome=terminal');
    expect(terminal.log).not.toContain('reason=http:404');
    const downloadIntegrity = await run({
      command: nodeCmd(
        'console.error("sha512 checksum mismatch, expected AAA, got BBB");process.exit(1)',
      ),
    });
    expect(downloadIntegrity.log).toContain('reason=rule:download-integrity outcome=terminal');
    const maskedIntegrity = await run({
      command: nodeCmd(
        'console.error("sha512 checksum mismatch, expected AAA, got BBB\\nrejected entitlements for app");process.exit(1)',
      ),
    });
    expect(maskedIntegrity.log).toContain('reason=rule:entitlement outcome=terminal');
    const maskedTlsTrust = await run({
      command: nodeCmd(
        'console.error("sha512 checksum mismatch, expected AAA, got BBB\\nError Domain=NSURLErrorDomain Code=-1202");process.exit(1)',
      ),
    });
    expect(maskedTlsTrust.log).toContain('reason=rule:tls-trust outcome=terminal');
    expect(maskedTlsTrust.log).not.toContain('rule:download-integrity');
    const maskedUpdateManifest = await run({
      command: nodeCmd(
        'console.error("sha512 checksum mismatch, expected AAA, got BBB\\n[desktop-builder] beta-mac.yml: not a YAML mapping [OK_PACKAGING_UPDATE_MANIFEST_FAILURE]");process.exit(1)',
      ),
    });
    expect(maskedUpdateManifest.log).toContain('reason=rule:update-manifest outcome=terminal');
    expect(maskedUpdateManifest.log).not.toContain('rule:download-integrity');
    const tlsTrustWithSymptom = await run({
      command: nodeCmd(
        'console.error("Error Domain=NSURLErrorDomain Code=-1202\\nError: Exit code: ENOENT. spawn /Users/runner/Library/Caches/electron-builder/app-builder/app-builder ENOENT");process.exit(1)',
      ),
    });
    expect(tlsTrustWithSymptom.log).toContain('reason=rule:tls-trust outcome=terminal');
    const tlsTrustWithIntegrity = await run({
      command: nodeCmd(
        'console.error("Error Domain=NSURLErrorDomain Code=-1202\\nintegrity check failed");process.exit(1)',
      ),
    });
    expect(tlsTrustWithIntegrity.log).toContain('reason=rule:tls-trust outcome=terminal');
    const notarizationInvalidWithTlsNoise = await run({
      command: nodeCmd(
        'console.error("Error Domain=NSURLErrorDomain Code=-1202");console.error(`Failed to notarize via notarytool\\n{"id":"abc","status":"Invalid","message":"Processing complete"}`);process.exit(1)',
      ),
    });
    expect(notarizationInvalidWithTlsNoise.log).toContain(
      'reason=rule:notarization-invalid outcome=terminal',
    );
    const fuseFailure = await run({
      command: nodeCmd(
        'console.error("[afterPack] fuse flip failed on /tmp/OpenKnowledge: Could not find sentinel [OK_PACKAGING_FUSE_FAILURE]");process.exit(1)',
      ),
    });
    expect(fuseFailure.log).toContain('reason=rule:fuse outcome=terminal');
    const d17FuseFailure = await run({
      command: nodeCmd(
        'console.error("[afterSign] fuse verification failed (D17 paranoid check):\\n  RunAsNode: expected ENABLE (target=true), got DISABLE [OK_PACKAGING_FUSE_FAILURE]");process.exit(1)',
      ),
    });
    expect(d17FuseFailure.log).toContain('reason=rule:fuse outcome=terminal');
    const diskFull = await run({
      command: nodeCmd(
        'console.error("ENOSPC: no space left on device\\nintegrity check failed");process.exit(1)',
      ),
    });
    expect(diskFull.log).toContain('reason=rule:disk-full outcome=terminal');
    const diskFullWithCertificate = await run({
      command: nodeCmd(
        'console.error("certificate has expired\\nENOSPC: no space left on device");process.exit(1)',
      ),
    });
    expect(diskFullWithCertificate.log).toContain('reason=rule:disk-full outcome=terminal');
    const signedIntegrity = await run({
      command: nodeCmd(
        'console.error("integrity check failed: code signature invalid");process.exit(1)',
      ),
    });
    expect(signedIntegrity.log).toContain('reason=rule:integrity outcome=terminal');
    expect(signedIntegrity.log).not.toContain('download-integrity');
    const transient = await run({
      command: nodeCmd('console.error("ECONNRESET\\nHTTP 503");process.exit(1)'),
      maxAttempts: 1,
    });
    expect(transient.log).toContain('reason=code:ECONNRESET');
    expect(transient.log).not.toContain('reason=http:503');
  });

  test.each([
    'earlier warning: ECONNRESET\nnotarization failed with status: Invalid',
    'certificate has expired\nlater warning: socket hang up',
  ])('terminal evidence dominates transient evidence in either order', (text) => {
    expect(inspect(text).classification).toBe('terminal');
  });

  test('deletes broad CFNetwork matching and retains byte-capped early evidence', () => {
    expect(
      inspect('Error Domain=kCFErrorDomainCFNetwork Code=-1202 certificate not trusted')
        .classification,
    ).toBe('terminal');
    expect(inspect('Error Domain=NSURLErrorDomain Code=-1202').classification).toBe('terminal');
    const evidence = new FailureEvidence({ maxTailBytes: 19 });
    evidence.ingest(Buffer.from('certificate has expired\n'));
    evidence.ingest(Buffer.from('🙂'.repeat(100)));
    evidence.finish();
    expect(classifyEvidence(evidence)).toBe('terminal');
    expect(Buffer.byteLength(evidence.tail, 'utf8')).toBeLessThanOrEqual(19);
    expect(evidence.tail).not.toContain('certificate');
  });

  test('does not consume the first-line anchor on an empty chunk', () => {
    const evidence = new FailureEvidence();
    evidence.ingest(Buffer.alloc(0));
    evidence.ingest(Buffer.from('Error: unknown option "--publish"'));
    evidence.finish();
    expect(classifyEvidence(evidence)).toBe('terminal');
  });

  test('leaves unrelated failures unknown', () => {
    expect(inspect('packager exited without a diagnostic').classification).toBe('unknown');
  });
});

describe('retry state machine', () => {
  test('success runs once and terminal evidence never retries', async () => {
    expect(await run({ command: nodeCmd('console.log("built")') })).toMatchObject({
      ok: true,
      attempts: 1,
    });
    const terminal = await run({
      command: nodeCmd(
        'console.error("socket hang up");console.error("notarization failed with status: Invalid");process.exit(1)',
      ),
    });
    expect(terminal).toMatchObject({ ok: false, reason: 'terminal', attempts: 1 });
    expect(terminal.log).toContain(
      'decision=stop reason=rule:notarization-invalid outcome=terminal attempt=1/3 code=1 signal=none',
    );
  });

  test('shell mode executes the workflow command with Bash', async () => {
    expect(await run({ command: ['true && printf composed'], shell: true })).toMatchObject({
      ok: true,
      attempts: 1,
    });
  });

  test('transient failures retry within three total attempts and can recover', async () => {
    const count = join(scratch, 'transient-recovery-count');
    writeFileSync(count, '0');
    const result = await run({
      command: nodeCmd(
        `const fs=require('fs');const p=${JSON.stringify(count)};const n=+fs.readFileSync(p,'utf8')+1;fs.writeFileSync(p,String(n));if(n<3){console.error('HTTPError: Response code 500 (Internal Server Error)');process.exit(1)}`,
      ),
    });
    expect(result).toMatchObject({ ok: true, attempts: 3 });
    expect(readFileSync(count, 'utf8')).toBe('3');
    expect(result.log).toContain(
      'decision=retry reason=http:500 classification=transient attempt=1/3 code=1 signal=none',
    );
  });

  test('persistent transient failure stops at the total-attempt bound', async () => {
    const result = await run({
      command: nodeCmd('console.error("socket hang up");process.exit(1)'),
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'transient-exhausted',
      attempts: DEFAULT_MAX_ATTEMPTS,
    });
    expect(result.log).toContain('outcome=transient-exhausted');
  });

  test('one unknown can recover but a second unknown stops', async () => {
    const count = join(scratch, 'unknown-recovery-count');
    writeFileSync(count, '0');
    const recovered = await run({
      command: nodeCmd(
        `const fs=require('fs');const p=${JSON.stringify(count)};const n=+fs.readFileSync(p,'utf8')+1;fs.writeFileSync(p,String(n));if(n===1){console.error('unrecognized packager failure');process.exit(1)}`,
      ),
    });
    expect(recovered).toMatchObject({ ok: true, attempts: 2, recoveredFrom: 'unknown' });
    expect(recovered.log).toContain(
      'decision=retry reason=diagnostic:unknown classification=unknown attempt=1/3 code=1 signal=none',
    );
    expect(recovered.log).toContain(
      'UNKNOWN_CLASSIFICATION_RETRY allowance=invocation-wide-single-use',
    );
    const exhausted = await run({
      command: nodeCmd('console.error("unrecognized packager failure");process.exit(1)'),
    });
    expect(exhausted).toMatchObject({ ok: false, reason: 'unknown-exhausted', attempts: 2 });
    expect(exhausted.log).toContain('outcome=unknown-exhausted');
    const bounded = await run({
      command: nodeCmd('console.error("unrecognized packager failure");process.exit(1)'),
      maxAttempts: 1,
    });
    expect(bounded).toMatchObject({ ok: false, reason: 'unknown-exhausted', attempts: 1 });
    expect(bounded.log).toContain('outcome=unknown-exhausted');
  });

  test('the unknown allowance is shared across a mixed sequence', async () => {
    const count = join(scratch, 'mixed-count');
    writeFileSync(count, '0');
    const result = await run({
      command: nodeCmd(
        `const fs=require('fs');const p=${JSON.stringify(count)};const n=+fs.readFileSync(p,'utf8')+1;fs.writeFileSync(p,String(n));console.error(n===2?'socket hang up':'unrecognized packager failure');process.exit(1)`,
      ),
    });
    expect(result).toMatchObject({ ok: false, reason: 'unknown-exhausted', attempts: 3 });
    expect(result.log).toContain('outcome=unknown-exhausted');
  });

  test('spawn failure and child signals are process-control stops', async () => {
    const spawnFailed = await run({ command: ['definitely-not-a-real-binary-xyz'] });
    expect(spawnFailed).toMatchObject({
      ok: false,
      reason: 'spawn-failure',
      attempts: 1,
    });
    expect(spawnFailed.log).toContain('outcome=spawn-failure');
    expect(spawnFailed.log).not.toContain('cleanup=');
    const signalled = await run({ command: nodeCmd('process.kill(process.pid, "SIGTERM")') });
    expect(signalled).toMatchObject({
      ok: false,
      reason: 'child-signal',
      attempts: 1,
      signal: 'SIGTERM',
    });
    expect(signalled.log).toContain(
      'decision=stop reason=control:child-signal outcome=child-signal attempt=1/3 code=none signal=SIGTERM',
    );
  });

  test('the re-emitted bounded tail is redacted and workflow-command safe', async () => {
    const secret = 'super-secret-output-value';
    const sensitive = [
      `CSC_KEY_PASSWORD=${secret}`,
      `Authorization: Bearer ${secret}`,
      `"api_key": "${secret}"`,
      '-----BEGIN PRIVATE KEY-----',
      'private-body',
      '-----END PRIVATE KEY-----',
      '::error::injected',
      '##[error]legacy-injected',
    ].join('\n');
    const result = await run({
      command: nodeCmd(`console.error(${JSON.stringify(sensitive)});process.exit(1)`),
      maxAttempts: 1,
    });
    expect(result.log).toContain(
      'reason=diagnostic:unknown outcome=unknown-exhausted attempt=1/1 code=1 signal=none',
    );
    expect(result.log).toContain('::group::command bounded failure diagnostic');
    expect(result.log).toContain('| CSC_KEY_PASSWORD=[REDACTED]');
    expect(result.log).toContain('| Authorization: [REDACTED]');
    expect(result.log).toContain('| "api_key": [REDACTED]');
    expect(result.log).toContain('| [REDACTED PEM]');
    expect(result.log).toContain('| ::error::injected');
    expect(result.log).not.toContain('\n::error::injected');
    expect(result.log).toContain('| # #[error]legacy-injected');
    expect(result.log).not.toContain('##[');
    expect(result.log).not.toContain(secret);
    expect(result.log).not.toContain('private-body');
    expect(result).not.toHaveProperty('diagnosticTail');
  });

  test('the live child stream remains verbatim before the bounded duplicate', async () => {
    const marker = 'PUBLIC_TRANSCRIPT_MARKER';
    const result = await run({
      command: nodeCmd(`console.error(${JSON.stringify(marker)});process.exit(1)`),
      maxAttempts: 1,
    });
    const liveStderr = process.stderr.write.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(liveStderr).toContain(marker);
    expect(result.log).toContain(`| ${marker}`);
  });

  test('production diagnostic output remains byte bounded', async () => {
    const result = await run({
      command: nodeCmd(
        `console.error(${JSON.stringify(`rolled-off-marker\n${'x'.repeat(40_000)}\nfinal-marker`)});process.exit(1)`,
      ),
      maxAttempts: 1,
    });
    expect(result.log).not.toContain('rolled-off-marker');
    expect(result.log).toContain('final-marker');
    expect(Buffer.byteLength(result.log, 'utf8')).toBeLessThan(18_000);
  });

  test('unproven cleanup stops before diagnostic classification', async () => {
    const result = await run({
      command: nodeCmd('console.error("socket hang up");process.exit(1)'),
      treeController: { cleanup: async () => ({ ok: false, reason: 'tree-survived-kill' }) },
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'cleanup-failure',
      cleanup: 'tree-survived-kill',
      attempts: 1,
    });
    expect(result.log).toContain('cleanup=tree-survived-kill');
  });

  test('exit zero with unproven cleanup fails closed', async () => {
    const result = await run({
      command: nodeCmd('process.exit(0)'),
      treeController: { cleanup: async () => ({ ok: false, reason: 'close-not-observed' }) },
    });
    expect(result).toMatchObject({ ok: false, reason: 'cleanup-failure', attempts: 1 });
    expect(result.log).toContain('reason=control:cleanup-failure outcome=cleanup-failure');
    expect(result.log).toContain('cleanup=close-not-observed');
  });

  test('retry warning emits only when a retry is actually scheduled', async () => {
    const warning = 'duplicate Apple notarization submission risk';
    const success = await run({ retryWarning: warning });
    expect(success.log).not.toContain(warning);
    expect(success.log).not.toContain('bounded failure diagnostic');
    const terminal = await run({
      command: nodeCmd('console.error("certificate has expired");process.exit(1)'),
      retryWarning: warning,
    });
    expect(terminal.log).not.toContain(warning);
    const transient = await run({
      command: nodeCmd('console.error("socket hang up");process.exit(1)'),
      retryWarning: warning,
    });
    expect(transient.log.match(new RegExp(warning, 'g'))).toHaveLength(2);
  });

  test('the state machine rejects an invalid attempt bound before installing handlers', async () => {
    const signals = new EventEmitter();
    await expect(run({ maxAttempts: 0, signalSource: signals })).rejects.toThrow(
      /maxAttempts must be an integer from 1 to 3/,
    );
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('opt-in fail-closed eligibility', () => {
  const undiciPausedParser = [
    'undici-paused-parser',
    /assert\(!this\.paused\)[\s\S]{0,512}?\bParser\.finish\b/,
  ];
  const pausedParserCrash = [
    '[prepare-platform-natives]   @napi-rs/keyring-win32-arm64-msvc@1.3.0 missing — fetching',
    'node:internal/assert/utils:77',
    '    throw err;',
    '    ^',
    '',
    'AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:',
    '',
    '  assert(!this.paused)',
    '',
    '    at Parser.finish (node:internal/deps/undici/undici:7380:9)',
    '    at TLSSocket.onHttpSocketEnd (node:internal/deps/undici/undici:7819:34)',
  ].join('\n');
  const failClosed = { retryOn: { http5xx: true, connection: true, rules: [] } };
  const withPausedParserRule = {
    retryOn: { http5xx: true, connection: true, rules: ['undici-paused-parser'] },
    transientRules: [undiciPausedParser],
  };
  const failOnceThen = (name, text) => {
    const count = join(scratch, name);
    writeFileSync(count, '0');
    return nodeCmd(
      `const fs=require('fs');const p=${JSON.stringify(count)};const n=+fs.readFileSync(p,'utf8')+1;fs.writeFileSync(p,String(n));if(n===1){console.error(${JSON.stringify(text)});process.exit(1)}`,
    );
  };
  const failAlways = (text, exitCode = 1) =>
    nodeCmd(`console.error(${JSON.stringify(text)});process.exit(${exitCode})`);

  test('the default policy is unchanged when no opt-in flag is given', async () => {
    const unknown = await run({
      command: failOnceThen('default-unknown', 'unrecognized packager failure'),
    });
    expect(unknown).toMatchObject({ ok: true, attempts: 2, recoveredFrom: 'unknown' });
    expect(unknown.log).toContain(
      'UNKNOWN_CLASSIFICATION_RETRY allowance=invocation-wide-single-use',
    );
    const rateLimited = await run({
      command: failOnceThen('default-429', 'HTTPError: Response code 429 (Too Many Requests)'),
    });
    expect(rateLimited).toMatchObject({ ok: true, attempts: 2, recoveredFrom: 'transient' });
    const crash = await run({ command: failOnceThen('default-crash', pausedParserCrash) });
    expect(crash).toMatchObject({ ok: true, attempts: 2, recoveredFrom: 'unknown' });
    expect(unknown.log).not.toContain('ineligible');
  });

  test('the ineligible outcome is registered apart from the default outcomes', () => {
    expect(RETRY_ON_STOP_OUTCOMES).toEqual(['ineligible']);
    expect(STOP_OUTCOMES).not.toContain('ineligible');
  });

  test.each([
    ['http-500', 'HTTPError: Response code 500 (Internal Server Error)', 'http:500'],
    ['http-501', 'fetch https://registry.example/x.tgz → HTTP 501 Not Implemented', 'http:501'],
    [
      'connection',
      'TypeError: fetch failed\nFETCH 1: connection to host errored - read ECONNRESET',
      'code:ECONNRESET',
    ],
    ['socket', 'Error: socket hang up', 'rule:socket-hangup'],
  ])('retries %s evidence and recovers', async (name, text, reason) => {
    const result = await run({ command: failOnceThen(`fail-closed-${name}`, text), ...failClosed });
    expect(result).toMatchObject({ ok: true, attempts: 2, recoveredFrom: 'transient' });
    expect(result.log).toContain(
      `decision=retry reason=${reason} classification=transient attempt=1/3`,
    );
  });

  test('a persistent eligible failure stops as transient-exhausted', async () => {
    const result = await run({
      command: failAlways('HTTPError: Response code 503 (Service Unavailable)'),
      ...failClosed,
    });
    expect(result).toMatchObject({ ok: false, reason: 'transient-exhausted', attempts: 3 });
  });

  test.each([
    [
      'an unknown failure',
      'unrecognized packager failure',
      'reason=diagnostic:unknown outcome=ineligible classification=unknown',
    ],
    [
      'a 429 outside the policy',
      'HTTPError: Response code 429 (Too Many Requests)',
      'reason=http:429 outcome=ineligible classification=transient',
    ],
    [
      'a checksum mismatch',
      'Error: Generated checksum for "electron-v43.4.0-win32-x64.zip" did not match expected checksum.',
      'reason=diagnostic:unknown outcome=ineligible classification=unknown',
    ],
    [
      'an unrelated crash',
      'Error: planted unrelated crash\n    at Object.<anonymous> ([eval]:1:7)',
      'reason=diagnostic:unknown outcome=ineligible classification=unknown',
    ],
    [
      'the libuv abort line alone',
      'Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\\win\\async.c, line 94',
      'reason=diagnostic:unknown outcome=ineligible classification=unknown',
    ],
  ])('stops %s at once, without a retry', async (_name, text, decision) => {
    const result = await run({ command: failAlways(text, 127), ...withPausedParserRule });
    expect(result).toMatchObject({ ok: false, reason: 'ineligible', attempts: 1 });
    expect(result.log).toContain(`decision=stop ${decision}`);
  });

  test.each([
    ['an HTTP 404', 'HTTPError: Response code 404 (Not Found)', 'reason=http:404'],
    [
      'an integrity mismatch',
      '[prepare-platform-natives]   @napi-rs/keyring-win32-arm64-msvc@1.3.0: sha512 hash mismatch, expected sha512-AAA, got sha512-BBB',
      'reason=rule:download-integrity',
    ],
  ])('keeps %s terminal', async (_name, text, decision) => {
    const result = await run({ command: failAlways(text), ...withPausedParserRule });
    expect(result).toMatchObject({ ok: false, reason: 'terminal', attempts: 1 });
    expect(result.log).toContain(`decision=stop ${decision} outcome=terminal`);
  });

  test('retries the paused-parser crash only through a listed caller rule', async () => {
    const listed = await run({
      command: failOnceThen('rule-listed', pausedParserCrash),
      ...withPausedParserRule,
    });
    expect(listed).toMatchObject({ ok: true, attempts: 2, recoveredFrom: 'transient' });
    expect(listed.log).toContain(
      'decision=retry reason=rule:undici-paused-parser classification=transient',
    );
    const defined = await run({
      command: failAlways(pausedParserCrash),
      retryOn: { http5xx: true, connection: true, rules: [] },
      transientRules: [undiciPausedParser],
    });
    expect(defined).toMatchObject({ ok: false, reason: 'ineligible', attempts: 1 });
    const undefinedRule = await run({ command: failAlways(pausedParserCrash), ...failClosed });
    expect(undefinedRule).toMatchObject({ ok: false, reason: 'ineligible', attempts: 1 });
  });

  test('a process abort without the diagnostic is never retried', async () => {
    const result = await run({ command: nodeCmd('process.abort()'), ...withPausedParserRule });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(1);
    expect(['child-signal', 'ineligible']).toContain(result.reason);
    expect(result.log).not.toContain('decision=retry');
  });
});

describe('the result file', () => {
  const cli = (resultFile, ...rest) =>
    spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--label',
        'result-file probe',
        '--deadline-epoch-ms',
        String(Date.now() + 60_000),
        '--attempt-timeout',
        '30s',
        '--retry-on',
        'http-5xx,connection',
        '--result-file',
        resultFile,
        '--',
        ...rest,
      ],
      { encoding: 'utf8' },
    );

  test('records a success and an ineligible stop for the caller', () => {
    const ok = join(scratch, 'result-ok.json');
    expect(cli(ok, process.execPath, '-e', 'process.exit(0)').status).toBe(0);
    expect(JSON.parse(readFileSync(ok, 'utf8'))).toEqual({ ok: true, attempts: 1 });
    const stopped = join(scratch, 'result-stopped.json');
    const failed = cli(
      stopped,
      process.execPath,
      '-e',
      'console.error("unrecognized failure");process.exit(2)',
    );
    expect(failed.status).toBe(1);
    expect(JSON.parse(readFileSync(stopped, 'utf8'))).toEqual({
      ok: false,
      reason: 'ineligible',
      attempts: 1,
      code: 2,
    });
    expect(failed.stdout).toContain(
      '::error::result-file probe decision=stop reason=diagnostic:unknown outcome=ineligible',
    );
  });

  test('runs a slow attempt that keeps advancing to completion when no attempt timeout is given', () => {
    const progress = join(scratch, 'advancing-child.js');
    writeFileSync(
      progress,
      "let n=0;const t=setInterval(()=>{n+=1;console.log('progress '+n);if(n===40){clearInterval(t);process.exit(0);}},100);",
    );
    const probe = (...bound) =>
      spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--label',
          'advancing probe',
          '--deadline-epoch-ms',
          String(Date.now() + 60_000),
          ...bound,
          '--',
          process.execPath,
          progress,
        ],
        { encoding: 'utf8' },
      );
    const unbounded = probe();
    expect(unbounded.status, unbounded.stderr).toBe(0);
    expect(unbounded.stdout).toContain('progress 40');
    expect(unbounded.stdout).toContain('advancing probe succeeded on attempt 1.');
    const control = probe('--attempt-timeout', '2000ms');
    expect(control.status).toBe(1);
    const stop = control.stdout.indexOf('decision=stop reason=control:attempt-timeout');
    expect(
      stop,
      'the control must show an elapsed attempt bound stopping this same child, or the run above proves nothing about running without one',
    ).toBeGreaterThan(-1);
    expect(
      control.stdout.slice(0, stop),
      'the child was still printing progress when the elapsed bound stopped it',
    ).toContain('progress 1\n');
    expect(control.stdout).not.toContain('progress 40');
  });

  test('writes nothing unless asked', () => {
    const empty = mkdtempSync(join(scratch, 'no-result-'));
    const result = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--deadline-epoch-ms',
        String(Date.now() + 60_000),
        '--attempt-timeout',
        '30s',
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      { encoding: 'utf8', cwd: empty },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('command succeeded on attempt 1.');
    expect(readdirSync(empty)).toEqual([]);
  });
});

describe('retry delay', () => {
  test('uses jittered 30s and 60s bases', () => {
    const evidence = inspect('socket hang up').evidence;
    expect(computeRetryDelayMs(1, evidence, { randomFn: () => 0, nowMs: 0 })).toBe(30_001);
    expect(computeRetryDelayMs(2, evidence, { randomFn: () => 0, nowMs: 0 })).toBe(60_001);
    expect(computeRetryDelayMs(2, evidence, { randomFn: () => 1, nowMs: 0 })).toBeLessThanOrEqual(
      65_000,
    );
  });

  test('honors both Retry-After forms as a minimum plus positive jitter', () => {
    const delta = inspect('HTTP 429\nRetry-After: 120', { nowFn: () => 0 }).evidence;
    expect(computeRetryDelayMs(1, delta, { randomFn: () => 0, nowMs: 0 })).toBe(120_001);
    const nowMs = Date.parse('2026-09-11T20:00:00Z');
    const retryAt = new Date(nowMs + 90_000).toUTCString();
    const date = inspect(`HTTP 429\nRetry-After: ${retryAt}`, { nowFn: () => nowMs }).evidence;
    expect(computeRetryDelayMs(1, date, { randomFn: () => 0, nowMs })).toBe(90_001);
  });

  test('does not reinterpret a carried delta Retry-After against a later clock', () => {
    let nowMs = 0;
    const evidence = new FailureEvidence({ nowFn: () => nowMs });
    evidence.ingest(Buffer.from('HTTP 429\nRetry-After: 120\n'));
    nowMs = 10_000;
    evidence.ingest(Buffer.from('download cleanup\n'));
    nowMs = 20_000;
    evidence.ingest(Buffer.from('another chunk\n'));
    evidence.finish();
    expect(evidence.retryAfterEpochMs).toBe(120_000);
    expect(computeRetryDelayMs(1, evidence, { randomFn: () => 0, nowMs })).toBe(100_001);
  });

  test('accepts only header-shaped lines and keeps the first valid Retry-After', () => {
    const evidence = new FailureEvidence({ nowFn: () => 0 });
    evidence.ingest(
      Buffer.from('noise Retry-After: 900\nError: Retry-After: 800\n* Retry-After: 700\n'),
    );
    evidence.ingest(Buffer.from('< Retry-After: 45\nRetry-After: 120\n'));
    evidence.finish();
    expect(evidence.retryAfterEpochMs).toBe(45_000);
  });
});

describe('deadlines and cancellation', () => {
  const completedAttempt = (text, code = 1, options) => ({
    code,
    closeSignal: null,
    cancellationSignal: null,
    cancelled: false,
    timedOut: false,
    deadlineExpired: false,
    spawnError: null,
    cleanup: { ok: true, reason: 'clean' },
    evidence: inspect(text, options).evidence,
  });
  const childDeathObservationMs = 2_000;

  test('a fixture child outlasts every poll window a death is observed in', () => {
    for (const [window, windowMs] of [
      ['the death polls that observe a child leave the process table', childDeathObservationMs],
      ['the readiness barrier', readinessTimeoutDefaultMs],
    ]) {
      expect(
        childSelfExitMs,
        `process.kill(pid, 0) throwing cannot tell a child production stopped from one that expired on its own, so every death assertion here is honest only while a fixture child outlasts the window it is observed in: childSelfExitMs ${childSelfExitMs} must exceed ${window} ${windowMs}`,
      ).toBeGreaterThan(windowMs);
    }
  });

  const assertChildRanThenDied = async (ctx, path) => {
    const testTimeoutMs = ctx.task.timeout;
    expect(
      testTimeoutMs,
      'the running tier resolved no timeout for this test, so the bound below is pinned against nothing',
    ).toBeGreaterThan(0);
    expect(
      childSelfExitMs,
      `process.kill(pid, 0) throwing cannot tell a child production stopped from one that expired on its own, so this death assertion is honest only while a fixture child outlasts the window it is observed in: childSelfExitMs ${childSelfExitMs} must exceed the ${testTimeoutMs} timeout this tier resolved for this test, which caps spawn-to-assertion elapsed outright`,
    ).toBeGreaterThan(testTimeoutMs);
    expect(
      existsSync(path),
      `no pid file at ${path}: the child was killed before it reached user code, so this run proved nothing about stopping a live child`,
    ).toBe(true);
    const pid = Number(readFileSync(path, 'utf8'));
    expect(pid, `pid file at ${path} holds no usable pid`).toBeGreaterThan(0);
    await vi.waitFor(
      () =>
        expect(
          () => process.kill(pid, 0),
          `child ${pid} from ${path} was still in the process table ${childDeathObservationMs}ms after the run returned: the run did not stop it`,
        ).toThrow(),
      { timeout: childDeathObservationMs, interval: 10 },
    );
  };
  const spawnLiveChild = async (
    pidFile,
    { readinessTimeoutMs = readinessTimeoutDefaultMs } = {},
  ) => {
    rmSync(pidFile, { force: true });
    const [executable, ...args] = nodeCmd(
      `const fs=require('fs');const pidFile=${JSON.stringify(pidFile)};fs.writeFileSync(pidFile+'.pending',String(process.pid));fs.renameSync(pidFile+'.pending',pidFile);setTimeout(() => {},${childSelfExitMs})`,
    );
    const spawnOptions = {
      stdio: ['inherit', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: process.platform === 'win32',
    };
    const child = spawn(executable, args, spawnOptions);
    const spawnFailed = new Promise((_resolve, reject) => {
      child.once('error', (error) =>
        reject(
          new Error(
            `child ${child.pid} failed to spawn and never wrote ${pidFile}: ${error.message}`,
          ),
        ),
      );
    });
    try {
      await Promise.race([
        spawnFailed,
        vi.waitFor(
          () =>
            expect(
              existsSync(pidFile),
              `child ${child.pid} never wrote ${pidFile}: it did not reach user code, so no run against it can prove anything about stopping a live child`,
            ).toBe(true),
          { timeout: readinessTimeoutMs, interval: 10 },
        ),
      ]);
    } catch (error) {
      child.kill('SIGKILL');
      throw error;
    }
    let requestedSpawnOptions;
    return {
      child,
      spawnFn: (_executable, _args, options) => {
        requestedSpawnOptions = options;
        return child;
      },
      assertSpawnedAsProductionAsked: () => {
        expect(
          requestedSpawnOptions,
          'the fixture child stands in for the one runAttempt would have spawned, so runAttempt must have asked spawnFn for the same options; detached is load-bearing because production addresses the tree by negative pid, which resolves only while the child leads its own group',
        ).toEqual(spawnOptions);
      },
    };
  };

  test('real macOS budget arithmetic admits a quick incident-style retry', async () => {
    const minute = 60_000;
    const timing = workflowTiming(WORKFLOW_JOBS[0]);
    let clock = 15 * minute;
    let attempt = 0;
    const result = await run({
      deadlineEpochMs: timing.budgetMs,
      attemptTimeoutMs: undefined,
      cleanupReserveMs: 15_000,
      nowFn: () => clock,
      sleepFn: async (ms) => {
        clock += ms;
      },
      attemptRunner: async () => {
        attempt += 1;
        clock += minute;
        return attempt === 1
          ? completedAttempt('HTTPError: Response code 500 (Internal Server Error)')
          : completedAttempt('', 0);
      },
    });
    expect(result).toMatchObject({ ok: true, attempts: 2 });
  });

  test('real Windows and Linux budget arithmetic rejects a doomed retry projection', async () => {
    const minute = 60_000;
    const windowsTiming = workflowTiming(WORKFLOW_JOBS[1]);
    const linuxTiming = workflowTiming(WORKFLOW_JOBS[2]);
    expect(linuxTiming).toEqual(windowsTiming);
    const execute = async (evidenceText) => {
      let clock = 19 * minute;
      return run({
        deadlineEpochMs: windowsTiming.budgetMs,
        attemptTimeoutMs: undefined,
        cleanupReserveMs: 15_000,
        nowFn: () => clock,
        attemptRunner: async () => {
          clock += 12 * minute;
          return completedAttempt(evidenceText, 1, { nowFn: () => clock });
        },
      });
    };
    const baseline = await execute('socket hang up');
    const withHeader = await execute('HTTP 429\nRetry-After: 31');
    for (const result of [baseline, withHeader]) {
      expect(result).toMatchObject({ ok: false, reason: 'deadline', attempts: 1 });
      expect(result.log).toContain('reason=control:deadline outcome=deadline');
      expect(result.log).toContain('phase=before-backoff');
      expect(result.log).toContain('projected-attempt-ms=900000');
    }
    expect(baseline.log).not.toContain('retry-after-ms=');
    expect(baseline.log).toContain('matched=rule:socket-hangup');
    expect(withHeader.log).toContain('retry-after-ms=31000');
    expect(withHeader.log).toContain('matched=http:429');
  });

  test('a genuine Retry-After beyond the wall-clock budget stops explicitly', async () => {
    const timing = workflowTiming(WORKFLOW_JOBS[1]);
    let clock = 0;
    const result = await run({
      deadlineEpochMs: timing.budgetMs,
      attemptTimeoutMs: undefined,
      nowFn: () => clock,
      attemptRunner: async () => {
        clock += 1_000;
        return completedAttempt('HTTP 429\nRetry-After: 3600', 1, { nowFn: () => clock });
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'deadline', attempts: 1 });
    expect(result.log).toContain('reason=control:deadline outcome=deadline');
    expect(result.log).toContain('retry-after-ms=3600000');
    expect(result.log).toContain('projected-attempt-ms=1250');
  });

  test('an attempt carries no bound of its own unless the caller sets one', async () => {
    const handed = [];
    for (const attemptTimeoutMs of [undefined, 5_000]) {
      await run({
        attemptTimeoutMs,
        attemptRunner: async (options) => {
          handed.push(options.attemptTimeoutMs);
          return completedAttempt('', 0);
        },
      });
    }
    expect(
      handed,
      'with no attempt timeout the deadline alone may stop an attempt; a default bound would end a slow attempt that is still advancing',
    ).toEqual([undefined, 5_000]);
  });

  test('without an attempt bound, retry admission projects from the last attempt alone', async () => {
    const minute = 60_000;
    const timing = workflowTiming(WORKFLOW_JOBS[1]);
    const execute = async (attemptMinutes) => {
      let clock = 4 * minute;
      let attempts = 0;
      const result = await run({
        deadlineEpochMs: timing.budgetMs,
        attemptTimeoutMs: undefined,
        cleanupReserveMs: 15_000,
        nowFn: () => clock,
        sleepFn: async (ms) => {
          clock += ms;
        },
        attemptRunner: async () => {
          attempts += 1;
          clock += attemptMinutes * minute;
          return attempts === 1
            ? completedAttempt('socket hang up', 1, { nowFn: () => clock })
            : completedAttempt('', 0);
        },
      });
      return { ...result, started: attempts };
    };
    expect(await execute(12)).toMatchObject({ ok: true, attempts: 2, started: 2 });
    const refused = await execute(14);
    expect(refused).toMatchObject({ ok: false, reason: 'deadline', attempts: 1, started: 1 });
    expect(refused.log).toContain('phase=before-backoff');
    expect(refused.log).toContain('projected-attempt-ms=1050000');
  });

  test('absolute deadline stops and cleans a live child', async (ctx) => {
    const pidFile = join(scratch, 'deadline-child-pid');
    const live = await spawnLiveChild(pidFile);
    const result = await run({
      spawnFn: live.spawnFn,
      attemptTimeoutMs: 10_000,
      cleanupReserveMs: 10,
      deadlineEpochMs: Date.now() + 1_100,
    });
    expect(result).toMatchObject({ ok: false, reason: 'deadline', attempts: 1 });
    expect(result.log).toContain('reason=control:deadline outcome=deadline');
    expect(result.log).toContain('phase=mid-attempt');
    if (process.platform !== 'win32') {
      expect(result.log).toContain('processes still running at deadline');
      expect(result.log).toContain(`pid=${readFileSync(pidFile, 'utf8')} elapsed=`);
    }
    live.assertSpawnedAsProductionAsked();
    await assertChildRanThenDied(ctx, pidFile);
  });

  test('a tree controller that cannot list processes leaves a line saying so', async (ctx) => {
    const pidFile = join(scratch, 'no-describe-child-pid');
    const live = await spawnLiveChild(pidFile);
    const owned = createOwnedTreeController();
    const result = await run({
      spawnFn: live.spawnFn,
      attemptTimeoutMs: 1,
      deadlineEpochMs: Date.now() + 5_000,
      treeController: { cleanup: (...args) => owned.cleanup(...args) },
    });
    expect(result).toMatchObject({ ok: false, reason: 'attempt-timeout', attempts: 1 });
    expect(result.log).toContain(
      `took no process snapshot at attempt-timeout: process listing is not supported on ${process.platform}`,
    );
    await assertChildRanThenDied(ctx, pidFile);
  });

  test.skipIf(process.platform === 'win32')(
    'an attempt timeout names the processes it found still running before stopping them',
    async (ctx) => {
      const pidFile = join(scratch, 'timeout-snapshot-child-pid');
      const live = await spawnLiveChild(pidFile);
      const result = await run({
        label: 'electron-builder (macOS)',
        spawnFn: live.spawnFn,
        attemptTimeoutMs: 1,
        deadlineEpochMs: Date.now() + 5_000,
      });
      expect(result).toMatchObject({ ok: false, reason: 'attempt-timeout', attempts: 1 });
      const pid = readFileSync(pidFile, 'utf8');
      const start = result.lines.indexOf(
        '::group::electron-builder (macOS) processes still running at attempt-timeout',
      );
      expect(
        start,
        'a hung attempt must say what was still running when it was stopped, so the release alert can tell a codesign hang from a notarization wait',
      ).toBeGreaterThan(
        result.lines.findIndex((line) => line.includes('reason=control:attempt-timeout')),
      );
      const snapshot = result.lines.slice(start, result.lines.indexOf('::endgroup::', start));
      expect(snapshot).toContainEqual(
        expect.stringMatching(new RegExp(`^\\| pid=${pid} elapsed=\\S+ \\S`)),
      );
      expect(
        result.log,
        'the snapshot reads only executable names, never argv, because notarytool carries Apple credentials on its command line',
      ).not.toContain('const fs=');
      await assertChildRanThenDied(ctx, pidFile);
    },
  );

  test('a one-millisecond attempt timeout still stops a child that reached user code', async (ctx) => {
    const pidFile = join(scratch, 'short-timeout-live-child-pid');
    const live = await spawnLiveChild(pidFile);
    const result = await run({
      spawnFn: live.spawnFn,
      attemptTimeoutMs: 1,
      deadlineEpochMs: Date.now() + 5_000,
    });
    expect(result).toMatchObject({ ok: false, reason: 'attempt-timeout', attempts: 1 });
    expect(
      result.log,
      'the attempt-timeout stop line must carry the decision facts and end at one terminal shape: signal=SIGTERM or signal=SIGKILL when a rung of the ladder landed and the close was observed, optionally carrying the registered cleanup reason its arm returned, or signal=none paired with that reason, and never a bare signal=none, which would leave the line saying nothing about how the child was stopped. Both branches close the cleanup vocabulary and the line ends at the shape, so an unregistered reason or anything trailing it fails here. What each cleanup reason means is pinned executably by the owned-tree cleanup describes; whether the child actually died is assertChildRanThenDied next.',
    ).toMatch(
      /decision=stop reason=control:attempt-timeout outcome=attempt-timeout attempt=1\/3 code=none (?:signal=SIG(?:TERM|KILL)(?: cleanup=(?:signal-send-failure|close-not-observed|tree-survived-kill|taskkill-failure))?|signal=none cleanup=(?:signal-send-failure|close-not-observed|tree-survived-kill|taskkill-failure))$/m,
    );
    expect(result.log).not.toContain('phase=');
    live.assertSpawnedAsProductionAsked();
    await assertChildRanThenDied(ctx, pidFile);
  });

  test('an already-expired absolute deadline still stops a child that reached user code', async (ctx) => {
    const pidFile = join(scratch, 'expired-deadline-live-child-pid');
    const live = await spawnLiveChild(pidFile);
    let reads = 0;
    const result = await run({
      spawnFn: live.spawnFn,
      nowFn: () => {
        reads += 1;
        return reads === 1 ? 0 : 1_401;
      },
      deadlineEpochMs: 1_500,
      attemptTimeoutMs: 1_000,
      cleanupReserveMs: 100,
    });
    expect(result).toMatchObject({ ok: false, reason: 'deadline', attempts: 1 });
    expect(result.log).toContain('reason=control:deadline outcome=deadline');
    expect(result.log).toContain('phase=mid-attempt');
    live.assertSpawnedAsProductionAsked();
    await assertChildRanThenDied(ctx, pidFile);
  });

  test('the readiness barrier rejects on its own timer and reaps the child when the pid file never appears', async () => {
    const pidFile = join(scratch, 'never-ready-child-pid');
    const settleBudgetMs = 1_000;
    let settleTimer;
    const settled = await Promise.race([
      spawnLiveChild(pidFile, { readinessTimeoutMs: 1 }).then(
        (live) => {
          live.child.kill('SIGKILL');
          return { outcome: 'ready' };
        },
        (error) => ({ outcome: 'rejected', message: error.message }),
      ),
      new Promise((resolve) => {
        settleTimer = setTimeout(() => resolve({ outcome: 'unsettled' }), settleBudgetMs);
      }),
    ]);
    clearTimeout(settleTimer);
    expect(
      settled.outcome,
      `the readiness barrier came back '${settled.outcome}' for a one-millisecond window; a pid file cannot arrive that fast, so 'ready' means the barrier ignored its own window and 'unsettled' means it polls unbounded and can only fail by hanging the runner`,
    ).toBe('rejected');
    const abandonedPid = Number(/child (\d+) never wrote/.exec(settled.message)?.[1]);
    expect(
      abandonedPid,
      `the readiness failure must name the child it abandoned so the orphan is findable, got: ${settled.message}`,
    ).toBeGreaterThan(0);
    await vi.waitFor(
      () =>
        expect(
          () => process.kill(abandonedPid, 0),
          `child ${abandonedPid} outlived the readiness barrier that abandoned it: a barrier that gives up must reap the child, not leave a detached orphan running`,
        ).toThrow(),
      { timeout: childDeathObservationMs, interval: 10 },
    );
  });

  test('does not start an attempt or backoff that cannot fit the deadline', async () => {
    const spawnFn = vi.fn();
    const nowMs = 10_000;
    const beforeAttempt = await run({
      spawnFn,
      nowFn: () => nowMs,
      deadlineEpochMs: nowMs + 1_099,
      attemptTimeoutMs: 1_000,
      cleanupReserveMs: 100,
    });
    expect(beforeAttempt).toMatchObject({ ok: false, reason: 'deadline', attempts: 0 });
    expect(beforeAttempt.log).toContain('reason=control:deadline outcome=deadline');
    expect(beforeAttempt.log).toContain('phase=before-attempt');
    expect(spawnFn).not.toHaveBeenCalled();
    expect(
      await run({
        command: nodeCmd('console.error("socket hang up");process.exit(1)'),
        nowFn: () => nowMs,
        deadlineEpochMs: nowMs + 31_000,
        attemptTimeoutMs: 1_000,
        cleanupReserveMs: 50,
      }),
    ).toMatchObject({ ok: false, reason: 'deadline', attempts: 1 });
  });

  test('global deadline exhaustion aborts an active attempt', async () => {
    let reads = 0;
    const result = await run({
      command: nodeCmd(`setTimeout(() => {}, ${childSelfExitMs})`),
      nowFn: () => {
        reads += 1;
        return reads === 1 ? 0 : 1_401;
      },
      deadlineEpochMs: 1_500,
      attemptTimeoutMs: 1_000,
      cleanupReserveMs: 100,
    });
    expect(result).toMatchObject({ ok: false, reason: 'deadline', attempts: 1 });
    expect(result.log).toContain('reason=control:deadline outcome=deadline');
  });

  test('parent cancellation during a child stops the tree and removes handlers', async (ctx) => {
    const signals = new EventEmitter();
    const pidFile = join(scratch, 'cancelled-child-pid');
    const promise = run({
      command: nodeCmd(
        `const fs=require('fs');const pidFile=${JSON.stringify(pidFile)};fs.writeFileSync(pidFile+'.pending',String(process.pid));fs.renameSync(pidFile+'.pending',pidFile);console.log('ready');setTimeout(() => {},${childSelfExitMs})`,
      ),
      signalSource: signals,
    });
    const readinessError = await vi
      .waitFor(
        () =>
          expect(
            existsSync(pidFile),
            `the cancelled child never wrote ${pidFile}: it did not reach user code, so cancelling it proves nothing about stopping a live child`,
          ).toBe(true),
        { timeout: readinessTimeoutDefaultMs, interval: 10 },
      )
      .then(
        () => undefined,
        (error) => error,
      );
    signals.emit('SIGINT');
    const result = await promise;
    if (readinessError) throw readinessError;
    expect(result).toMatchObject({ ok: false, reason: 'signal', signal: 'SIGINT', attempts: 1 });
    expect(result.log).toContain('reason=control:signal outcome=signal');
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    await assertChildRanThenDied(ctx, pidFile);
  });

  test('parent cancellation during backoff prevents another attempt', async () => {
    const signals = new EventEmitter();
    const count = join(scratch, 'backoff-cancel-count');
    const { promise: backoffStarted, resolve: enterBackoff } = Promise.withResolvers();
    writeFileSync(count, '0');
    const promise = run({
      command: nodeCmd(
        `const fs=require('fs');const p=${JSON.stringify(count)};fs.writeFileSync(p,String(+fs.readFileSync(p,'utf8')+1));console.error('socket hang up');process.exit(1)`,
      ),
      signalSource: signals,
      sleepFn: (_ms, signal) =>
        new Promise((resolve) => {
          enterBackoff();
          signal.addEventListener('abort', resolve, { once: true });
        }),
    });
    await backoffStarted;
    signals.emit('SIGTERM');
    const result = await promise;
    expect(result).toMatchObject({
      ok: false,
      reason: 'signal',
      signal: 'SIGTERM',
      attempts: 1,
    });
    expect(result.log).toContain('reason=control:signal outcome=signal');
    expect(readFileSync(count, 'utf8')).toBe('1');
  });

  test.runIf(process.platform !== 'win32')(
    "a real grandchild that outlives the exited leader of its attempt is reported as 'tree-outlived-leader', which stops the run before the next attempt starts, and no signal reaches the group of that reaped leader",
    async (ctx) => {
      const helper = join(scratch, 'tree-helper.mjs');
      const count = join(scratch, 'tree-count');
      const pidFile = join(scratch, 'grandchild-pid');
      const overlap = join(scratch, 'tree-overlap');
      const lifelinePath = join(scratch, 'lifeline.sock');
      writeFileSync(count, '0');
      const lifelines = [];
      const lifelineServer = createServer((socket) => lifelines.push(socket));
      let lifelineReleased = false;
      const releaseLifeline = () => {
        if (lifelineReleased) return;
        lifelineReleased = true;
        for (const socket of lifelines) socket.destroy();
        lifelineServer.close();
      };
      const grandchild = `process.on("SIGTERM",()=>{});const lifeline=require("net").connect(${JSON.stringify(lifelinePath)});lifeline.on("close",()=>process.exit(0));lifeline.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),${childSelfExitMs})`;
      writeFileSync(
        helper,
        `import { spawn } from 'node:child_process';import { readFileSync,writeFileSync } from 'node:fs';const [count,pidFile,overlap]=process.argv.slice(2);const n=+readFileSync(count,'utf8')+1;writeFileSync(count,String(n));if(n===1){const child=spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});writeFileSync(pidFile,String(child.pid));console.error('socket hang up');process.exit(1)}const pid=+readFileSync(pidFile,'utf8');try{process.kill(pid,0);writeFileSync(overlap,'alive');process.exit(1)}catch{process.exit(0)}`,
      );
      const boundary = installSignalBoundary({ deliverToHeldChildren: true });
      try {
        expect(process.kill).toBe(boundary.send);
        lifelineServer.listen(lifelinePath);
        await once(lifelineServer, 'listening');
        const result = await run({
          command: [process.execPath, helper, count, pidFile, overlap],
          cleanupGraceMs: 30,
          spawnFn: (...args) => boundary.hold(spawn(...args)),
        });
        const grandchildPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : NaN;
        const inProcessTable = (pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        const grandchildAliveWhenTheRunReturned =
          Number.isInteger(grandchildPid) && grandchildPid > 1 && inProcessTable(grandchildPid);

        expect({
          result: {
            ok: result.ok,
            reason: result.reason,
            cleanup: result.cleanup,
            attempts: result.attempts,
          },
          attemptsStarted: readFileSync(count, 'utf8'),
          overlapObserved: existsSync(overlap),
          refused: boundary.refused,
          grandchildAliveWhenTheRunReturned,
        }).toEqual({
          result: {
            ok: false,
            reason: 'cleanup-failure',
            cleanup: 'tree-outlived-leader',
            attempts: 1,
          },
          attemptsStarted: '1',
          overlapObserved: false,
          refused: [],
          grandchildAliveWhenTheRunReturned: true,
        });

        await vi.waitFor(
          () =>
            expect(
              lifelines.length,
              `grandchild ${grandchildPid} never connected to the lifeline at ${lifelinePath}, so closing that lifeline cannot be what ends it`,
            ).toBeGreaterThan(0),
          { timeout: readinessTimeoutDefaultMs, interval: 10 },
        );
        releaseLifeline();
        await assertChildRanThenDied(ctx, pidFile);
      } finally {
        boundary.restore();
        releaseLifeline();
      }
    },
  );

  test.runIf(process.platform !== 'win32')(
    'the CLI exits with the same parent signal after cleanup',
    async () => {
      const child = spawn(
        process.execPath,
        [
          SCRIPT,
          '--deadline-epoch-ms',
          String(Date.now() + 60_000),
          '--attempt-timeout',
          '30s',
          '--',
          process.execPath,
          '-e',
          `console.log("ready");setTimeout(()=>{},${childSelfExitMs})`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.stdout.once('data', resolve);
      });
      child.kill('SIGTERM');
      const closed = await new Promise((resolve) => {
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      expect(closed).toEqual({ code: null, signal: 'SIGTERM' });
    },
    5_000,
  );
});

const heldLeader = () => ({ pid: 4321, exitCode: null, signalCode: null });

describe('process-group snapshot', () => {
  const table = [
    '  700   700   30:01 /bin/bash',
    '  700   812   29:58 /Applications/Xcode.app/Contents/Developer/usr/bin/notarytool',
    '  700   813   29:58 /Volumes/Build Disk/bin/codesign',
    '  701   900    1:00 /usr/bin/unrelated',
    'garbage line',
    '',
  ].join('\n');

  test('keeps only the members of the requested process group, by program name', () => {
    expect(processesInGroup({ table }, 700)).toEqual({
      processes: [
        { pid: 700, elapsed: '30:01', program: 'bash' },
        { pid: 812, elapsed: '29:58', program: 'notarytool' },
        { pid: 813, elapsed: '29:58', program: 'codesign' },
      ],
    });
    expect(processesInGroup({ table }, 999)).toEqual({ processes: [] });
    expect(processesInGroup({ unavailable: 'ps exited 1' }, 700)).toEqual({
      unavailable: 'ps exited 1',
    });
  });

  test('a stop prints each process by program name', async () => {
    const result = await run({
      label: 'electron-builder (macOS)',
      attemptRunner: async () => ({
        code: null,
        closeSignal: 'SIGTERM',
        cancellationSignal: null,
        cancelled: false,
        timedOut: true,
        deadlineExpired: false,
        spawnError: null,
        cleanup: { ok: true, reason: 'clean' },
        evidence: new FailureEvidence(),
        liveProcesses: createOwnedTreeController({
          platform: 'darwin',
          listProcessesFn: () => ({ table }),
        }).describe({ pid: 700 }),
      }),
    });
    expect(result.log).toContain('| pid=812 elapsed=29:58 notarytool');
    expect(result.log).toContain('| pid=813 elapsed=29:58 codesign');
  });

  test('a stop whose process listing failed says why', async () => {
    const why = 'ps exited 1';
    const result = await run({
      attemptRunner: async () => ({
        code: null,
        closeSignal: 'SIGTERM',
        cancellationSignal: null,
        cancelled: false,
        timedOut: true,
        deadlineExpired: false,
        spawnError: null,
        cleanup: { ok: true, reason: 'clean' },
        evidence: new FailureEvidence(),
        liveProcesses: processesInGroup({ unavailable: why }, 700),
      }),
    });
    expect(result).toMatchObject({ ok: false, reason: 'attempt-timeout' });
    expect(result.log).toContain(`took no process snapshot at attempt-timeout: ${why}`);
  });
});

describe('POSIX owned-tree cleanup reasons', () => {
  const options = { graceMs: 1, cleanupReserveMs: 1, waitForClose: async () => false };

  test('escalates a group that outlives SIGTERM, sending SIGTERM to the group before SIGKILL', async () => {
    const sends = [];
    let groupAlive = true;
    const controller = createOwnedTreeController({
      platform: 'darwin',
      killFn: (target, signal) => {
        if (signal === 0) {
          if (!groupAlive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          return;
        }
        sends.push([target, signal]);
        if (signal === 'SIGKILL') groupAlive = false;
      },
      sleepFn: async () => {},
      pollIntervalMs: 1,
    });
    expect(
      await controller.cleanup(heldLeader(), { ...options, waitForClose: async () => true }),
    ).toEqual({
      ok: true,
      reason: 'clean',
    });
    expect(
      sends,
      'with a group that never leaves the table, the POSIX ladder sends SIGTERM before SIGKILL and addresses both to the process group by negative pid',
    ).toEqual([
      [-4321, 'SIGTERM'],
      [-4321, 'SIGKILL'],
    ]);
  });

  test('sends no SIGKILL when the group leaves the table inside the grace window', async () => {
    const sends = [];
    let groupAlive = true;
    const controller = createOwnedTreeController({
      platform: 'darwin',
      killFn: (target, signal) => {
        if (signal === 0) {
          if (!groupAlive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          return;
        }
        sends.push([target, signal]);
        if (signal === 'SIGTERM') groupAlive = false;
      },
      sleepFn: async () => {},
      pollIntervalMs: 1,
    });
    expect(
      await controller.cleanup(heldLeader(), { ...options, waitForClose: async () => true }),
    ).toEqual({
      ok: true,
      reason: 'clean',
    });
    expect(
      sends,
      'a group that is gone before the grace wait returns is already stopped, so the ladder owes it no SIGKILL: escalating anyway denies a real packaging child the window the graceful rung exists to give it',
    ).toEqual([[-4321, 'SIGTERM']]);
  });

  test('distinguishes signal-send failure', async () => {
    const controller = createOwnedTreeController({
      platform: 'darwin',
      killFn: (_pid, signal) => {
        if (signal !== 0) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      },
    });
    expect(await controller.cleanup(heldLeader(), options)).toEqual({
      ok: false,
      reason: 'signal-send-failure',
    });
  });

  test('distinguishes a tree surviving SIGKILL', async () => {
    const controller = createOwnedTreeController({
      platform: 'linux',
      killFn: () => {},
      sleepFn: async () => {},
      pollIntervalMs: 1,
    });
    expect(await controller.cleanup(heldLeader(), options)).toEqual({
      ok: false,
      reason: 'tree-survived-kill',
    });
  });

  test('distinguishes a missing close observation', async () => {
    const controller = createOwnedTreeController({
      platform: 'linux',
      killFn: () => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
    });
    expect(await controller.cleanup({ pid: 4321, exitCode: 0, signalCode: null }, options)).toEqual(
      {
        ok: false,
        reason: 'close-not-observed',
      },
    );
  });
});

describe('Windows owned-tree adapter', () => {
  test('shell mode uses Bash through the injected Windows spawn boundary', async () => {
    const calls = [];
    const spawnFn = (executable, args, options) => {
      calls.push({ executable, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      process.nextTick(() => child.emit('close', 0, null));
      return child;
    };
    const result = await run({
      command: ['printf windows-shell'],
      shell: true,
      platform: 'win32',
      spawnFn,
    });
    expect(result).toMatchObject({ ok: true, attempts: 1 });
    expect(calls).toEqual([
      {
        executable: 'bash',
        args: ['-c', 'printf windows-shell'],
        options: { stdio: ['inherit', 'pipe', 'pipe'], detached: false, windowsHide: true },
      },
    ]);
  });

  test('uses taskkill tree mode then forced tree mode after grace', async () => {
    const calls = [];
    const controller = createOwnedTreeController({
      platform: 'win32',
      taskkillFn: async (args) => {
        calls.push(args);
        return { ok: true };
      },
      sleepFn: () => Promise.resolve(),
    });
    const cleaned = await controller.cleanup(heldLeader(), {
      graceMs: 50,
      waitForClose: async () => calls.length > 1,
    });
    expect(cleaned).toEqual({ ok: true, reason: 'clean' });
    expect(calls).toEqual([
      ['/PID', '4321', '/T'],
      ['/PID', '4321', '/T', '/F'],
    ]);
  });

  test('fails closed when forced taskkill cannot prove cleanup', async () => {
    const controller = createOwnedTreeController({
      platform: 'win32',
      taskkillFn: async () => ({ ok: false }),
    });
    expect(
      await controller.cleanup(heldLeader(), {
        graceMs: 1,
        waitForClose: async () => false,
      }),
    ).toEqual({ ok: false, reason: 'taskkill-failure' });
  });

  test('distinguishes successful taskkill without a close observation', async () => {
    const controller = createOwnedTreeController({
      platform: 'win32',
      taskkillFn: async () => ({ ok: true }),
    });
    expect(
      await controller.cleanup(heldLeader(), {
        graceMs: 1,
        waitForClose: async () => false,
      }),
    ).toEqual({ ok: false, reason: 'close-not-observed' });
  });
});

describe('parseArgs', () => {
  const argv = (...rest) => ['node', 'x', ...rest];

  test('parses the bounded caller contract', () => {
    expect(
      parseArgs(
        argv(
          '--label',
          'pkg (linux)',
          '--max-attempts',
          '3',
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '15m',
          '--retry-warning',
          'retry side effect',
          '--shell',
          '--',
          'pnpm exec electron-builder',
        ),
      ),
    ).toEqual({
      label: 'pkg (linux)',
      maxAttempts: 3,
      deadlineEpochMs: 2_000_000_000_000,
      attemptTimeoutMs: 900_000,
      retryWarning: 'retry side effect',
      shell: true,
      command: ['pnpm exec electron-builder'],
    });
  });

  test('takes the attempt timeout as optional, so the deadline alone can bound an attempt', () => {
    const parsed = parseArgs(argv('--deadline-epoch-ms', '2000000000000', '--', 'true'));
    expect(parsed).toMatchObject({ deadlineEpochMs: 2_000_000_000_000, command: ['true'] });
    expect(parsed).not.toHaveProperty('attemptTimeoutMs');
    expect(() =>
      parseArgs(
        argv('--deadline-epoch-ms', '2000000000000', '--attempt-timeout', '0m', '--', 'true'),
      ),
    ).toThrow(/attempt-timeout must be a positive duration/);
  });

  test('rejects missing budgets, excess attempts, and malformed shell commands', () => {
    expect(() => parseArgs(argv('--', 'true'))).toThrow(/deadline/);
    expect(() =>
      parseArgs(
        argv(
          '--max-attempts',
          '4',
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '1m',
          '--',
          'true',
        ),
      ),
    ).toThrow(/max-attempts/);
    expect(() =>
      parseArgs(
        argv(
          '--shell',
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '1m',
          '--',
          'a',
          'b',
        ),
      ),
    ).toThrow(/exactly one/);
    expect(() =>
      parseArgs(
        argv(
          '--unknown',
          'value',
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '1m',
          '--',
          'true',
        ),
      ),
    ).toThrow(/unknown flag/);
    expect(() =>
      parseArgs(
        argv(
          '--label',
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '1m',
          '--',
          'true',
        ),
      ),
    ).toThrow(/--label requires a value/);
  });

  test('parses the opt-in policy flags only when given', () => {
    const parsed = parseArgs(
      argv(
        '--deadline-epoch-ms',
        '2000000000000',
        '--attempt-timeout',
        '1m',
        '--transient-rule',
        'undici-paused-parser=assert\\(!this\\.paused\\)',
        '--transient-rule',
        'undici-terminated=\\bTypeError: terminated\\b',
        '--retry-on',
        'http-5xx,connection,rule:undici-paused-parser',
        '--result-file',
        '/tmp/result.json',
        '--',
        'true',
      ),
    );
    expect(parsed.retryOn).toEqual({
      http5xx: true,
      connection: true,
      rules: ['undici-paused-parser'],
    });
    expect(parsed.transientRules.map(([id]) => id)).toEqual([
      'undici-paused-parser',
      'undici-terminated',
    ]);
    expect(parsed.transientRules[0][1].test('assert(!this.paused)')).toBe(true);
    expect(parsed.resultFile).toBe('/tmp/result.json');
    const plain = parseArgs(
      argv('--deadline-epoch-ms', '2000000000000', '--attempt-timeout', '1m', '--', 'true'),
    );
    expect(Object.keys(plain)).not.toEqual(expect.arrayContaining(['retryOn']));
    expect('transientRules' in plain || 'resultFile' in plain || 'retryOn' in plain).toBe(false);
  });

  test.each([
    [['--retry-on', 'http-5xx,retry-everything'], /unknown token: retry-everything/],
    [['--retry-on', 'rule:undici-paused-parser'], /names no --transient-rule/],
    [['--transient-rule', 'Bad_Id=x'], /lowercase id/],
    [['--transient-rule', 'no-pattern='], /empty pattern/],
    [['--transient-rule', 'bad-regex=('], /not a valid pattern/],
    [['--transient-rule', 'socket-hangup=x'], /shadows a built-in rule/],
    [['--transient-rule', 'twice=a', '--transient-rule', 'twice=b'], /must be unique/],
    [['--transient-rule', 'lonely=x'], /--transient-rule requires --retry-on/],
    [['--result-file'], /--result-file requires a value/],
  ])('rejects the malformed opt-in %j', (flags, message) => {
    expect(() =>
      parseArgs(
        argv(
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '1m',
          ...flags,
          '--',
          'true',
        ),
      ),
    ).toThrow(message);
  });

  test('accepts an explicit empty retry warning', () => {
    const parsed = parseArgs(
      argv(
        '--deadline-epoch-ms',
        '2000000000000',
        '--attempt-timeout',
        '1m',
        '--retry-warning',
        '',
        '--',
        'true',
      ),
    );
    expect(parsed.retryWarning).toBe('');
  });

  test('rejects an empty label while permitting only the optional warning to be empty', () => {
    expect(() =>
      parseArgs(
        argv(
          '--label',
          '',
          '--deadline-epoch-ms',
          '2000000000000',
          '--attempt-timeout',
          '1m',
          '--',
          'true',
        ),
      ),
    ).toThrow(/--label requires a value/);
  });
});

describe('workflow wiring', () => {
  const job = workflowJob;
  const step = workflowStep;
  const jobs = WORKFLOW_JOBS;

  test('download-integrity recovery depends on uncached packaging downloads', () => {
    expect(desktopRelease).not.toMatch(
      /ELECTRON_BUILDER_CACHE|ELECTRON_CACHE|electron_config_cache|electronDownload|[Cc]aches?[\\/]electron|electron(?:-builder)?[\\/][Cc]ache/,
    );
  });
  const materializationBlock = (packageStep) => {
    const start = packageStep.indexOf('WRAPPER="');
    const notice = packageStep.indexOf(
      'echo "::notice::Retry wrapper materialized from workflow SHA $' + '{GITHUB_WORKFLOW_SHA}."',
    );
    if (start === -1 || notice === -1) throw new Error('materialization block not found');
    const end = packageStep.indexOf('\n', notice);
    return packageStep.slice(start, end);
  };
  const packageSteps = () => jobs.map((row) => step(job(row[0]), row[2]));
  const runMaterialization = ({
    fetchFailures = 0,
    showFailure = false,
    emptyShow = false,
    mvFailure = false,
    mutate,
  } = {}) => {
    const dir = mkdtempSync(join(scratch, 'materialize-'));
    let block = materializationBlock(packageSteps()[0]);
    if (mutate) block = mutate(block);
    const script = join(dir, 'run.sh');
    writeFileSync(
      script,
      [
        'set -euo pipefail',
        'git() {',
        '  if [[ " $* " == *" fetch "* ]]; then',
        '    n=$(cat "$RUNNER_TEMP/fetch-count")',
        '    n=$((n + 1))',
        '    printf %s "$n" > "$RUNNER_TEMP/fetch-count"',
        '    [[ "$n" -gt "$FETCH_FAILURES" ]]',
        '    return',
        '  fi',
        '  if [[ "$SHOW_FAILURE" == true ]]; then printf partial; return 1; fi',
        '  if [[ "$EMPTY_SHOW" == true ]]; then return 0; fi',
        "  printf '%s\\n' '#!/usr/bin/env node'",
        '}',
        'sleep() { echo "SLEEP:$1"; }',
        ...(mvFailure ? ['mv() { return 1; }'] : []),
        block,
        'echo REACHED',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'fetch-count'), '0');
    const result = spawnSync('bash', ['--noprofile', '--norc', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: dir,
        GITHUB_WORKSPACE: dir,
        GITHUB_WORKFLOW_SHA: 'deadbeef',
        FETCH_FAILURES: String(fetchFailures),
        SHOW_FAILURE: String(showFailure),
        EMPTY_SHOW: String(emptyShow),
      },
    });
    return { ...result, dir, files: readdirSync(dir) };
  };

  test.each(jobs)('%s starts an absolute %sm clock before checkout', (name, budget) => {
    const body = job(name);
    expect(body.indexOf('- name: Start packaging deadline')).toBeLessThan(
      body.indexOf('- uses: actions/checkout'),
    );
    expect(step(body, 'Start packaging deadline')).toContain(
      `PACKAGING_BUDGET_MINUTES: "${budget}"`,
    );
  });

  test.each(jobs)(
    '%s always materializes workflow-SHA tooling into RUNNER_TEMP',
    (name, _budget, packageName) => {
      const packageStep = step(job(name), packageName);
      expect(packageStep).toContain('GITHUB_WORKFLOW_SHA: $' + '{{ github.workflow_sha }}');
      expect(packageStep).toContain('WRAPPER="$' + '{RUNNER_TEMP}/retry-transient.mjs"');
      expect(packageStep).toContain('fetch --no-tags --depth=1 origin "$GITHUB_WORKFLOW_SHA"');
      expect(packageStep).toContain(
        'show "$GITHUB_WORKFLOW_SHA:.github/scripts/retry-transient.mjs"',
      );
      expect(packageStep).not.toContain('GITHUB_WORKSPACE}/.github/scripts/retry-transient.mjs');
      expect(packageStep).not.toMatch(/if \[\[ ! -f "\$WRAPPER"/);
      expect(packageStep).not.toContain('packaging without transient retry');
    },
  );

  test('all three workflow-SHA materialization blocks are byte-equivalent', () => {
    const blocks = packageSteps().map(materializationBlock);
    expect(new Set(blocks).size).toBe(1);
    expect(blocks[0]).not.toMatch(/do\s+rm -f "\$WRAPPER_TMP"/);
    expect(blocks[0]).toMatch(
      /\[\[ -s "\$PACKAGER_TMP" \]\] &&\s+mv "\$PACKAGER_TMP" "\$DESKTOP_PACKAGER" &&\s+mv "\$WRAPPER_TMP" "\$WRAPPER"; then/,
    );
  });

  test('materialization retries transient fetch failure with bounded delays', () => {
    const result = runMaterialization({ fetchFailures: 1 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('SLEEP:5');
    expect(result.stdout).not.toContain('SLEEP:10');
    expect(readFileSync(join(result.dir, 'retry-transient.mjs'), 'utf8')).toContain(
      '#!/usr/bin/env node',
    );
  });

  test('materialization fails before mv and cleans temporary output', () => {
    const terminal = runMaterialization({ showFailure: true });
    expect(terminal.status).toBe(1);
    expect(terminal.stdout).toContain('SLEEP:5');
    expect(terminal.stdout).toContain('SLEEP:10');
    expect(terminal.stdout).toContain('::error::Failed to materialize retry wrapper');
    expect(terminal.stdout).not.toContain('REACHED');
    expect(terminal.files.some((file) => file.startsWith('retry-transient.mjs'))).toBe(false);

    const trapped = runMaterialization({ mvFailure: true });
    expect(trapped.status).toBe(1);
    expect(trapped.stdout).toContain('SLEEP:5');
    expect(trapped.stdout).toContain('SLEEP:10');
    expect(trapped.stdout).toContain('::error::Failed to materialize retry wrapper');
    expect(trapped.files.some((file) => file.includes('.tmp.'))).toBe(false);
  });

  test('zero-byte successful show reaches the bounded final error', () => {
    const result = runMaterialization({ emptyShow: true });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::Failed to materialize retry wrapper');
    expect(result.stdout).not.toContain('REACHED');
    expect(result.files.some((file) => file.startsWith('retry-transient.mjs'))).toBe(false);
  });

  test('the materialization harness discriminates a missing terminal exit', () => {
    const result = runMaterialization({
      fetchFailures: 99,
      mutate: (block) => block.replace('            exit 1', '            true'),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('REACHED');
  });

  test.each(jobs)(
    '%s compiles once outside retry and passes exact budgets',
    (name, _budget, packageName) => {
      const body = job(name);
      expect(body.indexOf('- name: Build desktop main/preload/renderer')).toBeLessThan(
        body.indexOf(`- name: ${packageName}`),
      );
      const packageStep = step(body, packageName);
      const compile = step(body, 'Build desktop main/preload/renderer');
      expect(compile).toContain('build:desktop:official');
      for (const input of ['OK_CLOUD_ORIGIN', 'BUILD_VERSION']) {
        expect(compile).toContain(input + ':');
        expect(packageStep).toContain(input + ':');
      }
      expect(packageStep).not.toContain('pnpm run build:desktop');
      expect(packageStep).not.toContain('--attempt-timeout');
      expect(packageStep).toContain('--deadline-epoch-ms "$PACKAGING_DEADLINE_EPOCH_MS"');
      const command = packageStep.split('\n').find((line) => /^\s*PKG_CMD:/.test(line));
      expect(command).toContain(
        'PKG_CMD: \'rm -rf dist-desktop && pnpm exec node "$DESKTOP_PACKAGER"',
      );
      expect(command).toContain('--publish never');
    },
  );

  test.each(jobs)(
    '%s packaging, as bash expands it and the wrapper parses it, stops an attempt only at the packaging deadline',
    (name, _budget, packageName) => {
      const deadline = String(Date.now() + 60_000);
      const argv = expandInvocation(wrapperInvocation(step(job(name), packageName)), {
        WRAPPER: SCRIPT,
        PACKAGING_DEADLINE_EPOCH_MS: deadline,
        PKG_CMD: 'package-command',
        LINUX_TARGETS: 'deb:x64 rpm:x64',
      });
      const options = parseArgs(['node', ...argv]);
      expect(options).toMatchObject({
        deadlineEpochMs: Number(deadline),
        shell: true,
        command: ['package-command'],
      });
      expect(
        options,
        'an attempt bound tighter than the packaging deadline can only stop a slow attempt that is still advancing, and a stopped attempt is never retried',
      ).not.toHaveProperty('attemptTimeoutMs');
    },
  );

  test('a macOS packaging attempt that stops advancing ends at the packaging deadline and names what was running', async () => {
    const dir = mkdtempSync(join(scratch, 'stalled-package-'));
    const pidFile = join(dir, 'pid');
    const fake = join(dir, 'stalled-package.js');
    writeFileSync(
      fake,
      `const fs=require('fs');fs.writeFileSync(${JSON.stringify(`${pidFile}.pending`)},String(process.pid));fs.renameSync(${JSON.stringify(`${pidFile}.pending`)},${JSON.stringify(pidFile)});console.log('  • signing         file=OpenKnowledge.app');setTimeout(()=>{},${childSelfExitMs});`,
    );
    const invocation = wrapperInvocation(
      step(job('build-macos'), 'Build + sign + notarize DMG/ZIP'),
    );
    const result = spawnSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-c',
        `set -euo pipefail\nnode() { "$NODE_BIN" "$@"; }\n${invocation}`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_BIN: process.execPath,
          WRAPPER: SCRIPT,
          PACKAGING_DEADLINE_EPOCH_MS: String(Date.now() + 19_000),
          PKG_CMD: `${JSON.stringify(process.execPath)} ${JSON.stringify(fake)}`,
        },
      },
    );
    expect(
      existsSync(pidFile),
      `the stand-in package command never started, so this run proved nothing about stopping one:\n${result.stdout}\n${result.stderr}`,
    ).toBe(true);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /electron-builder \(macOS\) decision=stop reason=control:deadline outcome=deadline attempt=1\/3 .*phase=mid-attempt/,
    );
    expect(result.stdout).not.toContain('attempt-timeout');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    if (process.platform !== 'win32') {
      const at = result.stdout.indexOf(
        '::group::electron-builder (macOS) processes still running at deadline',
      );
      expect(at, 'a stop at the deadline must say what was still running').toBeGreaterThan(-1);
      expect(result.stdout.slice(at, result.stdout.indexOf('::endgroup::', at))).toMatch(
        new RegExp(`^\\| pid=${pid} elapsed=\\S+ \\S`, 'm'),
      );
    }
    await vi.waitFor(
      () =>
        expect(
          () => process.kill(pid, 0),
          `the stand-in package command ${pid} outlived the deadline stop`,
        ).toThrow(),
      { timeout: 2_000, interval: 10 },
    );
  });

  test('logs duplicate Apple submissions and keeps strict downstream gates outside retry', () => {
    const macPackage = step(job('build-macos'), 'Build + sign + notarize DMG/ZIP');
    expect(macPackage).toContain('duplicate Apple notarization submission');
    expect(macPackage).toContain('at most 2');
    expect(macPackage).toContain('--retry-warning');
    expect(macPackage).not.toMatch(/echo .*duplicate Apple notarization submission/);
    for (const [body, packageName, downstream] of [
      [
        job('build-macos'),
        'Build + sign + notarize DMG/ZIP',
        [
          'Attest the signed macOS app',
          'Smoke the packaged DMG (FR5b)',
          'Upload macOS release assets for the fan-in publisher',
        ],
      ],
      [
        job('build-windows'),
        'Package NSIS installers (x64 + arm64, signed)',
        [
          'Attest signed Windows packages',
          'Assert the packaged asar carries its dependencies',
          'Upload Windows release assets for the fan-in publisher',
        ],
      ],
      [
        job('build-linux'),
        'Package $' + '{{ matrix.targets }}',
        [
          'Assert the packaged asar carries its dependencies',
          'Assert app-update.yml + package-type are present and channel-correct',
          'Upload Linux $' + '{{ matrix.arch }} release assets for the fan-in publisher',
        ],
      ],
    ]) {
      const packageAt = body.indexOf(`- name: ${packageName}`);
      const packageStep = step(body, packageName);
      for (const name of downstream) {
        expect(body.indexOf(`- name: ${name}`)).toBeGreaterThan(packageAt);
        expect(packageStep).not.toContain(name);
      }
    }
    for (const gate of [
      'Assert the complete cross-platform inventory',
      'Verify the Release carries the full inventory',
      'Promote draft release to published',
    ]) {
      expect(desktopRelease).toContain(`- name: ${gate}`);
    }
  });
});

describe('fuse throw rule self-test', () => {
  const source = (body) => `
    import { createFuseFailure as failure } from './packaging-diagnostics.mjs';
    async function verifyFuses() { ${body} }
    export default async function afterSign() {}
  `;
  const inspectThrows = (body) => inspectFuseThrows(source(body), ['verifyFuses'], 'afterSign');
  test('rejects the adjacent unmarked throw and resolves the imported factory', () => {
    expect(inspectThrows("throw new Error('detail');")).toMatchObject({ census: [], throws: 1 });
    expect(inspectThrows("throw new Error('detail');").violations).toHaveLength(1);
    expect(inspectThrows("throw wrapFailure('detail');").violations).toHaveLength(1);
    expect(
      inspectThrows(
        "const {error} = {error: (failure<string>)('detail')}; throw (error as Error)!;",
      ),
    ).toEqual({ census: [], throws: 1, violations: [] });
  });
  test('rejects a runtime await wrapper while accepting a direct factory call', () => {
    expect(inspectThrows("throw await failure('detail');").violations).toHaveLength(1);
    expect(inspectThrows("throw failure('detail');").violations).toEqual([]);
  });
  test('includes nested throws but ignores quoted throw text', () => {
    expect(
      inspectThrows("throw failure('detail'); function nested() { throw new Error('nested'); }")
        .violations,
    ).toHaveLength(1);
    expect(
      inspectThrows(
        "throw failure('detail'); /* throw new Error */ const prose = 'throw new Error';",
      ),
    ).toEqual({ census: [], throws: 1, violations: [] });
  });
  test('fails its census on removed throws, forwarding, or syntax errors', () => {
    expect(inspectThrows('').census).toEqual(['verifyFuses']);
    expect(
      inspectFuseThrows("export * from './moved.mjs';", ['verifyFuses'], 'afterSign').census,
    ).toEqual(['createFuseFailure', 'verifyFuses', 'afterSign', 'forwarding']);
    expect(inspectThrows("throw failure('detail'); const = ;").census).toEqual(['syntax']);
  });
  test.each([
    [
      'renamed',
      source("throw failure('detail');").replace('function verifyFuses', 'function renamedFuses'),
    ],
    [
      'declared after the boundary',
      `
      import { createFuseFailure as failure } from './packaging-diagnostics.mjs';
      export default async function afterSign() {}
      async function verifyFuses() { throw failure('detail'); }
    `,
    ],
  ])('names only the owned function when it is %s', (_label, input) => {
    expect(inspectFuseThrows(input, ['verifyFuses'], 'afterSign').census).toEqual(['verifyFuses']);
  });
  test('names only the boundary when it is renamed', () => {
    const renamed = source("throw failure('detail');").replace(
      'function afterSign',
      'function renamedSign',
    );
    expect(inspectFuseThrows(renamed, ['verifyFuses'], 'afterSign').census).toEqual(['afterSign']);
  });
  test('names only the first of two owned functions when it follows the boundary', () => {
    const reordered = `
      import { createFuseFailure as failure } from './packaging-diagnostics.mjs';
      async function assertAdHocSealCoversBundle() { throw failure('detail'); }
      export default async function afterPack() {}
      async function flipElectronFuses() { throw failure('detail'); }
    `;
    expect(
      inspectFuseThrows(
        reordered,
        ['flipElectronFuses', 'assertAdHocSealCoversBundle'],
        'afterPack',
      ).census,
    ).toEqual(['flipElectronFuses']);
  });
});
