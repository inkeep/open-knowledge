import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { locateFolder, recordedRoot, sameOriginalFolder } from '../bindings/recorded-folder.ts';
import { CustodyStore } from '../custody-store.ts';
import { decodeFsIdentity, statKeepsBirthTimesNow } from '../fs-identity.ts';
import { createDaemonLogger } from '../logger.ts';
import { BindingSafetyGate } from './binding-safety-gate.ts';
import { persistBindingDisabled, persistBindingReenabled } from './retired-custody.ts';
import { ensureDirectoryInRoot } from './root-directory.ts';
import { isSafetyRefusal, type SafetyGrant } from './safety-model.ts';

const silent = createDaemonLogger('binding-safety-test', { level: 'silent' });
const identity = {
  serverUrl: 'https://cloud.test/projects/p1',
  workspaceId: 'p1',
  principalId: 'u1',
};

describe('BindingSafetyGate over real custody', () => {
  let base: string;
  let folder: string;
  let stateDir: string;
  const open: CustodyStore[] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-safety-gate-')));
    folder = join(base, 'folder');
    stateDir = join(base, 'state');
    mkdirSync(folder);
    mkdirSync(stateDir);
  });

  afterEach(() => {
    for (const custody of open.splice(0)) custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  function openCustody(): CustodyStore {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    open.push(custody);
    return custody;
  }

  function loadGate(custody: CustodyStore = openCustody(), now?: () => number): BindingSafetyGate {
    return BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
      ...(now === undefined ? {} : { now }),
    });
  }

  function restart(gate: BindingSafetyGate, custody: CustodyStore): BindingSafetyGate {
    gate.dispose();
    custody.close();
    open.splice(open.indexOf(custody), 1);
    return loadGate();
  }

  test('a fresh binding starts checking with effects disabled, then admits once checked', () => {
    const gate = loadGate();
    expect(gate.phase).toBe('checking');
    const refused = gate.admit('remote-document-send');
    expect(refused).toMatchObject({ kind: 'refused', refusal: { reason: 'checking' } });

    gate.finishChecking();
    expect(gate.phase).toBe('ready');
    const admitted = gate.admit('remote-document-send');
    expect(admitted.kind).toBe('permit');
    expect(gate.bindingId).toMatch(/^[0-9a-f-]{36}$/);
    expect(gate.rootPath).toBe(folder);
  });

  test.each([
    { write: 'writeGeneration', existing: false, cause: 'generation-not-persisted' },
    { write: 'writeGeneration', existing: true, cause: 'generation-not-persisted' },
    { write: 'writeIdentity', existing: true, cause: 'unwritable' },
    { write: 'writeRoot', existing: false, cause: 'unwritable' },
  ] as const)(
    'a failed $write during load stays paused across restart (existing=$existing)',
    ({ write, existing, cause }) => {
      const custody = openCustody();
      if (existing) loadGate(custody).dispose();
      const store = custody.safetyFor(identity.workspaceId);
      const failed = vi.spyOn(store, write).mockImplementation(() => {
        throw new Error('the safety write was refused');
      });
      const info = vi.spyOn(silent, 'info');
      onTestFinished(() => {
        failed.mockRestore();
        info.mockRestore();
      });
      const gate = BindingSafetyGate.load({ store, folder, identity, logger: silent });
      gate.finishChecking();
      expect(failed).toHaveBeenCalled();
      expect(gate.status).toMatchObject({
        phase: 'paused',
        holds: [{ kind: 'state-repair-needed', detail: { cause } }],
      });
      expect(gate.admit('remote-document-send').kind).toBe('refused');
      expect(gate.admit('local-landing').kind).toBe('refused');
      if (write === 'writeRoot')
        expect(
          info.mock.calls.some(([, message]) => message?.includes('recorded the identity')),
        ).toBe(false);
      failed.mockRestore();
      gate.dispose();
      const restored = loadGate(custody);
      restored.finishChecking();
      expect(restored.status).toMatchObject({
        phase: 'paused',
        holds: [{ kind: 'state-repair-needed', detail: { cause } }],
      });
      restored.dispose();
    },
  );

  test.each(['state-repair-needed', 'access-unavailable', 'protocol-upgrade-required'] as const)(
    'distinct %s causes survive restart and owner-specific clearing',
    (kind) => {
      const custody = openCustody();
      let gate = loadGate(custody);
      gate.finishChecking();
      const first = { source: 'git', cause: 'policy-unreadable' };
      const second = { source: 'session', cause: 'binding-revoked' };
      expect(gate.raise(kind, first)).toBe(true);
      expect(
        JSON.parse(custody.safetyFor(identity.workspaceId).holds()[0]?.detail ?? '{}'),
      ).toEqual(first);
      expect(gate.raise(kind, second)).toBe(true);
      expect(gate.status.holds).toHaveLength(1);
      expect(gate.status.holds[0]?.detail).toMatchObject(first);
      expect(gate.raise(kind, second)).toBe(false);
      expect(gate.clear(kind)).toBe(false);
      gate = restart(gate, custody);
      gate.finishChecking();
      expect(gate.causes(kind).map((hold) => hold.detail)).toEqual([first, second]);
      expect(gate.clearCause(kind, first)).toBe(true);
      expect(gate.isOpen()).toBe(false);
      expect(gate.status.holds).toMatchObject([{ kind, detail: second }]);
      expect(gate.clearCause(kind, second)).toBe(true);
      expect(gate.isOpen()).toBe(true);
    },
  );

  test('each cause keeps its own age when the earlier cause clears and custody restarts', () => {
    let now = 1000;
    const custody = openCustody();
    let gate = loadGate(custody, () => now);
    gate.finishChecking();
    const first = { cause: 'git-policy-unreadable', source: 'git' };
    const second = { cause: 'classification-failed', scan: 'folder-observation', error: 'EACCES' };
    gate.raise('state-repair-needed', first);
    now = 2000;
    gate.raise('state-repair-needed', second);
    expect(gate.status.holds[0]?.causes).toEqual([
      { since: 1000, detail: first },
      { since: 2000, detail: second },
    ]);
    expect(gate.status.holds[0]?.detail).not.toHaveProperty('holdCauses');
    expect(gate.clearCause('state-repair-needed', first)).toBe(true);
    gate = restart(gate, custody);
    gate.finishChecking();
    expect(gate.status.holds[0]).toMatchObject({
      since: 2000,
      detail: second,
      causes: [{ since: 2000, detail: second }],
    });
    expect(gate.admit('remote-document-send').kind).toBe('refused');
    expect(gate.admit('local-landing').kind).toBe('refused');
    expect(gate.clearCause('state-repair-needed', second)).toBe(true);
    expect(gate.isOpen()).toBe(true);
  });

  test('two holds survive a restart, and clearing one leaves the other held', () => {
    const custody = openCustody();
    let gate = loadGate(custody);
    gate.finishChecking();
    gate.raise('branch-mismatch', { repository: '.' });
    gate.raise('bulk-review-required', { operations: 12 });
    const before = gate.generation;
    const bindingId = gate.bindingId;

    gate = restart(gate, custody);
    expect(gate.bindingId).toBe(bindingId);
    expect(gate.holds().sort()).toEqual(['branch-mismatch', 'bulk-review-required']);
    expect(gate.status.holds.find((hold) => hold.kind === 'branch-mismatch')?.detail).toEqual({
      repository: '.',
    });
    expect(gate.generation).toBeGreaterThan(before);
    gate.finishChecking();
    expect(gate.phase).toBe('paused');

    expect(gate.clear('branch-mismatch')).toBe(true);
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(gate.admit('local-landing')).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'held', holds: ['bulk-review-required'] },
    });

    const reopened = restart(gate, open[0] ?? openCustody());
    expect(reopened.holds()).toEqual(['bulk-review-required']);
  });

  test('the generation after a restart exceeds every generation handed out before it', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    for (let i = 0; i < 5; i++) gate.revoke('test');
    const highest = gate.generation;
    const reopened = restart(gate, custody);
    expect(reopened.generation).toBeGreaterThan(highest);
  });

  test('a revocation after admission stops the effect at its final boundary', () => {
    const gate = loadGate();
    gate.finishChecking();
    let ran = 0;
    const control = gate.require('remote-document-delete', { relPath: 'a.md' });
    control.cross(() => {
      ran += 1;
    });
    expect(ran).toBe(1);

    const permit = gate.require('remote-document-delete', { relPath: 'a.md' });
    gate.revoke('raw-signal');
    expect(permit.recheck()).toMatchObject({ reason: 'revoked' });
    let thrown: unknown;
    try {
      permit.cross(() => {
        ran += 1;
      });
    } catch (error) {
      thrown = error;
    }
    expect(isSafetyRefusal(thrown)).toBe(true);
    expect(ran).toBe(1);
  });

  test('a permit notices the folder vanished at its recheck and persists the missing-root hold', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    const permit = gate.require('local-landing', { relPath: 'a.md' });
    renameSync(folder, `${folder}-away`);
    expect(permit.recheck()).toMatchObject({ reason: 'held', holds: ['root-missing'] });
    expect(gate.phase).toBe('paused');

    renameSync(`${folder}-away`, folder);
    const reopened = restart(gate, custody);
    expect(reopened.holds()).toEqual(['root-missing']);
  });

  test('a folder missing at its first start is held, not adopted, and cannot be reconnected by identity', () => {
    rmSync(folder, { recursive: true });
    const gate = loadGate();
    gate.finishChecking();
    expect(gate.holds()).toEqual(['root-missing']);
    expect(existsSync(folder)).toBe(false);
    mkdirSync(folder);
    const bindingId = gate.bindingId ?? '';
    expect(gate.reconnectRoot({ bindingId, generation: gate.generation })).toMatchObject({
      ok: false,
      reason: 'identity-unknown',
    });
  });

  test('a different folder at the same path is a replacement that reconnect refuses and confirmation records', () => {
    const custody = openCustody();
    let gate = loadGate(custody);
    gate.finishChecking();
    mkdirSync(`${folder}-replacement`);
    rmSync(folder, { recursive: true });
    renameSync(`${folder}-replacement`, folder);

    gate = restart(gate, custody);
    gate.finishChecking();
    expect(gate.holds()).toEqual(['root-replaced']);
    const bindingId = gate.bindingId ?? '';
    expect(gate.reconnectRoot({ bindingId, generation: gate.generation })).toMatchObject({
      ok: false,
      reason: 'identity-changed',
    });
    expect(gate.holds()).toEqual(['root-replaced']);

    expect(gate.replacementRestorePending).toBe(false);
    const confirmed = gate.confirmRootReplacement({ bindingId, generation: gate.generation });
    expect(confirmed.ok).toBe(true);
    expect(gate.holds()).toEqual([]);
    expect(gate.replacementRestorePending).toBe(true);

    const reopened = restart(gate, open[0] ?? openCustody());
    reopened.finishChecking();
    expect(reopened.holds()).toEqual([]);
    expect(reopened.isOpen()).toBe(true);
    expect(reopened.replacementRestorePending).toBe(true);
    reopened.finishReplacementRestore();
    expect(reopened.replacementRestorePending).toBe(false);
    expect(restart(reopened, open[0] ?? openCustody()).replacementRestorePending).toBe(false);
  });

  test.skipIf(process.platform === 'linux' && !statKeepsBirthTimesNow())(
    'a folder an earlier version recorded without its creation time gains it where it is found, and only then is recognized after a move',
    () => {
      const custody = openCustody();
      const first = loadGate(custody);
      const store = custody.safetyFor(identity.workspaceId);
      const recorded = decodeFsIdentity(store.read()?.rootIdentity ?? '');
      if (recorded === null) throw new Error('the first start records the folder');
      store.writeRoot(folder, `${recorded.dev}:${recorded.ino}`);
      const legacy = recordedRoot(stateDir, identity.workspaceId);
      if (legacy === null) throw new Error('the earlier record stays readable');
      const moved = join(base, 'moved');
      renameSync(folder, moved);
      expect(sameOriginalFolder(legacy, locateFolder(moved) ?? legacy)).toBe(false);
      renameSync(moved, folder);

      const second = restart(first, custody);
      expect(second.holds()).toEqual([]);
      const strengthened = recordedRoot(stateDir, identity.workspaceId);
      expect(strengthened?.identity).toMatchObject({
        dev: recorded.dev,
        ino: recorded.ino,
        birth: expect.stringMatching(/^[1-9][0-9]*$/),
        ...(process.platform === 'darwin'
          ? { volume: expect.stringMatching(/^[0-9a-f-]{36}$/) }
          : {}),
      });
      renameSync(folder, moved);
      const found = locateFolder(moved);
      expect(
        found !== null && strengthened !== null && sameOriginalFolder(strengthened, found),
      ).toBe(true);
    },
  );

  test('reconnect clears only the missing-root hold, and only for the expected generation', () => {
    const gate = loadGate();
    gate.finishChecking();
    gate.raise('branch-mismatch');
    renameSync(folder, `${folder}-away`);
    expect(gate.checkRoot()).toBe('held');
    const bindingId = gate.bindingId ?? '';
    expect(gate.reconnectRoot({ bindingId, generation: gate.generation })).toMatchObject({
      ok: false,
      reason: 'root-missing',
    });
    renameSync(`${folder}-away`, folder);
    expect(gate.holds().sort()).toEqual(['branch-mismatch', 'root-missing']);

    expect(gate.reconnectRoot({ bindingId, generation: gate.generation - 1 })).toMatchObject({
      ok: false,
      reason: 'stale',
    });
    expect(gate.reconnectRoot({ bindingId: 'other', generation: gate.generation })).toMatchObject({
      ok: false,
      reason: 'wrong-binding',
    });
    const reconnected = gate.reconnectRoot({ bindingId, generation: gate.generation });
    expect(reconnected.ok).toBe(true);
    expect(gate.holds()).toEqual(['branch-mismatch']);
    expect(gate.isOpen()).toBe(false);
  });

  test('a safety record lost while its holds remain is a repair-needed pause, never a fresh start', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    gate.raise('branch-mismatch');
    gate.dispose();
    custody.close();
    open.splice(0);
    const raw = new DatabaseSync(join(stateDir, 'custody.db'));
    raw.exec('DELETE FROM binding_safety');
    raw.close();
    rmSync(folder, { recursive: true });
    mkdirSync(folder);

    const reopened = loadGate();
    reopened.finishChecking();
    expect(reopened.holds().sort()).toEqual(['branch-mismatch', 'state-repair-needed']);
    expect(
      reopened.status.holds.find((hold) => hold.kind === 'state-repair-needed')?.detail,
    ).toEqual({ cause: 'missing' });
    expect(reopened.admit('local-landing').kind).toBe('refused');
    const bindingId = reopened.bindingId ?? '';
    expect(
      reopened.confirmRootReplacement({ bindingId, generation: reopened.generation }),
    ).toMatchObject({ ok: false, reason: 'not-held' });
  });

  test('custody an earlier build recorded under the /projects/ address opens under the /brains/ address, and another brain stays refused', () => {
    const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const earlier = { ...identity, serverUrl: `https://cloud.test/projects/${brainId}` };
    const open = (serverUrl: string, custody: CustodyStore) => {
      const gate = BindingSafetyGate.load({
        store: custody.safetyFor(identity.workspaceId),
        folder,
        identity: { ...earlier, serverUrl },
        logger: silent,
      });
      gate.finishChecking();
      return gate;
    };
    const custody = openCustody();
    const recorded = open(earlier.serverUrl, custody);
    const bindingId = recorded.bindingId;
    recorded.dispose();

    const reopened = open(`https://cloud.test/brains/${brainId}`, custody);
    expect(reopened.holds()).toEqual([]);
    expect(reopened.isOpen()).toBe(true);
    expect(reopened.bindingId).toBe(bindingId);
    reopened.dispose();

    const other = open(`https://cloud.test/brains/${brainId.replace('3f', '4f')}`, custody);
    expect(other.status).toMatchObject({
      phase: 'paused',
      holds: [{ kind: 'state-repair-needed', detail: { cause: 'identity-mismatch' } }],
    });
    other.dispose();
  });

  test('each workspace sharing one custody database keeps its own record and holds', () => {
    const custody = openCustody();
    const first = loadGate(custody);
    first.finishChecking();
    first.raise('branch-mismatch');
    const otherFolder = join(base, 'other');
    mkdirSync(otherFolder);
    const second = BindingSafetyGate.load({
      store: custody.safetyFor('p2'),
      folder: otherFolder,
      identity: { ...identity, workspaceId: 'p2' },
      logger: silent,
    });
    second.finishChecking();
    expect(second.bindingId).not.toBe(first.bindingId);
    expect(second.holds()).toEqual([]);
    expect(second.isOpen()).toBe(true);
    expect(first.holds()).toEqual(['branch-mismatch']);
  });

  test('a hold kind this build does not know keeps the binding paused', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.dispose();
    custody.close();
    open.splice(0);
    const raw = new DatabaseSync(join(stateDir, 'custody.db'));
    raw
      .prepare(
        'INSERT INTO binding_safety_hold (workspace_id, kind, detail, held_since) VALUES (?, ?, ?, ?)',
      )
      .run(identity.workspaceId, 'future-hold', '{}', 1);
    raw.close();

    const reopened = loadGate();
    expect(reopened.holds()).toEqual(['state-repair-needed']);
    expect(reopened.status.holds[0]?.detail).toEqual({
      cause: 'unknown-hold',
      kinds: 'future-hold',
    });
  });

  test('a hold that cannot be persisted still pauses, as state repair', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    custody.close();
    open.splice(0);
    gate.raise('branch-mismatch');
    expect(gate.holds().sort()).toEqual(['branch-mismatch', 'state-repair-needed']);
    expect(gate.admit('remote-document-send').kind).toBe('refused');
  });

  test('a hold raised while an effect is in flight pauses only once that effect settles', async () => {
    const gate = loadGate();
    gate.finishChecking();
    const settle = Promise.withResolvers<void>();
    const running = gate.require('remote-document-create').cross(() => settle.promise);
    gate.raise('branch-mismatch');
    expect(gate.phase).toBe('pausing');
    settle.resolve();
    await running;
    expect(gate.phase).toBe('paused');
  });

  test('a grant never passes a hold other than review or interruption, and is refused outside applying', () => {
    const gate = loadGate();
    gate.finishChecking();
    gate.raise('bulk-review-required');
    const grant: SafetyGrant = { id: 'g1', generation: gate.generation, covers: () => true };
    expect(gate.admit('remote-document-delete', {}, { grant })).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'held', holds: ['bulk-review-required'] },
    });
    gate.raise('branch-mismatch');
    const stale: SafetyGrant = { id: 'g1', generation: gate.generation, covers: () => true };
    const refused = gate.admit('remote-document-delete', {}, { grant: stale });
    expect(refused.kind === 'refused' && refused.refusal.holds).toContain('branch-mismatch');
  });

  test('an issued grant applies only its own batch paths through the review hold, and only while applying', () => {
    const gate = loadGate();
    gate.finishChecking();
    gate.raise('bulk-review-required', { operations: 20 });
    const issued = gate.issueGrant({
      bindingId: gate.bindingId ?? '',
      generation: gate.generation,
      batchKey: 'review-1',
      paths: ['a.md', 'b.png'],
    });
    if (issued.kind !== 'granted') throw new Error(`grant refused: ${issued.reason}`);
    const { grant } = issued;
    expect(gate.phase).toBe('applying');
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(gate.admit('remote-document-delete', { relPath: 'a.md' }, { grant }).kind).toBe(
      'permit',
    );
    expect(gate.admit('asset-publication', { relPath: 'b.png' }, { grant }).kind).toBe('permit');
    expect(gate.admit('remote-document-delete', { relPath: 'c.md' }, { grant })).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'held', holds: ['bulk-review-required'] },
    });
    expect(gate.admit('local-landing', { relPath: 'a.md' }, { grant }).kind).toBe('permit');
    expect(gate.admit('local-landing', { relPath: 'c.md' }, { grant }).kind).toBe('refused');
    expect(gate.admit('local-landing', { relPath: 'a.md' }).kind).toBe('refused');
    expect(gate.admit('remote-document-delete', { relPath: 'a.md' })).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'held' },
    });
    expect(gate.isOpen()).toBe(false);

    gate.releaseGrant(grant);
    expect(gate.phase).toBe('paused');
    expect(gate.admit('remote-document-delete', { relPath: 'a.md' }, { grant }).kind).toBe(
      'refused',
    );
  });

  test('another hold or a revocation ends a grant mid-batch, and a grant is never issued past such a hold', () => {
    const gate = loadGate();
    gate.finishChecking();
    gate.raise('bulk-review-required');
    const request = () => ({
      bindingId: gate.bindingId ?? '',
      generation: gate.generation,
      batchKey: 'review-2',
      paths: ['a.md'],
    });
    const first = gate.issueGrant(request());
    if (first.kind !== 'granted') throw new Error('grant refused');
    const permit = gate.require(
      'remote-document-delete',
      { relPath: 'a.md' },
      { grant: first.grant },
    );
    gate.raise('branch-mismatch');
    expect(gate.phase).toBe('paused');
    expect(permit.recheck()).toMatchObject({ reason: 'held' });
    expect(gate.issueGrant(request())).toMatchObject({ kind: 'refused', reason: 'held' });

    gate.clear('branch-mismatch');
    expect(gate.issueGrant({ ...request(), generation: gate.generation - 1 })).toMatchObject({
      kind: 'refused',
      reason: 'stale',
    });
    expect(gate.issueGrant({ ...request(), bindingId: 'other' })).toMatchObject({
      kind: 'refused',
      reason: 'wrong-binding',
    });
    const second = gate.issueGrant(request());
    if (second.kind !== 'granted') throw new Error('grant refused');
    expect(gate.issueGrant(request())).toMatchObject({ kind: 'refused', reason: 'busy' });
    gate.revoke('local-activity');
    expect(gate.phase).toBe('paused');
    expect(
      gate.admit('remote-document-delete', { relPath: 'a.md' }, { grant: second.grant }).kind,
    ).toBe('refused');
    gate.raise('batch-interrupted', { cause: 'refused' });
    expect(gate.holds()).toEqual(['bulk-review-required', 'batch-interrupted']);
  });

  test('status is reported on every phase or hold change, but not for a bare revocation', () => {
    const gate = loadGate();
    const reported: string[] = [];
    gate.onChange((status) => {
      reported.push(`${status.phase}:${status.holds.map((hold) => hold.kind).join(',')}`);
    });
    gate.finishChecking();
    gate.revoke('raw-signal');
    gate.raise('branch-mismatch');
    gate.raise('bulk-review-required');
    gate.revoke('raw-signal');
    gate.clear('branch-mismatch');
    gate.clear('bulk-review-required');
    expect(reported).toEqual([
      'ready:',
      'paused:branch-mismatch',
      'paused:branch-mismatch,bulk-review-required',
      'paused:bulk-review-required',
      'ready:',
    ]);
  });

  test('release listeners fire only when the last hold clears', () => {
    const gate = loadGate();
    gate.finishChecking();
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    gate.raise('branch-mismatch');
    gate.raise('bulk-review-required');
    gate.clear('branch-mismatch');
    expect(released).toBe(0);
    gate.clear('bulk-review-required');
    expect(released).toBe(1);
    expect(gate.phase).toBe('ready');
  });

  test('turning a binding off survives a restart, and only an explicit re-enable for the current generation clears it, leaving other holds', () => {
    const custody = openCustody();
    let gate = loadGate(custody);
    gate.finishChecking();
    expect(gate.disable('turned-off')).toBe(true);
    gate.raise('branch-mismatch');
    gate = restart(gate, custody);
    gate.finishChecking();
    expect(gate.holds().sort()).toEqual(['binding-disabled', 'branch-mismatch']);
    expect(gate.status.holds.find((hold) => hold.kind === 'binding-disabled')?.detail).toEqual({
      cause: 'turned-off',
    });
    const bindingId = gate.bindingId ?? '';

    expect(gate.reenable({ bindingId, generation: gate.generation - 1 })).toMatchObject({
      ok: false,
      reason: 'stale',
    });
    expect(gate.reenable({ bindingId: 'other', generation: gate.generation })).toMatchObject({
      ok: false,
      reason: 'wrong-binding',
    });
    expect(gate.reenable({ bindingId, generation: gate.generation })).toMatchObject({
      ok: true,
      status: { holds: [{ kind: 'branch-mismatch' }], phase: 'paused' },
    });
    expect(gate.reenable({ bindingId, generation: gate.generation })).toMatchObject({
      ok: false,
      reason: 'not-held',
    });
  });

  test('another account cannot turn a binding back on', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    gate.disable('turned-off');
    gate.dispose();
    const other = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity: { ...identity, principalId: 'u2' },
      logger: silent,
    });
    other.finishChecking();
    expect(
      other.reenable({ bindingId: other.bindingId ?? '', generation: other.generation }),
    ).toMatchObject({ ok: false, reason: 'wrong-account' });
    expect(other.holds()).toEqual(['binding-disabled']);
  });

  test('the off switch written without a running daemon is a durable hold the next start loads, once', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    const before = gate.generation;
    gate.dispose();
    custody.close();
    open.splice(open.indexOf(custody), 1);
    const target = {
      stateDir,
      serverUrl: identity.serverUrl,
      workspaceId: identity.workspaceId,
      principalId: identity.principalId,
      cause: 'changed-folder',
    };

    expect(persistBindingDisabled(target)).toBe('held');
    expect(persistBindingDisabled(target)).toBe('already-held');
    const reloaded = loadGate();
    expect(reloaded.holds()).toEqual(['binding-disabled']);
    expect(reloaded.generation).toBeGreaterThan(before + 1);
    reloaded.finishChecking();
    expect(reloaded.isOpen()).toBe(false);
  });

  test('turning a folder back on without a running daemon clears only its off switch, and only for the account that turned it off', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    gate.disable('turned-off');
    gate.raise('branch-mismatch');
    const before = gate.generation;
    gate.dispose();
    custody.close();
    open.splice(open.indexOf(custody), 1);
    const target = {
      stateDir,
      workspaceId: identity.workspaceId,
      principalId: identity.principalId,
    };

    expect(persistBindingReenabled({ ...target, principalId: 'u2' })).toBe('not-owned');
    expect(persistBindingReenabled(target)).toBe('reenabled');
    expect(persistBindingReenabled(target)).toBe('not-held');
    const reloaded = loadGate();
    expect(reloaded.holds()).toEqual(['branch-mismatch']);
    expect(reloaded.generation).toBeGreaterThan(before);
  });

  test('a folder with no saved sync state has no off switch to clear', () => {
    expect(
      persistBindingReenabled({
        stateDir: join(base, 'never-synced'),
        workspaceId: identity.workspaceId,
        principalId: identity.principalId,
      }),
    ).toBe('no-custody');
    expect(existsSync(join(base, 'never-synced'))).toBe(false);
  });

  test('the off switch has nothing to hold where no sync state was ever written', () => {
    expect(
      persistBindingDisabled({
        stateDir: join(base, 'never-synced'),
        serverUrl: identity.serverUrl,
        workspaceId: identity.workspaceId,
        principalId: null,
        cause: 'turned-off',
      }),
    ).toBe('no-custody');
    expect(existsSync(join(base, 'never-synced'))).toBe(false);
  });

  test('a recheck closes admission and revokes permits without a hold, then reopens without a rescan when nothing waited', () => {
    const gate = loadGate();
    gate.finishChecking();
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    const before = gate.require('remote-document-send');
    gate.beginRecheck('git-metadata');
    expect(gate.phase).toBe('checking');
    expect(gate.holds()).toEqual([]);
    expect(before.recheck()).toMatchObject({ reason: 'checking' });
    expect(gate.admit('local-landing')).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'checking' },
    });
    gate.endRecheck();
    expect(gate.phase).toBe('ready');
    expect(released).toBe(0);
    expect(before.recheck()).toMatchObject({ reason: 'revoked' });
    expect(gate.admit('local-landing').kind).toBe('permit');
  });

  test('work deferred during a recheck is rescanned when the recheck ends open', () => {
    const gate = loadGate();
    gate.finishChecking();
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    gate.beginRecheck('git-metadata');
    gate.deferUntilRelease();
    gate.endRecheck();
    expect(gate.phase).toBe('ready');
    expect(released).toBe(1);
  });

  test('a recheck that ends with a new hold pauses instead of reopening', () => {
    const gate = loadGate();
    gate.finishChecking();
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    gate.beginRecheck('git-metadata');
    gate.raise('branch-mismatch', { reason: 'branch-mismatch' });
    expect(gate.phase).toBe('checking');
    gate.endRecheck();
    expect(gate.phase).toBe('paused');
    expect(released).toBe(0);
  });

  test('the last hold clearing while a recheck is pending waits for the recheck before releasing', () => {
    const gate = loadGate();
    gate.finishChecking();
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    gate.raise('root-missing', { cause: 'absent' });
    gate.beginRecheck('root-held');
    expect(gate.phase).toBe('paused');
    gate.clear('root-missing');
    expect(gate.phase).toBe('checking');
    expect(released).toBe(0);
    expect(gate.admit('local-landing')).toMatchObject({ kind: 'refused' });
    gate.endRecheck();
    expect(gate.phase).toBe('ready');
    expect(released).toBe(1);

    gate.raise('branch-mismatch');
    gate.clear('branch-mismatch');
    expect(released).toBe(2);
  });

  test('startup checking stays closed until both the startup and a pending recheck finish', () => {
    const gate = loadGate();
    let released = 0;
    gate.onRelease(() => {
      released += 1;
    });
    gate.beginRecheck('git-startup');
    gate.finishChecking();
    expect(gate.phase).toBe('checking');
    expect(gate.isOpen()).toBe(false);
    gate.endRecheck();
    expect(gate.phase).toBe('ready');
    expect(released).toBe(1);

    const second = loadGate(openCustody());
    second.beginRecheck('git-startup');
    second.endRecheck();
    expect(second.phase).toBe('checking');
    second.finishChecking();
    expect(second.phase).toBe('ready');
  });

  test('listeners receive additional causes, their updates and their clearing without changing the primary cause', () => {
    let now = 1000;
    const gate = loadGate(openCustody(), () => now);
    gate.finishChecking();
    const first = { cause: 'git-policy-unreadable', source: 'git' };
    const second = { cause: 'classification-failed', scan: 'folder-observation', error: 'EACCES' };
    gate.raise('state-repair-needed', first);
    const changes: unknown[] = [];
    gate.onChange((status) => changes.push(status.holds[0]?.causes));
    now = 2000;
    gate.raise('state-repair-needed', second);
    gate.raise('state-repair-needed', second);
    gate.reviseHold('state-repair-needed', { ...second, error: 'EIO' });
    gate.reviseHold('state-repair-needed', { ...second, error: 'EIO' });
    gate.clearCause('state-repair-needed', second);
    expect(changes).toEqual([
      [
        { since: 1000, detail: first },
        { since: 2000, detail: second },
      ],
      [
        { since: 1000, detail: first },
        { since: 2000, detail: { ...second, error: 'EIO' } },
      ],
      [{ since: 1000, detail: first }],
    ]);
  });

  test('revising a hold persists the new detail and reports it without changing the hold set', () => {
    const custody = openCustody();
    const gate = loadGate(custody);
    gate.finishChecking();
    gate.raise('branch-mismatch', { actualRef: 'refs/heads/a' });
    const reported: string[] = [];
    gate.onChange((status) => {
      const detail = status.holds.find((hold) => hold.kind === 'branch-mismatch')?.detail;
      reported.push(String(detail?.actualRef));
    });
    const generation = gate.generation;
    expect(gate.reviseHold('branch-mismatch', { actualRef: 'refs/heads/b' })).toBe(true);
    expect(gate.reviseHold('branch-mismatch', { actualRef: 'refs/heads/b' })).toBe(true);
    expect(gate.reviseHold('git-unverified', { cause: 'x' })).toBe(false);
    expect(reported).toEqual(['refs/heads/b']);
    expect(gate.generation).toBe(generation);

    const reopened = restart(gate, custody);
    expect(reopened.status.holds.find((hold) => hold.kind === 'branch-mismatch')?.detail).toEqual({
      actualRef: 'refs/heads/b',
    });
  });
});

describe('ensureDirectoryInRoot', () => {
  let base: string;
  let folder: string;
  const open: CustodyStore[] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-safety-root-')));
    folder = join(base, 'folder');
    mkdirSync(folder);
    mkdirSync(join(base, 'state'));
  });

  afterEach(() => {
    for (const custody of open.splice(0)) custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  function readyGate(): BindingSafetyGate {
    const custody = CustodyStore.open(join(base, 'state', 'custody.db'));
    open.push(custody);
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    gate.finishChecking();
    return gate;
  }

  test('creates missing parents beneath an intact folder', async () => {
    const gate = readyGate();
    const permit = gate.require('local-landing');
    await ensureDirectoryInRoot(permit, folder, join(folder, 'a', 'b', 'c'));
    expect(existsSync(join(folder, 'a', 'b', 'c'))).toBe(true);
  });

  test('never recreates a folder that vanished after admission', async () => {
    const gate = readyGate();
    const permit = gate.require('local-landing');
    rmSync(folder, { recursive: true });
    await expect(ensureDirectoryInRoot(permit, folder, join(folder, 'a'))).rejects.toSatisfy(
      isSafetyRefusal,
    );
    expect(existsSync(folder)).toBe(false);
    expect(gate.holds()).toEqual(['root-missing']);
  });

  test('refuses a directory outside the folder', async () => {
    const gate = readyGate();
    const permit = gate.require('local-landing');
    await expect(ensureDirectoryInRoot(permit, folder, join(base, 'elsewhere'))).rejects.toThrow(
      /path-traversal/,
    );
    expect(existsSync(join(base, 'elsewhere'))).toBe(false);
  });
});
