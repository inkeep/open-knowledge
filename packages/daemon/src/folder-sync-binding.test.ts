import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FOLDER_SYNC_IDENTITY_HEADER } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, onTestFinished, test } from 'vitest';
import { readClientBindingId, withFolderSyncIdentity } from './folder-sync-binding.ts';
import type { DaemonLogger } from './logger.ts';
import type { DaemonTransport } from './transport.ts';

const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function observeUnhandledRejections(): unknown[] {
  const reasons: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    reasons.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  onTestFinished(() => {
    process.removeListener('unhandledRejection', onUnhandled);
  });
  return reasons;
}

function scratchStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-folder-sync-binding-'));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function untilMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function registeredAnswer(stateDir: string): Response {
  return Response.json({
    bindingId: randomUUID(),
    clientBindingId: readClientBindingId(stateDir),
    incarnationId: randomUUID(),
    status: 'active',
  });
}

type RegistrationAnswer = (stateDir: string) => Response | Promise<Response>;

interface Warning {
  readonly fields: Record<string, unknown>;
  readonly message: string | undefined;
}

function refusingRig(firstAnswer: RegistrationAnswer, random = () => 0.5) {
  const stateDir = scratchStateDir();
  const clock = { ms: 0 };
  let answer = firstAnswer;
  const registrations: number[] = [];
  const sent: { readonly identity: boolean }[] = [];
  const warnings: Warning[] = [];
  const infos: Record<string, unknown>[] = [];
  const log: DaemonLogger = {
    ...SILENT,
    info: (fields) => {
      infos.push({ ...fields });
    },
    warn: (fields, message) => {
      warnings.push({ fields: { ...fields }, message });
    },
  };
  const transport: DaemonTransport = {
    async fetch(input, init) {
      if (input.includes('folder-sync')) {
        registrations.push(clock.ms);
        return answer(stateDir);
      }
      sent.push({ identity: new Headers(init?.headers).has(FOLDER_SYNC_IDENTITY_HEADER.binding) });
      return new Response('ok');
    },
  };
  const identified = withFolderSyncIdentity(transport, {
    serverUrl: 'http://127.0.0.1:9',
    stateDir,
    log,
    now: () => clock.ms,
    random,
  });
  return {
    clock,
    registrations,
    sent,
    transitions: () =>
      infos
        .filter((fields) => fields.event === 'folder-sync.binding.transition')
        .map(({ trigger, from, to }) => ({ trigger, from, to })),
    reprobeFailures: () =>
      warnings
        .map((warning) => warning.fields)
        .filter((fields) => fields.event === 'folder-sync.binding.reprobe-failed'),
    answerWith(next: RegistrationAnswer) {
      answer = next;
    },
    request: () => identified.fetch('http://127.0.0.1:9/api/documents'),
  };
}

const FORBIDDEN: RegistrationAnswer = () =>
  Response.json({ message: 'forbidden' }, { status: 403 });

describe('the folder sync identity on daemon requests', () => {
  test('a registration that later fails with a retryable status stays observed when a request waiting on it carries an already-aborted signal', async () => {
    const unhandled = observeUnhandledRejections();
    const answer = Promise.withResolvers<void>();
    const registrationStarted = Promise.withResolvers<void>();
    const transport: DaemonTransport = {
      async fetch(input) {
        if (!input.includes('folder-sync')) return new Response('ok');
        registrationStarted.resolve();
        await answer.promise;
        return Response.json({ message: 'unavailable' }, { status: 503 });
      },
    };
    const identified = withFolderSyncIdentity(transport, {
      serverUrl: 'http://127.0.0.1:9',
      stateDir: scratchStateDir(),
      log: SILENT,
    });

    const live = identified.fetch('http://127.0.0.1:9/api/documents');
    const liveSettled = live.then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await registrationStarted.promise;
    const stopped = new Error('the lane stopped');
    await expect(
      identified.fetch('http://127.0.0.1:9/api/documents', { signal: AbortSignal.abort(stopped) }),
    ).rejects.toBe(stopped);

    answer.resolve();
    const liveOutcome = await liveSettled;
    expect(liveOutcome).toBeInstanceOf(Error);
    expect(String(liveOutcome)).toContain('Folder sync binding registration');
    await untilMacrotask();

    expect(unhandled).toEqual([]);
  });

  test('a binding the cloud would not register is registered again once its pause has passed, the pause doubles while the cloud keeps refusing, and requests carry the identity once it registers', async () => {
    const rig = refusingRig(FORBIDDEN);

    await rig.request();
    rig.clock.ms = 59_999;
    await rig.request();
    expect(rig.registrations).toEqual([0]);

    rig.clock.ms = 60_000;
    await rig.request();
    await untilMacrotask();
    rig.clock.ms = 179_999;
    await rig.request();
    expect(rig.registrations).toEqual([0, 60_000]);

    rig.answerWith(registeredAnswer);
    rig.clock.ms = 180_000;
    await rig.request();
    await untilMacrotask();
    await rig.request();
    expect(rig.registrations).toEqual([0, 60_000, 180_000]);
    expect(rig.sent.map((request) => request.identity)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  test('a registration that answers 503 when an unidentified binding is checked again sends the request that triggered it without the identity, and the binding waits a doubled pause before checking again', async () => {
    const unhandled = observeUnhandledRejections();
    const rig = refusingRig(FORBIDDEN);
    await rig.request();
    rig.answerWith(() => Response.json({ message: 'unavailable' }, { status: 503 }));

    rig.clock.ms = 60_000;
    const response = await rig.request();
    expect(await response.text()).toBe('ok');
    await untilMacrotask();
    expect(rig.registrations).toEqual([0, 60_000]);

    rig.clock.ms = 179_999;
    await rig.request();
    expect(rig.registrations).toEqual([0, 60_000]);
    rig.clock.ms = 180_000;
    await rig.request();
    await untilMacrotask();
    expect(rig.registrations).toEqual([0, 60_000, 180_000]);
    expect(rig.sent.map((request) => request.identity)).toEqual([false, false, false, false]);
    const unanswered = expect.objectContaining({
      status: 503,
      err: expect.any(Error),
      requestId: expect.any(String),
    });
    expect(rig.reprobeFailures()).toEqual([unanswered, unanswered]);
    expect(unhandled).toEqual([]);
  });

  test('a registration that never answers when an unidentified binding is checked again does not hold the request that triggered it, and its timeout leaves the binding waiting a doubled pause', async () => {
    const unhandled = observeUnhandledRejections();
    const rig = refusingRig(FORBIDDEN);
    await rig.request();
    const timedOut = Promise.withResolvers<never>();
    onTestFinished(() => {
      timedOut.reject(new DOMException('The registration timed out', 'TimeoutError'));
    });
    rig.answerWith(() => timedOut.promise);

    rig.clock.ms = 60_000;
    const triggered = rig.request().then((response) => response.text());
    const raced = await Promise.race([triggered, untilMacrotask().then(() => 'still waiting')]);
    expect(raced).toBe('ok');
    await untilMacrotask();
    expect(rig.registrations).toEqual([0, 60_000]);

    timedOut.reject(new DOMException('The registration timed out', 'TimeoutError'));
    await untilMacrotask();
    expect(rig.reprobeFailures()).toEqual([
      expect.objectContaining({
        status: null,
        err: expect.objectContaining({ name: 'TimeoutError' }),
        requestId: expect.any(String),
      }),
    ]);
    rig.answerWith(FORBIDDEN);
    rig.clock.ms = 179_999;
    await rig.request();
    expect(rig.registrations).toEqual([0, 60_000]);
    rig.clock.ms = 180_000;
    await rig.request();
    await untilMacrotask();
    expect(rig.registrations).toEqual([0, 60_000, 180_000]);
    expect(rig.sent.map((request) => request.identity)).toEqual([false, false, false, false]);
    expect(unhandled).toEqual([]);
  });

  test('the pause before an unidentified binding is checked again is jittered', async () => {
    const rig = refusingRig(FORBIDDEN, () => 0);
    await rig.request();

    rig.clock.ms = 47_999;
    await rig.request();
    expect(rig.registrations).toEqual([0]);
    rig.clock.ms = 48_000;
    await rig.request();
    await untilMacrotask();
    expect(rig.registrations).toEqual([0, 48_000]);
  });
});

test('each move of the binding between registered, unidentified and checking again is logged with what moved it', async () => {
  const rig = refusingRig(FORBIDDEN);
  await rig.request();
  await untilMacrotask();
  rig.answerWith(registeredAnswer);
  rig.clock.ms = 60_000;
  await rig.request();
  await untilMacrotask();

  expect(rig.transitions()).toEqual([
    { trigger: 'registration-started', from: 'unregistered', to: 'registering' },
    { trigger: 'registration-refused', from: 'registering', to: 'unidentified' },
    { trigger: 'pause-over', from: 'unidentified', to: 'reprobing' },
    { trigger: 'registered', from: 'reprobing', to: 'identified' },
  ]);
});
