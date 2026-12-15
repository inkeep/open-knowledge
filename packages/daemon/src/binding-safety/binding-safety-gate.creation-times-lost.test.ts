import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { changeAfterBirth } from '../file-birth.test-helper.ts';
import { decodeFsIdentity, statKeepsBirthTimesNow } from '../fs-identity.ts';
import { createDaemonLogger } from '../logger.ts';
import { statx } from '../statx-refusal.test-helper.ts';
import { BindingSafetyGate } from './binding-safety-gate.ts';

vi.mock('node:fs', async (importOriginal) => {
  const { statsAsLibuvAfterStatxRefusal } = await import('../statx-refusal.test-helper.ts');
  return statsAsLibuvAfterStatxRefusal(await importOriginal<typeof import('node:fs')>());
});

test('a synced folder stays intact when this process stops reading real creation times partway through, and a folder made at its path is still held as replaced', async (ctx) => {
  ctx.skip(
    process.platform !== 'linux',
    'the Linux identity alone takes its creation time from a capability check',
  );
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-safety-gate-creation-times-')));
  const folder = join(base, 'folder');
  mkdirSync(folder);
  mkdirSync(join(base, 'state'));
  const custody = CustodyStore.open(join(base, 'state', 'custody.db'));
  const gates: BindingSafetyGate[] = [];
  onTestFinished(() => {
    statx.refused = false;
    for (const gate of gates) gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });
  ctx.skip(
    !statKeepsBirthTimesNow() || statSync(folder, { bigint: true }).birthtimeNs <= 0n,
    'needs stat to report creation times for a new folder under the temp directory',
  );
  await changeAfterBirth(folder);
  const store = custody.safetyFor('p1');
  const gate = BindingSafetyGate.load({
    store,
    folder,
    identity: {
      serverUrl: 'https://cloud.test/projects/p1',
      workspaceId: 'p1',
      principalId: 'u1',
    },
    logger: createDaemonLogger('binding-safety-test', { level: 'silent' }),
  });
  gates.push(gate);
  gate.finishChecking();
  expect(decodeFsIdentity(store.read()?.rootIdentity ?? '')?.birth).toMatch(/^[1-9][0-9]*$/);
  expect(gate.checkRoot()).toBe('intact');

  statx.refused = true;
  const unchanged = statSync(folder, { bigint: true });
  expect(unchanged.birthtimeNs).toBe(unchanged.ctimeNs);
  expect(gate.checkRoot()).toBe('intact');
  writeFileSync(join(folder, 'new.md'), '');
  const changed = statSync(folder, { bigint: true });
  expect(changed.birthtimeNs).toBe(changed.ctimeNs);
  expect(gate.checkRoot()).toBe('intact');
  writeFileSync(join(folder, 'another.md'), '');
  expect(gate.checkRoot()).toBe('intact');
  expect(gate.holds()).toEqual([]);

  renameSync(folder, join(base, 'away'));
  mkdirSync(folder);
  expect(gate.checkRoot()).toBe('held');
  expect(gate.holds()).toEqual(['root-replaced']);
});
