import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeBrainScope } from '@/lib/brain-scope';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { type CreationHandle, startCreationAttempt } from './creation-attempt';
import {
  beginCreationTiming,
  CREATE_TO_EDITABLE_LIMIT_MS,
  CREATE_TO_EDITABLE_SPAN,
  endCreationTimingForTests,
  endCreationTimingOnPageHide,
  installCreationTimingUnloadHandler,
  noteWritableEditorFocused,
} from './creation-timing';

const flush = vi.hoisted(() => vi.fn());
vi.mock('@/telemetry', () => ({ flushFrontendTelemetry: flush }));

const workspace: CatalogWorkspace = {
  workspaceId: 'o1',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
  canCreateBrains: true,
  atBrainLimit: false,
  canInviteMembers: true,
  canManageMembers: true,
  canManageBilling: true,
  canDelete: true,
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
  lastOpenedAt: null,
};

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;
const handles: CreationHandle[] = [];

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);
  initializeBrainScope({ brainPath: null });
});

afterEach(async () => {
  flush.mockReset();
  for (const handle of handles.splice(0)) handle.abandon();
  endCreationTimingForTests();
  vi.useRealTimers();
  await provider.shutdown();
  trace.disable();
});

function timings(): ReadableSpan[] {
  return exporter.getFinishedSpans().filter((span) => span.name === CREATE_TO_EDITABLE_SPAN);
}

function durationMs(span: ReadableSpan): number {
  return span.duration[0] * 1000 + span.duration[1] / 1e6;
}

function heldServer() {
  const create = Promise.withResolvers<{ id: string; alias: string }>();
  const status = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
  const api = {
    brains: { create: () => create.promise, get: () => status.promise },
  } as unknown as PublicApiClient;
  return { api, create, status };
}

function submit(api: PublicApiClient, name = 'Roadmap') {
  const handle = startCreationAttempt(
    api,
    { workspace, name, description: '', alias: name.toLowerCase(), audience: 'team' },
    1,
    () => {},
  );
  handles.push(handle);
  return handle;
}

function arriveIn(path: string | null): void {
  initializeBrainScope({ brainPath: path });
}

describe('the create-to-editable timing of a Brain creation', () => {
  it('starts on submit and ends once, editable, at the first writable editor focus in the new Brain', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-11-14T12:00:00.000Z'));
    const server = heldServer();
    const accepted = Promise.withResolvers<void>();
    const handle = startCreationAttempt(
      server.api,
      { workspace, name: 'Roadmap', description: '', alias: 'roadmap', audience: 'team' },
      1,
      (event) => {
        if (event.kind === 'accepted') accepted.resolve();
      },
    );
    handles.push(handle);
    vi.setSystemTime(Date.now() + 180);
    server.create.resolve({ id: 'p', alias: 'roadmap' });
    await accepted.promise;
    vi.setSystemTime(Date.now() + 500);
    server.status.resolve({ kind: 'cloud', status: 'ready' });
    expect(await handle.settled).toEqual({ ok: true, alias: 'roadmap' });
    expect(timings()).toEqual([]);

    noteWritableEditorFocused();
    arriveIn('/acme/another-brain');
    noteWritableEditorFocused();
    expect(timings()).toEqual([]);

    vi.setSystemTime(Date.now() + 2_000);
    arriveIn('/acme/roadmap');
    noteWritableEditorFocused();
    noteWritableEditorFocused();

    const [span, ...rest] = timings();
    expect(rest).toEqual([]);
    expect(span?.attributes).toEqual({
      'ok.brain.create.path': 'waited-for-ready',
      'ok.brain.create.request_ms': 180,
      'ok.brain.create.ready_ms': 680,
      'ok.brain.create.outcome': 'editable',
    });
    expect(span?.events.map((event) => event.name)).toEqual([
      'ok.brain.create.accepted',
      'ok.brain.create.ready',
    ]);
    expect(span && durationMs(span)).toBe(2_680);
  });

  it('on the pending-editor path, is let in at the 202 and ends editable at the first focus in the new Brain, though the dialog then closes while setup runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-11-14T12:00:00.000Z'));
    const server = heldServer();
    const handedOff = Promise.withResolvers<{ alias: string }>();
    const handle = startCreationAttempt(
      server.api,
      { workspace, name: 'Roadmap', description: '', alias: 'roadmap', audience: 'team' },
      1,
      () => {},
      (accepted) => {
        handedOff.resolve(accepted);
        return true;
      },
    );
    handles.push(handle);
    vi.setSystemTime(Date.now() + 180);
    server.create.resolve({ id: 'p', alias: 'roadmap' });
    expect(await handedOff.promise).toMatchObject({ alias: 'roadmap' });
    handle.abandon();
    expect(timings()).toEqual([]);

    vi.setSystemTime(Date.now() + 400);
    arriveIn('/acme/roadmap');
    noteWritableEditorFocused();

    const [span, ...rest] = timings();
    expect(rest).toEqual([]);
    expect(span?.attributes).toEqual({
      'ok.brain.create.path': 'pending-editor',
      'ok.brain.create.request_ms': 180,
      'ok.brain.create.ready_ms': 180,
      'ok.brain.create.outcome': 'editable',
    });
    expect(span && durationMs(span)).toBe(580);
  });

  it('times a refused hand-off as waited-for-ready, ready when setup finishes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-11-14T12:00:00.000Z'));
    const server = heldServer();
    const accepted = Promise.withResolvers<void>();
    const handle = startCreationAttempt(
      server.api,
      { workspace, name: 'Roadmap', description: '', alias: 'roadmap', audience: 'team' },
      1,
      (event) => {
        if (event.kind === 'accepted') accepted.resolve();
      },
      () => false,
    );
    handles.push(handle);
    vi.setSystemTime(Date.now() + 180);
    server.create.resolve({ id: 'p', alias: 'roadmap' });
    await accepted.promise;
    vi.setSystemTime(Date.now() + 500);
    server.status.resolve({ kind: 'cloud', status: 'ready' });
    expect(await handle.settled).toEqual({ ok: true, alias: 'roadmap' });

    arriveIn('/acme/roadmap');
    noteWritableEditorFocused();

    expect(timings().map((span) => span.attributes)).toEqual([
      {
        'ok.brain.create.path': 'waited-for-ready',
        'ok.brain.create.request_ms': 180,
        'ok.brain.create.ready_ms': 680,
        'ok.brain.create.outcome': 'editable',
      },
    ]);
  });

  it('ends failed, with the reason, when the create request is refused', async () => {
    const server = heldServer();
    const handle = submit(server.api);
    server.create.reject(new Error('the request was refused'));
    expect(await handle.settled).toEqual({ ok: false, reason: 'try-again' });
    expect(timings().map((span) => span.attributes)).toEqual([
      {
        'ok.brain.create.path': 'waited-for-ready',
        'ok.brain.create.outcome': 'failed',
        'ok.brain.create.failure': 'try-again',
      },
    ]);
  });

  it('ends failed when setup itself fails after the request was accepted', async () => {
    const server = heldServer();
    const handle = submit(server.api);
    server.create.resolve({ id: 'p', alias: 'roadmap' });
    server.status.resolve({ kind: 'cloud', status: 'failed' });
    expect(await handle.settled).toEqual({ ok: false, reason: 'failed' });
    expect(timings().map((span) => span.attributes['ok.brain.create.failure'])).toEqual(['failed']);
  });

  it('ends abandoned, cancelled before the answer, when the dialog closes before the create request is accepted', () => {
    const server = heldServer();
    submit(server.api).abandon();
    expect(timings().map((span) => span.attributes)).toEqual([
      {
        'ok.brain.create.path': 'waited-for-ready',
        'ok.brain.create.outcome': 'abandoned',
        'ok.brain.create.abandon_reason': 'cancelled-before-answer',
      },
    ]);
  });

  it('ends abandoned, closed during setup, when the dialog closes after the request was accepted, and ignores a later focus', async () => {
    const server = heldServer();
    const accepted = Promise.withResolvers<void>();
    const handle = startCreationAttempt(
      server.api,
      { workspace, name: 'Roadmap', description: '', alias: 'roadmap', audience: 'team' },
      1,
      (event) => {
        if (event.kind === 'accepted') accepted.resolve();
      },
    );
    handles.push(handle);
    server.create.resolve({ id: 'p', alias: 'roadmap' });
    await accepted.promise;
    handle.abandon();
    expect(timings().map((span) => span.attributes['ok.brain.create.abandon_reason'])).toEqual([
      'closed-during-setup',
    ]);
    arriveIn('/acme/roadmap');
    noteWritableEditorFocused();
    expect(timings()).toHaveLength(1);
  });

  it('keeps waiting for the editor when the dialog closes after the creation succeeded', async () => {
    const server = heldServer();
    const handle = submit(server.api);
    server.create.resolve({ id: 'p', alias: 'roadmap' });
    server.status.resolve({ kind: 'cloud', status: 'ready' });
    await handle.settled;
    handle.abandon();
    expect(timings()).toEqual([]);
    arriveIn('/acme/roadmap');
    noteWritableEditorFocused();
    expect(timings().map((span) => span.attributes['ok.brain.create.outcome'])).toEqual([
      'editable',
    ]);
  });

  it('ends abandoned, superseded, when another creation starts, and at the limit with no focus', () => {
    vi.useFakeTimers();
    const first = beginCreationTiming('waited-for-ready');
    first.awaitEditable({ workspaceAlias: 'acme', alias: 'roadmap' });
    beginCreationTiming('pending-editor');
    vi.advanceTimersByTime(CREATE_TO_EDITABLE_LIMIT_MS);
    first.failed('try-again');
    expect(timings().map((span) => span.attributes)).toEqual([
      {
        'ok.brain.create.path': 'waited-for-ready',
        'ok.brain.create.ready_ms': 0,
        'ok.brain.create.outcome': 'abandoned',
        'ok.brain.create.abandon_reason': 'superseded',
      },
      {
        'ok.brain.create.path': 'pending-editor',
        'ok.brain.create.outcome': 'abandoned',
        'ok.brain.create.abandon_reason': 'no-focus-limit',
      },
    ]);
  });

  it('ends abandoned on page hide and then flushes, so a tab closed during setup still exports its span', () => {
    const finishedAtFlush: unknown[] = [];
    flush.mockImplementation(() => {
      finishedAtFlush.push(
        ...timings().map((span) => span.attributes['ok.brain.create.abandon_reason']),
      );
    });
    const timing = beginCreationTiming('waited-for-ready');
    timing.accepted();
    endCreationTimingOnPageHide();
    endCreationTimingOnPageHide();
    expect(finishedAtFlush).toEqual(['page-unload']);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('ends the open span through the installed pagehide listener, and stops once uninstalled', () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    const uninstall = installCreationTimingUnloadHandler();
    beginCreationTiming('waited-for-ready');
    page.dispatchEvent(new Event('pagehide'));
    uninstall();
    beginCreationTiming('waited-for-ready');
    page.dispatchEvent(new Event('pagehide'));
    vi.unstubAllGlobals();
    expect(timings().map((span) => span.attributes['ok.brain.create.abandon_reason'])).toEqual([
      'page-unload',
    ]);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('records nothing until a creation is being timed', () => {
    arriveIn('/acme/roadmap');
    noteWritableEditorFocused();
    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});
