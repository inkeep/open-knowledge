import { type ChildProcess, fork } from 'node:child_process';
import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlideAdmissionRequest } from '../../shared/slide-admission-protocol.ts';
import { getLogger } from '../desktop-logger.ts';
import type { DeckAdmission } from './admission.ts';
import { createProcessDeckAdmission, type SlideAdmissionProcess } from './admission-host.ts';

const envelope = (content: string, seq = 1) => ({
  projectId: 'project-a',
  docId: 'doc-a',
  epoch: 'epoch-a',
  seq,
  name: 'deck',
  content,
  assets: [] as { path: string; mediaType: 'image/png'; references: string[]; base64: string }[],
});
const deck = '---\nslides: true\n---\n# Deck\n';

const children: ChildProcess[] = [];
const admissions: DeckAdmission[] = [];
const requests: SlideAdmissionRequest[] = [];

function startAdmission(): DeckAdmission {
  const admission = createProcessDeckAdmission({
    fork: (): SlideAdmissionProcess => {
      const child = fork(new URL('./admission-host.fixture.test-helper.ts', import.meta.url), [], {
        execArgv: ['--conditions=development'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      return {
        postMessage: (message) => {
          requests.push(message);
          child.send(message);
        },
        on: (event: 'message' | 'exit' | 'error', listener: (...values: never[]) => void) =>
          child.on(event, listener as (...args: unknown[]) => void),
        kill: () => child.kill('SIGKILL'),
      };
    },
  });
  admissions.push(admission);
  return admission;
}

const flush = async () => {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
};

type Listener = (...values: unknown[]) => void;

function fakeHelpers() {
  const helpers: {
    sent: SlideAdmissionRequest[];
    killed: boolean;
    emit: (event: 'message' | 'exit' | 'error', ...values: unknown[]) => void;
  }[] = [];
  const fork = (): SlideAdmissionProcess => {
    const listeners: Record<string, Listener[]> = { message: [], exit: [], error: [] };
    const helper = {
      sent: [] as SlideAdmissionRequest[],
      killed: false,
      emit: (event: 'message' | 'exit' | 'error', ...values: unknown[]) => {
        for (const listener of listeners[event] ?? []) listener(...values);
      },
    };
    helpers.push(helper);
    const process: SlideAdmissionProcess = {
      postMessage: (message) => {
        helper.sent.push(message);
      },
      on: (event: string, listener: Listener) => {
        listeners[event]?.push(listener);
        return process;
      },
      kill: () => {
        helper.killed = true;
        return true;
      },
    } as SlideAdmissionProcess;
    return process;
  };
  return { helpers, fork };
}

function startFake(options: { deadlineMs?: number; startDeadlineMs?: number } = {}) {
  const fake = fakeHelpers();
  const admission = createProcessDeckAdmission({ fork: fake.fork, ...options });
  admissions.push(admission);
  return { admission, helpers: fake.helpers };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const admission of admissions.splice(0)) admission.dispose();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  requests.length = 0;
});

describe('process deck admission', () => {
  it('admits a deck in the helper and trusts the frozen result without another request', async () => {
    const admission = startAdmission();
    const source = envelope(deck);
    const admitted = await admission.admit(source);
    expect(admitted).toEqual(source);
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(await admission.admit(admitted)).toBe(admitted);
    expect(requests).toHaveLength(1);
  });

  it('carries the refusal location back from the helper', async () => {
    const admission = startAdmission();
    const refused = admission.admit(envelope('---\nslides: true\n---\n# Deck\n\n{{ title }}\n'));
    await expect(refused).rejects.toBeInstanceOf(SlidePreviewError);
    await expect(refused).rejects.toMatchObject({
      message: 'Slide preview refused: syntax',
      retryable: false,
      diagnostic: { code: 'syntax', line: 6 },
    });
  });

  it('refuses an invalid envelope before any helper starts', async () => {
    const admission = startAdmission();
    await expect(admission.admit({ ...envelope(deck), seq: 'one' })).rejects.toThrow();
    expect(children).toHaveLength(0);
  });

  it('admits queued decks in order, one helper request at a time', async () => {
    const admission = startAdmission();
    const titled = (title: string) => `---\nslides: true\n---\n# ${title}\n`;
    const results = await Promise.all([
      admission.admit(envelope(titled('One'), 1)),
      admission.admit(envelope(titled('Two'), 2)),
      admission.admit(envelope(titled('Three'), 3)),
    ]);
    expect(results.map((source) => source.seq)).toEqual([1, 2, 3]);
    expect(requests.map((request) => request.content)).toEqual([
      titled('One'),
      titled('Two'),
      titled('Three'),
    ]);
  });

  it('sends the helper only the deck text and image paths, and keeps its own validated source', async () => {
    const { admission, helpers } = startFake();
    const source = {
      ...envelope('---\nslides: true\n---\n![Image](./image.png)\n'),
      assets: [
        {
          path: '/assets/image.png',
          mediaType: 'image/png' as const,
          references: ['./image.png'],
          base64: 'iVBORw0KGgo=',
        },
      ],
    };
    const admitted = admission.admit(source);
    await flush();
    helpers[0]?.emit('message', { ready: true });
    expect(helpers[0]?.sent).toEqual([
      { id: 1, content: source.content, references: ['/assets/image.png', './image.png'] },
    ]);
    helpers[0]?.emit('message', { id: 1, ok: true });
    await expect(admitted).resolves.toEqual(source);
  });

  it('shares one helper run among concurrent admissions of the same input', async () => {
    const { admission, helpers } = startFake();
    const source = envelope(deck);
    const first = admission.admit(source);
    const second = admission.admit(source);
    await flush();
    helpers[0]?.emit('message', { ready: true });
    helpers[0]?.emit('message', { id: 1, ok: true });
    expect(await second).toBe(await first);
    expect(helpers[0]?.sent).toHaveLength(1);
  });

  it('starts the deadline only once the helper is ready, and logs a deadline refusal', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(getLogger('cloud-slides'), 'warn');
    const { admission, helpers } = startFake({ deadlineMs: 1_000, startDeadlineMs: 5_000 });
    const pending = admission.admit(envelope(deck)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(helpers[0]?.killed).toBe(false);
    await flush();
    helpers[0]?.emit('message', { ready: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(helpers[0]?.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const refusal = await pending;
    expect(refusal).toMatchObject({ message: 'Slide preview refused: limit', retryable: false });
    expect((refusal as SlidePreviewError).diagnostic).toEqual({ code: 'limit' });
    expect(helpers[0]?.killed).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'cloud.slides.admission.deadline',
        deadlineMs: 1_000,
        docId: 'doc-a',
        requestId: 1,
      },
      'Deck admission timed out',
    );
    const next = admission.admit(envelope(deck, 2));
    await flush();
    helpers[1]?.emit('message', { ready: true });
    helpers[0]?.emit('message', {
      id: 2,
      ok: false,
      diagnostic: { code: 'syntax' },
      retryable: false,
    });
    helpers[0]?.emit('exit', null);
    helpers[1]?.emit('message', { id: 2, ok: true });
    await expect(next).resolves.toMatchObject({ seq: 2 });
  });

  it('fails a helper that never starts as retryable runtime', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(getLogger('cloud-slides'), 'warn');
    const { admission, helpers } = startFake({ startDeadlineMs: 5_000 });
    const pending = admission.admit(envelope(deck)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toMatchObject({ retryable: true, diagnostic: { code: 'runtime' } });
    expect(helpers[0]?.killed).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'cloud.slides.admission.start.timeout',
        deadlineMs: 5_000,
        ready: false,
        docId: 'doc-a',
        requestId: 1,
      },
      'Deck admission helper did not start',
    );
  });

  it('fails a request whose helper exits as retryable runtime, logs the exit code and restarts', async () => {
    const warn = vi.spyOn(getLogger('cloud-slides'), 'warn');
    const { admission, helpers } = startFake();
    const pending = admission.admit(envelope(deck));
    await flush();
    helpers[0]?.emit('message', { ready: true });
    helpers[0]?.emit('exit', 134);
    await expect(pending).rejects.toMatchObject({
      retryable: true,
      diagnostic: { code: 'runtime' },
    });
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'cloud.slides.admission.exited',
        code: 134,
        ready: true,
        pending: true,
        checking: true,
        crashCount: 1,
        docId: 'doc-a',
        requestId: 1,
      },
      'Deck admission helper exited',
    );
    const next = admission.admit(envelope(deck, 2));
    await flush();
    helpers[1]?.emit('message', { ready: true });
    helpers[1]?.emit('message', { id: 2, ok: true });
    await expect(next).resolves.toMatchObject({ seq: 2 });
  });

  it('settles a revision that crashes the helper twice as a non-retryable refusal', async () => {
    const { admission, helpers } = startFake();
    for (const [attempt, retryable] of [
      [0, true],
      [1, false],
    ] as const) {
      const pending = admission.admit(envelope(deck));
      await flush();
      helpers[attempt]?.emit('message', { ready: true });
      helpers[attempt]?.emit('exit', 134);
      await expect(pending).rejects.toMatchObject({ retryable, diagnostic: { code: 'runtime' } });
    }
  });

  it('counts only consecutive crashes of a revision toward the limit', async () => {
    const { admission, helpers } = startFake();
    const crashed = admission.admit(envelope(deck));
    await flush();
    helpers[0]?.emit('message', { ready: true });
    helpers[0]?.emit('exit', 134);
    await expect(crashed).rejects.toMatchObject({ retryable: true });

    const admitted = admission.admit(envelope(deck));
    await flush();
    helpers[1]?.emit('message', { ready: true });
    helpers[1]?.emit('message', { id: 2, ok: true });
    await expect(admitted).resolves.toMatchObject({ docId: 'doc-a' });

    const crashedAgain = admission.admit(envelope(deck));
    await flush();
    helpers[1]?.emit('exit', 134);
    await expect(crashedAgain).rejects.toMatchObject({
      retryable: true,
      diagnostic: { code: 'runtime' },
    });
  });

  it('keeps a helper exit before any deck was sent retryable', async () => {
    const warn = vi.spyOn(getLogger('cloud-slides'), 'warn');
    const { admission, helpers } = startFake();
    for (const attempt of [0, 1, 2]) {
      const pending = admission.admit(envelope(deck));
      await flush();
      helpers[attempt]?.emit('exit', 1);
      await expect(pending).rejects.toMatchObject({ retryable: true });
    }
    expect(warn.mock.calls.at(-1)?.[0]).toMatchObject({
      event: 'cloud.slides.admission.exited',
      ready: false,
      pending: true,
      checking: false,
      crashCount: 0,
    });
  });

  it('logs a fatal helper error with its type and location', async () => {
    const error = vi.spyOn(getLogger('cloud-slides'), 'error');
    const { admission, helpers } = startFake();
    void admission.admit(envelope(deck)).catch(() => undefined);
    await flush();
    helpers[0]?.emit('error', 'FatalError', 'v8::Isolate::Fatal');
    expect(error).toHaveBeenCalledWith(
      {
        event: 'cloud.slides.admission.error',
        err: { type: 'FatalError', location: 'v8::Isolate::Fatal' },
        ready: false,
        docId: 'doc-a',
        requestId: 1,
      },
      'Deck admission helper reported a fatal error',
    );
  });

  it('rejects a malformed reply and restarts the helper instead of stalling the queue', async () => {
    const error = vi.spyOn(getLogger('cloud-slides'), 'error');
    const { admission, helpers } = startFake();
    const pending = admission.admit(envelope(deck));
    await flush();
    helpers[0]?.emit('message', { ready: true });
    helpers[0]?.emit('message', { id: 1, ok: true, source: 'unexpected' });
    await expect(pending).rejects.toMatchObject({
      retryable: true,
      diagnostic: { code: 'runtime' },
    });
    expect(helpers[0]?.killed).toBe(true);
    expect(error.mock.calls[0]?.[0]).toMatchObject({ event: 'cloud.slides.admission.malformed' });
    const next = admission.admit(envelope(deck, 2));
    await flush();
    helpers[1]?.emit('message', { ready: true });
    helpers[1]?.emit('message', { id: 2, ok: true });
    await expect(next).resolves.toMatchObject({ seq: 2 });
  });

  it('settles an unexpected helper failure as a non-retryable refusal and logs its stack', async () => {
    const error = vi.spyOn(getLogger('cloud-slides'), 'error');
    const { admission, helpers } = startFake();
    const pending = admission.admit(envelope(deck));
    await flush();
    helpers[0]?.emit('message', { ready: true });
    helpers[0]?.emit('message', {
      id: 1,
      ok: false,
      message: 'boom',
      stack: 'Error: boom\n    at helper',
    });
    const failure = await pending.catch((thrown: unknown) => thrown);
    expect(failure).toBeInstanceOf(SlidePreviewError);
    expect(failure).toMatchObject({ retryable: false, diagnostic: { code: 'runtime' } });
    expect((failure as Error).cause).toMatchObject({ message: 'boom' });
    const logged = error.mock.calls[0]?.[0] as { event: string; err: Error; docId: string };
    expect(logged.event).toBe('cloud.slides.admission.failed');
    expect(logged.docId).toBe('doc-a');
    expect(logged.err.stack).toBe('Error: boom\n    at helper');
  });

  it('refuses work after disposal and stops the helper', async () => {
    const { admission, helpers } = startFake();
    const first = admission.admit(envelope(deck));
    await flush();
    helpers[0]?.emit('message', { ready: true });
    helpers[0]?.emit('message', { id: 1, ok: true });
    await first;
    admission.dispose();
    await expect(admission.admit(envelope(deck, 2))).rejects.toMatchObject({
      retryable: true,
      diagnostic: { code: 'runtime' },
    });
    expect(helpers[0]?.killed).toBe(true);
  });
});
