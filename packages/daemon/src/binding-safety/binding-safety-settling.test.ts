import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { createDaemonLogger } from '../logger.ts';
import { BindingSafetyGate } from './binding-safety-gate.ts';
import type { SafetyEffectKind } from './safety-model.ts';

const silent = createDaemonLogger('binding-safety-settling-test', { level: 'silent' });
const identity = {
  serverUrl: 'https://cloud.test/projects/p1',
  workspaceId: 'p1',
  principalId: 'u1',
};

const OUTBOUND: readonly SafetyEffectKind[] = [
  'remote-document-send',
  'remote-document-create',
  'remote-document-delete',
  'remote-document-rename',
  'asset-upload-start',
  'asset-publication',
  'remote-asset-delete',
  'derived-write',
];

describe('BindingSafetyGate settling', () => {
  let base: string;
  let folder: string;
  let custody: CustodyStore;
  let gate: BindingSafetyGate;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-safety-settling-')));
    folder = join(base, 'folder');
    const stateDir = join(base, 'state');
    mkdirSync(folder);
    mkdirSync(stateDir);
    custody = CustodyStore.open(join(stateDir, 'custody.db'));
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    gate.finishChecking();
  });

  afterEach(() => {
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  test('a ready binding admits every outbound effect', () => {
    for (const effect of OUTBOUND) expect(gate.admit(effect).kind).toBe('permit');
  });

  test('settling refuses every outbound effect and an unproven landing, but admits a proven-clean landing and bookkeeping', () => {
    const generation = gate.generation;
    expect(gate.enterSettling()).toBe(true);
    expect(gate.phase).toBe('settling');
    expect(gate.generation).toBe(generation);
    for (const effect of OUTBOUND) {
      expect(gate.admit(effect)).toMatchObject({
        kind: 'refused',
        refusal: { reason: 'phase', phase: 'settling', holds: [] },
      });
    }
    expect(gate.admit('local-landing', { relPath: 'a.md' }).kind).toBe('refused');
    expect(gate.admit('local-landing', { relPath: 'a.md', cleanIncoming: true }).kind).toBe(
      'permit',
    );
    expect(gate.admit('baseline-advance').kind).toBe('permit');
    expect(gate.admit('staging-cleanup').kind).toBe('permit');
  });

  test('a safety hold blocks even a proven-clean landing while settling', () => {
    gate.enterSettling();
    gate.raise('branch-mismatch', { repository: '.' });
    expect(gate.admit('local-landing', { relPath: 'a.md', cleanIncoming: true })).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'held', holds: ['branch-mismatch'] },
    });
  });

  test('a clean-landing permit stops at its recheck once a hold appears', () => {
    gate.enterSettling();
    const permit = gate.require('local-landing', { relPath: 'a.md', cleanIncoming: true });
    expect(permit.recheck()).toBeNull();
    gate.raise('root-missing', { cause: 'test' });
    expect(permit.recheck()).toMatchObject({ reason: 'held' });
  });

  test('finishing settling returns to ready and admits outbound work again', () => {
    gate.enterSettling();
    expect(gate.admit('remote-document-send').kind).toBe('refused');
    expect(gate.finishSettling()).toBe(true);
    expect(gate.phase).toBe('ready');
    expect(gate.admit('remote-document-send').kind).toBe('permit');
    expect(gate.finishSettling()).toBe(false);
  });

  test('activity revokes an outbound permit issued before it, even once the binding is ready again', () => {
    const send = gate.require('remote-document-send', { relPath: 'a.md' });
    const landing = gate.require('local-landing', { relPath: 'b.md' });
    gate.enterSettling();
    gate.finishSettling();
    expect(gate.phase).toBe('ready');
    expect(send.recheck()).toMatchObject({ reason: 'revoked' });
    expect(landing.recheck()).toBeNull();
    const fresh = gate.require('remote-document-send', { relPath: 'a.md' });
    expect(fresh.recheck()).toBeNull();
  });

  test('a permit revoked only by local activity is readmitted once the binding settles at its generation', async () => {
    const publication = gate.require('asset-publication', { relPath: 'a.png' });
    const signal = new AbortController().signal;
    await expect(publication.readmit(signal)).resolves.toBe(false);

    gate.enterSettling();
    let readmitted = false;
    const readmission = publication.readmit(signal).then((renewed) => {
      readmitted = true;
      return renewed;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readmitted).toBe(false);
    expect(publication.recheck()).toMatchObject({ reason: 'phase', phase: 'settling' });

    gate.finishSettling();
    await expect(readmission).resolves.toBe(true);
    expect(publication.recheck()).toBeNull();
    expect(publication.cross(() => 'crossed')).toBe('crossed');
  });

  test('a hold raised while a permit waits out settling refuses its readmission', async () => {
    const publication = gate.require('asset-publication', { relPath: 'a.png' });
    gate.enterSettling();
    const readmission = publication.readmit(new AbortController().signal);
    gate.raise('branch-mismatch', { cause: 'test' });

    await expect(readmission).rejects.toMatchObject({
      refusal: { reason: 'held', holds: ['branch-mismatch'] },
    });
    gate.clear('branch-mismatch');
    gate.finishSettling();
    expect(publication.recheck()).toMatchObject({ reason: 'revoked' });
  });

  test('a revoked generation or a reviewed grant is never readmitted after activity', async () => {
    const signal = new AbortController().signal;
    const revoked = gate.require('asset-publication', { relPath: 'a.png' });
    gate.revoke('test');
    await expect(revoked.readmit(signal)).rejects.toMatchObject({
      refusal: { reason: 'revoked' },
    });

    gate.raise('bulk-review-required', { cause: 'test' });
    const issued = gate.issueGrant({
      bindingId: gate.bindingId ?? '',
      generation: gate.generation,
      batchKey: 'review-1',
      paths: ['b.png'],
    });
    if (issued.kind !== 'granted') throw new Error(`grant refused: ${issued.reason}`);
    const granted = gate.require(
      'asset-publication',
      { relPath: 'b.png' },
      { grant: issued.grant },
    );
    gate.enterSettling();
    await expect(granted.readmit(signal)).rejects.toMatchObject({
      refusal: { reason: 'revoked' },
    });
  });

  test('a readmission waiting out settling ends when its signal aborts', async () => {
    const publication = gate.require('asset-publication', { relPath: 'a.png' });
    gate.enterSettling();
    const stop = new AbortController();
    const readmission = publication.readmit(stop.signal);
    stop.abort(new Error('the lane stopped'));

    await expect(readmission).rejects.toThrow('the lane stopped');
  });

  test('later activity while already settling still revokes outbound permits but keeps one transition', () => {
    let changes = 0;
    gate.onChange(() => {
      changes += 1;
    });
    gate.enterSettling();
    const landing = gate.require('local-landing', { relPath: 'a.md', cleanIncoming: true });
    expect(gate.enterSettling()).toBe(false);
    expect(changes).toBe(1);
    expect(landing.recheck()).toBeNull();
  });

  test('a hold raised and cleared while settling leaves the binding settling, not ready', () => {
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    gate.enterSettling();
    gate.raise('bulk-review-required', { cause: 'test' });
    expect(gate.phase).toBe('paused');
    gate.clear('bulk-review-required');
    expect(released).toBe(1);
    expect(gate.phase).toBe('settling');
    expect(gate.isOpen()).toBe(false);
    gate.finishSettling();
    expect(gate.phase).toBe('ready');
  });

  test('settling finished under a hold resumes straight to ready when the hold clears', () => {
    gate.enterSettling();
    gate.raise('bulk-review-required', { cause: 'test' });
    expect(gate.finishSettling()).toBe(true);
    expect(gate.phase).toBe('paused');
    gate.clear('bulk-review-required');
    expect(gate.phase).toBe('ready');
  });

  test('a binding that started settling while checking leaves checking into settling', () => {
    gate.dispose();
    custody.close();
    custody = CustodyStore.open(join(base, 'state', 'custody.db'));
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    expect(gate.phase).toBe('checking');
    gate.enterSettling();
    expect(gate.phase).toBe('checking');
    gate.finishChecking();
    expect(gate.phase).toBe('settling');
  });

  test('the accepted root identity and coverage revision are readable for review snapshots', () => {
    expect(gate.acceptedRootIdentity).toMatch(/^\d+:\d+(:\d+)?(@\S+)?$/);
    expect(gate.coverageRevision()).toBe(0);
  });
});
