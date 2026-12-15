import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TERMINAL_SHELL_FAMILIES } from '@inkeep/openknowledge-core';
import { TERMINAL_SUPPORT_FILE_NOTICE_REASONS } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import { localBrain, workspace } from '../../src/main/landing/references.test-helper.ts';
import {
  type DockShown,
  type TerminalScope,
  windowDockKeyFor,
} from '../../src/main/terminal-dock-memory.ts';
import {
  clampPtyDimension,
  createTerminalManager,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  type PtyUtilityLike,
  type TerminalManagerDeps,
  type TerminalSessionEnd,
} from '../../src/main/terminal-manager.ts';
import { resolveTerminalSpawnCwd } from '../../src/main/terminal-spawn-cwd.ts';
import { terminalCreateFolders } from '../../src/main/terminal-window-registry.ts';
import { type AgentCliSession, mintTerminalSessionId } from '../../src/shared/agent-host.ts';
import type { SendableWebContents } from '../../src/shared/ipc-send.ts';
import { createPtyPhaseTrace, type PtyPhaseRecord } from '../../src/shared/pty-phase-trace.ts';
import type { PtyHostIncomingMessage } from '../../src/utility/pty-host.ts';
import { createStartedTerminal, startedPtyId } from '../support/terminal-create.test-helper.ts';

const terminalScope = (text: string) => text as TerminalScope;

class FakeUtility {
  posted: PtyHostIncomingMessage[] = [];
  attempted: PtyHostIncomingMessage[] = [];
  killed = 0;
  throwOnPost: unknown = null;
  private msgCb: ((raw: unknown) => void) | null = null;
  private exitCb: ((code: number | null) => void) | null = null;
  postMessage(m: PtyHostIncomingMessage): void {
    this.attempted.push(m);
    if (this.throwOnPost !== null) throw this.throwOnPost;
    this.posted.push(m);
  }
  on(event: 'message' | 'exit', cb: (arg: never) => void): void {
    if (event === 'message') this.msgCb = cb as (raw: unknown) => void;
    else this.exitCb = cb as (code: number | null) => void;
  }
  kill(): boolean {
    this.killed += 1;
    return true;
  }
  emitMessage(raw: unknown): void {
    this.msgCb?.(raw);
  }
  emitExit(code: number | null): void {
    this.exitCb?.(code);
  }
}

interface FakeWebContents extends SendableWebContents {
  destroyed: boolean;
}
function makeWebContents(): FakeWebContents {
  const wc: FakeWebContents = {
    destroyed: false,
    send() {},
    isDestroyed() {
      return wc.destroyed;
    },
  };
  return wc;
}

interface SentRecord {
  channel: string;
  payload: Record<string, unknown>;
}

function makeManager(over?: Partial<TerminalManagerDeps>) {
  const sent: SentRecord[] = [];
  const forked: FakeUtility[] = [];
  const timers: Array<(() => void) | null> = [];
  const timerDelays: number[] = [];
  const warns: Array<Record<string, unknown>> = [];
  const infos: Array<Record<string, unknown>> = [];
  const forkedWindowIds: number[] = [];
  let idn = 0;
  const mgr = createTerminalManager({
    forkPtyHost: (windowId) => {
      forkedWindowIds.push(windowId);
      const u = new FakeUtility();
      forked.push(u);
      return u as unknown as PtyUtilityLike;
    },
    sendData: (_wc, payload) => {
      sent.push({ channel: 'ok:pty:data', payload: payload as unknown as Record<string, unknown> });
    },
    sendExit: (_wc, payload) => {
      sent.push({ channel: 'ok:pty:exit', payload: payload as unknown as Record<string, unknown> });
    },
    sendNotice: (_wc, payload) => {
      sent.push({
        channel: 'ok:pty:notice',
        payload: payload as unknown as Record<string, unknown>,
      });
    },
    newPtyId: () => `pty-${++idn}`,
    setTimer: (cb, ms) => {
      timers.push(cb);
      timerDelays.push(ms);
      return timers.length - 1;
    },
    clearTimer: (t) => {
      if (typeof t === 'number') timers[t] = null;
    },
    coalesceMs: 12,
    highWaterBytes: 100,
    lowWaterBytes: 20,
    logger: { warn: (o) => warns.push(o), info: (o) => infos.push(o) },
    ...over,
  });
  const runTimers = (): void => {
    const snapshot = timers.slice();
    for (let i = 0; i < snapshot.length; i += 1) {
      const cb = snapshot[i];
      if (cb) {
        timers[i] = null;
        cb();
      }
    }
  };
  const dataPayloads = (): string[] =>
    sent.filter((s) => s.channel === 'ok:pty:data').map((s) => s.payload.data as string);
  const exits = (): Array<Record<string, unknown>> =>
    sent.filter((s) => s.channel === 'ok:pty:exit').map((s) => s.payload);
  const liveTimerCount = (): number => timers.filter((t) => t !== null).length;
  const staleTimerArmed = (): boolean => timers[0] !== null;
  return {
    mgr,
    staleTimerArmed,
    sent,
    forked,
    warns,
    infos,
    forkedWindowIds,
    runTimers,
    dataPayloads,
    exits,
    liveTimerCount,
    timerDelays,
  };
}

const BRAIN = '/Users/me/project';
const HOME = '/Users/me';

const VOLATILE_PHASE_FIELDS = new Set([
  'pid',
  'sequence',
  'atMs',
  'wallTimeMs',
  'timeOriginMs',
  'previousWriteMs',
  'droppedWrites',
]);

function tracedRecords() {
  const records: PtyPhaseRecord[] = [];
  const phaseTrace = createPtyPhaseTrace({ OK_PTY_PHASE_TRACE: '1' }, 'main', (record) =>
    records.push(record),
  );
  const stable = (): Array<Record<string, unknown>> =>
    records.map((record) =>
      Object.fromEntries(Object.entries(record).filter(([key]) => !VOLATILE_PHASE_FIELDS.has(key))),
    );
  return { records, phaseTrace, stable };
}

function mainPhase(phase: string, edge: string, context: Record<string, unknown>) {
  return { event: 'pty-phase', producer: 'main', phase, edge, ...context };
}

describe('terminal creation waits for the renderer to subscribe', () => {
  function reserve(over?: Partial<TerminalManagerDeps>) {
    const h = makeManager(over);
    const webContents = makeWebContents();
    const result = h.mgr.create({
      windowId: 1,
      webContents,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
      launchCommand: 'echo ready',
    });
    expect(result).toEqual({ ok: true, ptyId: 'pty-1', folder: BRAIN });
    const start = () =>
      h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-1', webContents, start: true });
    return { ...h, webContents, start };
  }

  test('neither create nor a replay request starts the shell; the first start starts it once', () => {
    const records: PtyPhaseRecord[] = [];
    const h = reserve({
      phaseTrace: createPtyPhaseTrace({ OK_PTY_PHASE_TRACE: '1' }, 'main', (record) =>
        records.push(record),
      ),
    });
    h.runTimers();
    expect(h.forked[0]?.posted).toEqual([]);
    expect(h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-1', webContents: h.webContents })).toEqual(
      {
        ok: false,
        reason: 'not-started',
      },
    );
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-adopt-unstarted-reservation' }),
    );
    expect(h.forked[0]?.posted).toEqual([]);
    expect(h.start()).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'prompt$ ' });
    h.runTimers();
    expect(h.dataPayloads()).toEqual(['prompt$ ']);
    expect(records.map(({ phase, edge, ptyId }) => [phase, edge, ptyId])).toEqual([
      ['utility-data-received', 'point', 'pty-1'],
      ['main-data-relay', 'begin', 'pty-1'],
      ['main-data-relay', 'end', 'pty-1'],
    ]);
    expect(h.forked[0]?.posted).toEqual([
      {
        type: 'create',
        ptyId: 'pty-1',
        cwd: BRAIN,
        cols: 80,
        rows: 24,
        launchCommand: 'echo ready',
      },
    ]);
  });

  test('a start against an already-live session adopts it instead of respawning', () => {
    const h = reserve();
    expect(h.start()).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'prompt$ ' });
    h.runTimers();
    expect(h.start()).toEqual({ ok: true, replay: 'prompt$ ', cols: 80, rows: 24 });
    expect(h.forked[0]?.posted.filter((m) => m.type === 'create')).toHaveLength(1);
  });

  test('a renderer adopting a live session after a resize gets the size the shell now has', () => {
    const h = reserve();
    h.start();
    h.mgr.resize({ windowId: 1, ptyId: 'pty-1', cols: 132, rows: 41 });
    expect(h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-1', webContents: h.webContents })).toEqual(
      { ok: true, replay: '', cols: 132, rows: 41 },
    );
  });

  test('an adopted replay keeps bracketed paste on after the enable sequence scrolled out of the cap', () => {
    const h = reserve({ replayCapBytes: 16 });
    h.start();
    const emit = (data: string) => h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data });
    emit('\u001b[?20');
    emit('04h');
    emit('x'.repeat(40));
    h.runTimers();
    expect(h.start()).toEqual({
      ok: true,
      replay: `\u001b[?2004h${'x'.repeat(16)}`,
      cols: 80,
      rows: 24,
    });
  });

  test('a long private-mode list split across chunks still sets bracketed paste', () => {
    const h = reserve({ replayCapBytes: 16 });
    h.start();
    const emit = (data: string) => h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data });
    emit(`${'p'.repeat(40)}\u001b[?1000;1002;1003;1004;1005;1006;1015;10`);
    emit(`16;2004h${'q'.repeat(40)}`);
    h.runTimers();
    expect(h.start()).toEqual({
      ok: true,
      replay: `\u001b[?2004h${'q'.repeat(16)}`,
      cols: 80,
      rows: 24,
    });
  });

  test('a sequence split right after its ESC byte still sets bracketed paste', () => {
    const h = reserve({ replayCapBytes: 16 });
    h.start();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: `${'p'.repeat(40)}\u001b` });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: `[?2004h${'q'.repeat(40)}` });
    h.runTimers();
    expect(h.start()).toEqual({
      ok: true,
      replay: `\u001b[?2004h${'q'.repeat(16)}`,
      cols: 80,
      rows: 24,
    });
  });

  test('an adopted replay carries no enable sequence once the CLI turned bracketed paste off', () => {
    const disabled = reserve({ replayCapBytes: 16 });
    disabled.start();
    disabled.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: '\u001b[?1049;2004h' });
    disabled.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: '\u001b[?2004l' });
    disabled.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'y'.repeat(40) });
    disabled.runTimers();
    expect(disabled.start()).toEqual({ ok: true, replay: 'y'.repeat(16), cols: 80, rows: 24 });

    const reset = reserve({ replayCapBytes: 16 });
    reset.start();
    reset.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: '\u001b[?2004h' });
    reset.forked[0]?.emitMessage({
      type: 'data',
      ptyId: 'pty-1',
      data: `\u001bc${'z'.repeat(40)}`,
    });
    reset.runTimers();
    expect(reset.start()).toEqual({ ok: true, replay: 'z'.repeat(16), cols: 80, rows: 24 });
  });

  test('delivers immediate output and exit in order without needing later input', () => {
    const h = reserve();
    const utility = h.forked[0];
    if (!utility) throw new Error('missing host');
    vi.spyOn(utility, 'postMessage').mockImplementation((message) => {
      if (message.type !== 'create') return;
      utility.emitMessage({ type: 'data', ptyId: message.ptyId, data: 'prompt$ ' });
      utility.emitMessage({ type: 'exit', ptyId: message.ptyId, exitCode: 0, signal: null });
    });
    expect(h.sent).toEqual([]);
    expect(h.start()).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
    expect(h.sent).toEqual([
      { channel: 'ok:pty:data', payload: { ptyId: 'pty-1', data: 'prompt$ ' } },
      { channel: 'ok:pty:exit', payload: { ptyId: 'pty-1', exitCode: 0, signal: null } },
    ]);
    h.runTimers();
    expect(h.sent).toHaveLength(2);
    expect(h.mgr.listSessions(1, null)).toEqual([]);
  });

  test('delivers an immediate spawn failure after the start', () => {
    const h = reserve();
    const utility = h.forked[0];
    if (!utility) throw new Error('missing host');
    vi.spyOn(utility, 'postMessage').mockImplementation((message) => {
      if (message.type === 'create') {
        utility.emitMessage({ type: 'spawn-error', ptyId: message.ptyId, message: 'spawn failed' });
      }
    });
    h.start();
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', error: 'spawn failed', neverStarted: true }]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-spawn-error', ptyId: 'pty-1' }),
    );
  });

  test('cancels an unstarted tab without starting a shell', () => {
    const h = reserve();
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    expect(h.start()).toEqual({ ok: false, reason: 'unknown-session' });
    expect(h.forked[0]?.posted).toEqual([]);
    expect(h.mgr.listSessions(1, null)).toEqual([]);
  });

  test('keeps the start scoped to the owning window', () => {
    const h = reserve();
    expect(
      h.mgr.adoptSession({ windowId: 2, ptyId: 'pty-1', webContents: h.webContents, start: true }),
    ).toEqual({
      ok: false,
      reason: 'unknown-session',
    });
    expect(h.forked[0]?.posted).toEqual([]);
    expect(h.start().ok).toBe(true);
  });

  test('applies pre-start resizing and posts no input until the shell starts', () => {
    const h = reserve();
    h.mgr.resize({ windowId: 1, ptyId: 'pty-1', cols: 100, rows: 40 });
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'too early\r' });
    expect(h.forked[0]?.posted).toEqual([]);
    h.start();
    expect(h.forked[0]?.posted[0]).toMatchObject({ type: 'create', cols: 100, rows: 40 });
  });

  test('reports a failed start and removes its reservation', () => {
    const h = reserve();
    const utility = h.forked[0];
    if (!utility) throw new Error('missing host');
    utility.throwOnPost = new Error('host gone');
    expect(h.start()).toEqual({ ok: false, reason: 'host-unavailable' });
    expect(h.mgr.listSessions(1, null)).toEqual([]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-start-failed' }),
    );
  });

  test('reports an unavailable session when the host dies before the start', () => {
    const h = reserve();
    h.forked[0]?.emitExit(1);
    expect(h.start()).toEqual({ ok: false, reason: 'unknown-session' });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true, hostExited: true }]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-host-exited', reserved: 1 }),
    );
  });

  test('a killed session is refused by both adopt forms, and the refusal names the session', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });

    expect(h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-1', webContents: wc })).toEqual({
      ok: false,
      reason: 'unknown-session',
    });
    expect(
      h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-1', webContents: wc, start: true }),
    ).toEqual({ ok: false, reason: 'unknown-session' });
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'terminal-manager-adopt-killed-session',
        windowId: 1,
        ptyId: 'pty-1',
      }),
    );
  });

  test('logs the reservations it reaps when the owning window closes', () => {
    const h = reserve();
    h.mgr.killForWindow(1);
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-reaped-reservations', reserved: 1 }),
    );
    expect(
      [...h.warns, ...h.infos].filter((w) => w.event === 'terminal-manager-session-exit'),
    ).toEqual([]);
  });

  test('logs the reservations it reaps when the app quits', () => {
    const h = reserve();
    h.mgr.killAll('quit');
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-reaped-reservations', reserved: 1 }),
    );
    expect(
      [...h.warns, ...h.infos].filter((w) => w.event === 'terminal-manager-session-exit'),
    ).toEqual([]);
  });

  test('a reservation is never offered for reload rehydration and listing does not cancel it', () => {
    const h = reserve();
    expect(h.mgr.listSessions(1, null)).toEqual([]);
    expect(h.start()).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
    expect(h.forked[0]?.posted).toHaveLength(1);
    expect(h.mgr.listSessions(1, null).map((e) => e.ptyId)).toEqual(['pty-1']);
  });

  test('a reservation left pending past the staleness threshold warns while the window is open', () => {
    const h = reserve();
    expect(h.timerDelays[0]).toBe(30_000);
    expect(h.warns).toEqual([]);
    h.runTimers();
    expect(h.warns).toContainEqual({
      event: 'terminal-manager-stale-reservation',
      windowId: 1,
      ptyId: 'pty-1',
    });
    expect(h.mgr.listSessions(1, null)).toEqual([]);
    expect(h.exits()).toEqual([]);
    expect(h.start()).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
  });

  test('a healthy handshake disarms the staleness warn', () => {
    const h = reserve();
    expect(h.staleTimerArmed()).toBe(true);
    expect(h.start()).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
    expect(h.staleTimerArmed()).toBe(false);
    h.runTimers();
    expect(h.warns).not.toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-stale-reservation' }),
    );
  });

  test('a reaped reservation disarms the staleness warn', () => {
    const h = reserve();
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    expect(h.staleTimerArmed()).toBe(false);
    h.runTimers();
    expect(h.warns).not.toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-stale-reservation' }),
    );
  });

  test('killForWindow disarms the staleness warn', () => {
    const h = reserve();
    h.mgr.killForWindow(1);
    expect(h.staleTimerArmed()).toBe(false);
    h.runTimers();
    expect(h.warns).not.toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-stale-reservation' }),
    );
  });

  test('a reservation deleted without its timer cleared warns for nobody', () => {
    const h = reserve({ clearTimer: () => {} });
    h.mgr.killForWindow(1);
    h.runTimers();
    expect(h.warns).not.toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-stale-reservation' }),
    );
  });

  test('a live session stays listed while a sibling reservation stays hidden and startable', () => {
    const h = reserve();
    expect(h.start().ok).toBe(true);
    h.mgr.create({
      windowId: 1,
      webContents: h.webContents,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.mgr.listSessions(1, null).map((e) => e.ptyId)).toEqual(['pty-1']);
    expect(
      h.mgr.adoptSession({
        windowId: 1,
        ptyId: 'pty-2',
        webContents: h.webContents,
        start: true,
      }),
    ).toEqual({ ok: true, replay: '', cols: 80, rows: 24 });
  });
});

describe('createTerminalManager — create', () => {
  test('forks a host, posts create at the brain root, returns the ptyId', () => {
    const h = makeManager();
    const wc = makeWebContents();
    const r = createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(r).toEqual({ ok: true, ptyId: 'pty-1', folder: BRAIN });
    expect(h.forkedWindowIds).toEqual([1]);
    expect(h.forked).toHaveLength(1);
    expect(h.forked[0]?.posted).toEqual([
      { type: 'create', ptyId: 'pty-1', cwd: BRAIN, cols: 80, rows: 24 },
    ]);
  });

  test('does not mark a shell notice as PTY data received, and marks the data that follows it', () => {
    const trace = tracedRecords();
    const h = makeManager({ phaseTrace: trace.phaseTrace });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.forked[0]?.emitMessage({
      type: 'shell-notice',
      ptyId: 'pty-1',
      notice: 'shell-resolved',
      shellFamily: 'cmd',
    });

    expect(trace.records.some((record) => record.phase === 'utility-data-received')).toBe(false);

    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'prompt$ ' });

    expect(trace.stable().filter((record) => record.phase === 'utility-data-received')).toEqual([
      mainPhase('utility-data-received', 'point', {
        windowId: 1,
        ptyId: 'pty-1',
        currentSession: true,
      }),
    ]);
  });

  test('forwards the resolved Windows shell family to the addressed renderer session', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.forked[0]?.emitMessage({
      type: 'shell-notice',
      ptyId: 'pty-1',
      notice: 'shell-resolved',
      shellFamily: 'cmd',
    });

    expect(h.sent).toContainEqual({
      channel: 'ok:pty:notice',
      payload: { ptyId: 'pty-1', notice: 'shell-resolved', shellFamily: 'cmd' },
    });
  });

  test.each([...TERMINAL_SHELL_FAMILIES])(
    'forwards the shared resolved shell family %s to the renderer',
    (shellFamily) => {
      const h = makeManager();
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });

      h.forked[0]?.emitMessage({
        type: 'shell-notice',
        ptyId: 'pty-1',
        notice: 'shell-resolved',
        shellFamily,
      });

      expect(h.sent).toContainEqual({
        channel: 'ok:pty:notice',
        payload: { ptyId: 'pty-1', notice: 'shell-resolved', shellFamily },
      });
    },
  );

  test.each([...TERMINAL_SUPPORT_FILE_NOTICE_REASONS])(
    'forwards the support-file degradation reason %s to the renderer',
    (reason) => {
      const h = makeManager();
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });

      h.forked[0]?.emitMessage({
        type: 'shell-notice',
        ptyId: 'pty-1',
        notice: 'support-file-degraded',
        reason,
      });

      expect(h.sent).toContainEqual({
        channel: 'ok:pty:notice',
        payload: { ptyId: 'pty-1', notice: 'support-file-degraded', reason },
      });
    },
  );

  test('drops a shell notice whose reason or family is outside the shared sets', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.forked[0]?.emitMessage({
      type: 'shell-notice',
      ptyId: 'pty-1',
      notice: 'shell-resolved',
      shellFamily: 'zsh',
    });
    h.forked[0]?.emitMessage({
      type: 'shell-notice',
      ptyId: 'pty-1',
      notice: 'support-file-degraded',
      reason: 'escaped',
    });
    for (const chosenShell of ['automatic', 'C:\\Tools\\fish.exe']) {
      h.forked[0]?.emitMessage({
        type: 'shell-notice',
        ptyId: 'pty-1',
        notice: 'chosen-shell-unavailable',
        chosenShell,
      });
    }

    expect(h.sent.filter((s) => s.channel === 'ok:pty:notice')).toEqual([]);
    expect(h.warns.length).toBeGreaterThan(0);
  });

  test('drops a shell notice when the addressed WebContents is already destroyed', () => {
    const sendNotice = vi.fn((wc: SendableWebContents) => {
      if (wc.isDestroyed?.()) throw new Error('send on destroyed WebContents');
    });
    const h = makeManager({ sendNotice });
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    wc.destroyed = true;

    expect(() =>
      h.forked[0]?.emitMessage({
        type: 'shell-notice',
        ptyId: 'pty-1',
        notice: 'support-file-degraded',
        reason: 'write-failed',
      }),
    ).not.toThrow();
    expect(sendNotice).not.toHaveBeenCalled();
  });

  test('a second create for the same window reuses the host with a fresh ptyId', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    const r2 = createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 100,
      rows: 30,
    });
    expect(r2).toEqual({ ok: true, ptyId: 'pty-2', folder: BRAIN });
    expect(h.forked).toHaveLength(1);
    expect(h.forked[0]?.posted).toContainEqual({
      type: 'create',
      ptyId: 'pty-2',
      cwd: BRAIN,
      cols: 100,
      rows: 30,
    });
  });

  test('separate windows each fork their own host', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 2,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.forked).toHaveLength(2);
    expect(h.forkedWindowIds).toEqual([1, 2]);
  });
});

describe('createTerminalManager — addressing', () => {
  function setup() {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    return h;
  }

  test('routes input/resize/kill to the host for the live ptyId', () => {
    const h = setup();
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'ls -la\r' });
    h.mgr.resize({ windowId: 1, ptyId: 'pty-1', cols: 120, rows: 40 });
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    const posted = h.forked[0]?.posted ?? [];
    expect(posted).toContainEqual({ type: 'input', ptyId: 'pty-1', data: 'ls -la\r' });
    expect(posted).toContainEqual({ type: 'resize', ptyId: 'pty-1', cols: 120, rows: 40 });
    expect(posted).toContainEqual({ type: 'kill', ptyId: 'pty-1' });
  });

  test('drops input for a stale ptyId (a superseded renderer cannot drive the live shell)', () => {
    const h = setup();
    const before = h.forked[0]?.posted.length ?? 0;
    h.mgr.input({ windowId: 1, ptyId: 'pty-OLD', data: 'rm -rf /\r' });
    expect(h.forked[0]?.posted.length).toBe(before);
  });

  test('drops input for an unknown window', () => {
    const h = setup();
    const before = h.forked[0]?.posted.length ?? 0;
    h.mgr.input({ windowId: 999, ptyId: 'pty-1', data: 'x' });
    expect(h.forked[0]?.posted.length).toBe(before);
  });
});

describe('createTerminalManager — coalescing + UTF-8 integrity', () => {
  test('batches multiple host reads into one push on the timer tick', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'a' });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'b' });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'c' });
    expect(h.dataPayloads()).toEqual([]);
    h.runTimers();
    expect(h.dataPayloads()).toEqual(['abc']);
  });

  test('concatenating whole reads preserves multibyte UTF-8 across the coalesce boundary', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: '日本' });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: '語 €' });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: ' 🚀' });
    h.runTimers();
    expect(h.dataPayloads()).toEqual(['日本語 € 🚀']);
  });

  test('drops host data tagged with a superseded ptyId', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-OLD', data: 'ghost' });
    h.runTimers();
    expect(h.dataPayloads()).toEqual([]);
  });
});

describe('createTerminalManager — exit + crash surfacing', () => {
  test('flushes buffered output before the exit state, then clears the pty', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'goodbye' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.sent.map((s) => s.channel)).toEqual(['ok:pty:data', 'ok:pty:exit']);
    expect(h.exits()[0]).toEqual({ ptyId: 'pty-1', exitCode: 0, signal: null });
    const before = h.forked[0]?.posted.length ?? 0;
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'x' });
    expect(h.forked[0]?.posted.length).toBe(before);
  });

  test('passes a crash signal through on the exit payload', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: 9 });
    expect(h.exits()[0]).toEqual({ ptyId: 'pty-1', exitCode: 0, signal: 9 });
  });

  test('normalizes the node-pty undefined exitCode race before renderer delivery', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'exit',
      ptyId: 'pty-1',
      exitCode: undefined,
      signal: null,
    });

    expect(h.exits()[0]).toEqual({ ptyId: 'pty-1', exitCode: -1, signal: null });
  });

  test('records a session-exit log line for a session that never produced output', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: undefined, signal: null });

    const line = h.warns.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.ptyId).toBe('pty-1');
    expect(line?.exitCode).toBeNull();
    expect(line?.signal).toBeNull();
    expect(line?.killRequested).toBe(false);
    expect(line?.sawOutput).toBe(false);
  });

  test('warns when a spawned shell produces nothing and exits cleanly without a kill', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });

    const line = h.warns.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.sawOutput).toBe(false);
    expect(line?.exitCode).toBe(0);
    expect(line?.signal).toBeNull();
    expect(line?.killRequested).toBe(false);
    expect(h.infos.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
  });

  test('routes a shell that produced output and exited non-zero without a signal to info', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'boom\r\n' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 127, signal: null });

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.exitCode).toBe(127);
    expect(line?.sawOutput).toBe(true);
  });

  test('explains a reservation cancelled before the shell was ever spawned', () => {
    const h = makeManager();
    const created = h.mgr.create({
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(created.ok).toBe(true);

    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.reason).toBe('cancelled-before-spawn');
    expect(line?.ptyId).toBe('pty-1');
    expect(line?.killRequested).toBe(true);
    expect(line?.sawOutput).toBe(false);
    expect(line?.uptimeMs).toBeNull();
  });

  test('routes a killed session that produced output to info, not warn', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'hello' });
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.reason).toBe('shell-exit');
    expect(line?.killRequested).toBe(true);
    expect(line?.sawOutput).toBe(true);
  });

  test('routes a shell killed before it ever printed anything to info', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.reason).toBe('shell-exit');
    expect(line?.killRequested).toBe(true);
    expect(line?.sawOutput).toBe(false);
  });

  test('routes a shell that exited on its own after producing output to info', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'hello' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    expect(h.infos.find((w) => w.event === 'terminal-manager-session-exit')).toBeDefined();
  });

  test('warns when a shell that was not killed dies on a signal', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'hello' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: 9 });

    const line = h.warns.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.signal).toBe(9);
    expect(h.infos.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
  });

  test('measures uptime from the spawn, not from the reservation that preceded it', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      const h = makeManager();
      now.mockReturnValue(1_000);
      const created = h.mgr.create({
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });
      expect(created.ok).toBe(true);
      now.mockReturnValue(6_000);
      expect(
        h.mgr.adoptSession({
          windowId: 1,
          start: true,
          ptyId: 'pty-1',
          webContents: makeWebContents(),
        }).ok,
      ).toBe(true);
      now.mockReturnValue(6_250);
      h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 1, signal: null });

      const line = h.warns.find((w) => w.event === 'terminal-manager-session-exit');
      expect(line).toBeDefined();
      expect(line?.uptimeMs).toBe(250);
    } finally {
      now.mockRestore();
    }
  });

  test('explains every live session when the pty host dies under them', () => {
    const h = makeManager();
    for (let i = 0; i < 2; i += 1) {
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });
    }
    h.mgr.kill({ windowId: 1, ptyId: 'pty-2' });
    h.forked[0]?.emitExit(7);

    const lines = [...h.warns, ...h.infos].filter(
      (w) => w.event === 'terminal-manager-session-exit',
    );
    expect(lines.map((w) => w.ptyId).sort()).toEqual(['pty-1', 'pty-2']);
    for (const line of lines) {
      expect(line.reason).toBe('host-exited');
      expect(line.exitCode).toBe(7);
      expect(typeof line.uptimeMs).toBe('number');
    }
    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toHaveLength(1);
    expect(h.warns.find((w) => w.event === 'terminal-manager-session-exit')?.ptyId).toBe('pty-1');
  });

  test('explains a live session that a closing window takes down with it', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'hello' });

    h.mgr.killForWindow(1);

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.reason).toBe('window-closed');
    expect(line?.ptyId).toBe('pty-1');
    expect(line?.sawOutput).toBe(true);
    expect(line?.killRequested).toBe(false);
  });

  test('explains a live session that an app shutdown takes down with it', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'hello' });

    h.mgr.killAll('quit');

    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line).toBeDefined();
    expect(line?.reason).toBe('app-shutdown');
    expect(line?.ptyId).toBe('pty-1');
    expect(line?.sawOutput).toBe(true);
    expect(line?.killRequested).toBe(false);
  });

  test('a window reaped during app shutdown is logged app-shutdown, not window-closed', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.noteAppShutdown('quit');
    h.mgr.killForWindow(1);

    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('app-shutdown');
  });

  test('a window reaped after a non-quit announcement carries that cause, not a hardcoded quit', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.noteAppShutdown('update-install');
    h.mgr.killForWindow(1);

    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('app-shutdown');
    expect(line?.cause).toBe('update-install');
  });

  test('a window closed while the app keeps running is still logged window-closed', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.killForWindow(1);

    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('window-closed');
  });

  test('a window closed after a cancelled quit withdrew its announcement is logged window-closed', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      cols: 80,
      rows: 24,
    });
    h.mgr.noteAppShutdown('quit');
    h.mgr.withdrawAppShutdown();
    h.mgr.killForWindow(1);

    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('window-closed');
    expect(line?.cause).toBeUndefined();
  });

  test('a host death after real output stays warn even though output was seen', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'hello' });
    h.forked[0]?.emitExit(1);

    const line = h.warns.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('host-exited');
    expect(line?.sawOutput).toBe(true);
    expect(h.infos.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
  });

  test('a killed session whose exit carries a signal still routes to info', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: 9 });

    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.killRequested).toBe(true);
    expect(line?.signal).toBe(9);
    expect(h.warns.filter((w) => w.event === 'terminal-manager-session-exit')).toEqual([]);
  });

  test('a host death that reported no exit code records exitCode null, not a number', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitExit(null);

    const line = h.warns.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('host-exited');
    expect(line?.exitCode).toBeNull();
  });

  test('the exit line carries the shell family the host resolved for that session', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'shell-notice',
      ptyId: 'pty-1',
      notice: 'shell-resolved',
      shellFamily: 'powershell',
    });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });

    const line = [...h.infos, ...h.warns].find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.shellFamily).toBe('powershell');
  });

  test('an app shutdown names its cause, so an update install is not read as a quit', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    void h.mgr.killAll('update-install');

    const line = h.infos.find((w) => w.event === 'terminal-manager-session-exit');
    expect(line?.reason).toBe('app-shutdown');
    expect(line?.cause).toBe('update-install');
  });

  test('maps a host spawn-error to a never-started exit carrying the message', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-1',
      message: 'EMFILE: too many open files',
    });
    expect(h.exits()[0]).toEqual({
      ptyId: 'pty-1',
      error: 'EMFILE: too many open files',
      neverStarted: true,
    });
  });

  test('maps a launch-composition failure to a structured reason, never to prose', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-1',
      launchFailure: 'unsafe-argument',
    });
    expect(h.exits()[0]).toEqual({
      ptyId: 'pty-1',
      launchFailure: 'unsafe-argument',
      neverStarted: true,
    });
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'terminal-manager-spawn-error',
        launchFailure: 'unsafe-argument',
      }),
    );
  });

  test('reports a pty that ended before its shell attached as a start failure, keeping the exit code in the log', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-1',
      shellNeverAttached: true,
      exitCode: 2,
    });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true }]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'terminal-manager-spawn-error',
        ptyId: 'pty-1',
        shellNeverAttached: true,
        exitCode: 2,
      }),
    );
  });

  test.each([
    { failure: 'the shell never attached', reported: { shellNeverAttached: true, exitCode: -1 } },
    { failure: 'the host reports a message', reported: { message: 'EMFILE: too many open files' } },
    { failure: 'the launch could not be composed', reported: { launchFailure: 'unsafe-argument' } },
  ])(
    'logs how long a start took to fail when $failure, so a readiness timeout reads apart from an immediate failure',
    ({ reported }) => {
      const now = vi.spyOn(Date, 'now');
      try {
        const h = makeManager();
        now.mockReturnValue(1_000);
        createStartedTerminal(h.mgr, {
          windowId: 1,
          webContents: makeWebContents(),
          projectRoot: BRAIN,
          scope: null,
          cols: 80,
          rows: 24,
        });
        now.mockReturnValue(6_000);
        h.forked[0]?.emitMessage({ type: 'spawn-error', ptyId: 'pty-1', ...reported });
        expect(h.warns).toContainEqual(
          expect.objectContaining({
            event: 'terminal-manager-spawn-error',
            ...reported,
            elapsedMs: 5_000,
          }),
        );
      } finally {
        now.mockRestore();
      }
    },
  );

  test.each(
    [
      { failure: 'the shell never attached', reported: { shellNeverAttached: true, exitCode: -1 } },
      {
        failure: 'the host reports a message',
        reported: { message: 'EMFILE: too many open files' },
      },
      {
        failure: 'the launch could not be composed',
        reported: { launchFailure: 'unsafe-argument' },
      },
    ].flatMap((row) => [
      { ...row, killRequested: true },
      { ...row, killRequested: false },
    ]),
  )(
    'states killRequested: $killRequested on the start-failure warning when $failure, without booking a shell exit',
    ({ reported, killRequested }) => {
      const recordShellExit = vi.fn();
      const h = makeManager({ recordShellExit });
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });
      if (killRequested) h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
      h.forked[0]?.emitMessage({ type: 'spawn-error', ptyId: 'pty-1', ...reported });
      expect(h.warns).toContainEqual(
        expect.objectContaining({
          event: 'terminal-manager-spawn-error',
          ptyId: 'pty-1',
          ...reported,
          killRequested,
        }),
      );
      expect(h.infos.filter((line) => line.ptyId === 'pty-1')).toEqual([]);
      expect(recordShellExit).not.toHaveBeenCalled();
    },
  );

  test('rejects a spawn-error that carries neither a message nor a known launch reason', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'spawn-error', ptyId: 'pty-1', launchFailure: 'made-up' });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true }]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'pty-host-unexpected-message',
        ptyId: 'pty-1',
        rawType: 'spawn-error',
        reaped: true,
      }),
    );
  });

  test('rejects a spawn-error carrying both a message and a launch reason', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-1',
      message: 'EACCES',
      launchFailure: 'unsafe-argument',
    });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true }]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'pty-host-unexpected-message', reaped: true }),
    );
  });

  test('rejects a spawn-error whose message rides an out-of-vocabulary launch reason', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-1',
      message: 'spawn ENOENT',
      launchFailure: 'made-up',
    });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true }]);
    expect(h.forked[0]?.posted).toContainEqual({ type: 'kill', ptyId: 'pty-1' });
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'pty-host-unexpected-message', reaped: true }),
    );
  });

  test.each([
    { shape: 'also carries a message', extra: { exitCode: -1, message: 'EACCES' } },
    {
      shape: 'also carries a launch reason',
      extra: { exitCode: -1, launchFailure: 'unsafe-argument' },
    },
    { shape: 'carries a non-numeric exit code', extra: { exitCode: '-1' } },
  ])('rejects a never-attached spawn-error that $shape', ({ extra }) => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-1',
      shellNeverAttached: true,
      ...extra,
    });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true }]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'pty-host-unexpected-message',
        ptyId: 'pty-1',
        rawType: 'spawn-error',
        reaped: true,
      }),
    );
  });

  test('a reaped spawn-error drops its session and lands its exit before the best-effort kill post', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    const utility = h.forked[0];
    if (!utility) throw new Error('missing host');
    utility.throwOnPost = new Error('injected post failure');
    try {
      utility.emitMessage({ type: 'spawn-error', ptyId: 'pty-1', launchFailure: 'made-up' });
    } catch (err) {
      if (err !== utility.throwOnPost) throw err;
    }
    expect(utility.attempted).toContainEqual({ type: 'kill', ptyId: 'pty-1' });
    expect(utility.posted).not.toContainEqual({ type: 'kill', ptyId: 'pty-1' });
    expect(h.exits()).toEqual([{ ptyId: 'pty-1', neverStarted: true }]);
    expect(h.mgr.listSessions(1, null)).toEqual([]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'pty-host-unexpected-message',
        ptyId: 'pty-1',
        rawType: 'spawn-error',
        reaped: true,
      }),
    );
  });

  test('a rejected data message leaves the session running', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 42 });
    expect(h.exits()).toEqual([]);
    expect(h.mgr.listSessions(1, null).map((s) => s.ptyId)).toEqual(['pty-1']);
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'pty-host-unexpected-message',
        rawType: 'data',
        reaped: false,
      }),
    );
  });

  test('a rejected spawn-error for an unknown session pushes no exit', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({
      type: 'spawn-error',
      ptyId: 'pty-absent',
      launchFailure: 'made-up',
    });
    expect(h.exits()).toEqual([]);
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'kill', ptyId: 'pty-absent' });
    expect(h.warns).toContainEqual(
      expect.objectContaining({
        event: 'pty-host-unexpected-message',
        ptyId: 'pty-absent',
        reaped: false,
      }),
    );
  });

  test('surfaces a utilityProcess crash as an exit and drops the dead host', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitExit(1);
    expect(h.exits()[0]).toEqual({
      ptyId: 'pty-1',
      exitCode: 1,
      signal: null,
      hostExited: true,
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.forked).toHaveLength(2);
  });

  test('flushes a session buffered output before its exit on a host crash', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'last gasp' });
    h.forked[0]?.emitExit(1);
    expect(h.sent.map((s) => s.channel)).toEqual(['ok:pty:data', 'ok:pty:exit']);
    expect(h.dataPayloads()).toEqual(['last gasp']);
  });

  test('ignores a malformed host message without crashing or sending', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(() => {
      h.forked[0]?.emitMessage({ type: 'bogus' });
      h.forked[0]?.emitMessage(null);
      h.forked[0]?.emitMessage('not an object');
      h.forked[0]?.emitMessage({ ptyId: 'pty-1' });
    }).not.toThrow();
    h.runTimers();
    expect(h.sent).toEqual([]);
    expect(h.warns.length).toBeGreaterThan(0);
  });
});

describe('createTerminalManager — backpressure', () => {
  test('pauses the host when in-flight bytes cross the high-water mark', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    expect(h.forked[0]?.posted).toContainEqual({ type: 'pause', ptyId: 'pty-1' });
  });

  test('resumes only once drain acks bring in-flight back under the low-water mark', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    h.mgr.drain({ windowId: 1, ptyId: 'pty-1', bytes: 130 });
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'resume', ptyId: 'pty-1' });
    h.mgr.drain({ windowId: 1, ptyId: 'pty-1', bytes: 5 });
    expect(h.forked[0]?.posted).toContainEqual({ type: 'resume', ptyId: 'pty-1' });
  });

  test('does not resume a host that was never paused', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(10) });
    h.runTimers();
    h.mgr.drain({ windowId: 1, ptyId: 'pty-1', bytes: 10 });
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'resume', ptyId: 'pty-1' });
  });

  test('a kill lifts the pause it can no longer drain, before it posts the kill', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    expect(h.forked[0]?.posted).toContainEqual({ type: 'pause', ptyId: 'pty-1' });

    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });

    const posted = h.forked[0]?.posted ?? [];
    const resumedAt = posted.findIndex((m) => m.type === 'resume' && m.ptyId === 'pty-1');
    const killedAt = posted.findIndex((m) => m.type === 'kill' && m.ptyId === 'pty-1');
    expect(resumedAt).toBeGreaterThanOrEqual(0);
    expect(killedAt).toBeGreaterThan(resumedAt);
  });

  test('post-kill output does not re-arm the pause the kill just lifted', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });

    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'y'.repeat(150) });
    h.runTimers();

    expect(h.dataPayloads()).toEqual(['x'.repeat(150), 'y'.repeat(150)]);
    expect(
      (h.forked[0]?.posted ?? []).filter((m) => m.type === 'pause' && m.ptyId === 'pty-1'),
    ).toHaveLength(1);
  });

  test('a kill on an unpaused session posts no resume', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(10) });
    h.runTimers();

    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });

    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'resume', ptyId: 'pty-1' });
    expect(h.forked[0]?.posted).toContainEqual({ type: 'kill', ptyId: 'pty-1' });
  });

  test('drain for a stale ptyId is ignored', () => {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20 });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    h.mgr.drain({ windowId: 1, ptyId: 'pty-OLD', bytes: 200 });
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'resume', ptyId: 'pty-1' });
  });
});

describe('createTerminalManager — destroyed-window guard', () => {
  test('skips data + exit pushes once the window is destroyed', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    wc.destroyed = true;
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'late' });
    h.runTimers();
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.sent).toEqual([]);
  });

  test('a dead page does not spin the flush timer: a tick that delivered nothing stays disarmed', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    wc.destroyed = true;
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'a' });
    h.runTimers();
    expect(h.liveTimerCount()).toBe(0);
    expect(h.dataPayloads()).toEqual([]);
  });
});

describe('createTerminalManager output relay phase trace', () => {
  test('records data addressed to a session main no longer holds', () => {
    const trace = tracedRecords();
    const h = makeManager({ phaseTrace: trace.phaseTrace });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-gone', data: 'late' });
    h.runTimers();

    expect(h.dataPayloads()).toEqual([]);
    expect(trace.stable()).toEqual([
      mainPhase('utility-data-received', 'point', {
        windowId: 1,
        ptyId: 'pty-gone',
        currentSession: false,
      }),
    ]);
  });

  test('records the first receipt and the first relay of a session once across later flushes', () => {
    const trace = tracedRecords();
    const h = makeManager({ phaseTrace: trace.phaseTrace });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'first' });
    h.runTimers();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'second' });
    h.runTimers();

    expect(h.dataPayloads()).toEqual(['first', 'second']);
    expect(trace.stable()).toEqual([
      mainPhase('utility-data-received', 'point', {
        windowId: 1,
        ptyId: 'pty-1',
        currentSession: true,
      }),
      mainPhase('main-data-relay', 'begin', { windowId: 1, ptyId: 'pty-1' }),
      mainPhase('main-data-relay', 'end', { windowId: 1, ptyId: 'pty-1', ok: true }),
    ]);
  });

  test('records a relay skipped for a destroyed window once, and never as an attempted send', () => {
    const trace = tracedRecords();
    const h = makeManager({ phaseTrace: trace.phaseTrace });
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    wc.destroyed = true;

    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'first' });
    h.runTimers();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'second' });
    h.runTimers();

    expect(h.sent).toEqual([]);
    expect(trace.stable()).toEqual([
      mainPhase('utility-data-received', 'point', {
        windowId: 1,
        ptyId: 'pty-1',
        currentSession: true,
      }),
      mainPhase('main-data-relay-skipped', 'point', { windowId: 1, ptyId: 'pty-1' }),
    ]);
  });

  test('records a send that threw as a relay that did not return, and lets the throw propagate', () => {
    const trace = tracedRecords();
    const h = makeManager({
      phaseTrace: trace.phaseTrace,
      sendData: () => {
        throw new TypeError('webContents has no main frame to send to');
      },
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'first' });

    expect(() => h.runTimers()).toThrow(TypeError);
    expect(trace.stable()).toEqual([
      mainPhase('utility-data-received', 'point', {
        windowId: 1,
        ptyId: 'pty-1',
        currentSession: true,
      }),
      mainPhase('main-data-relay', 'begin', { windowId: 1, ptyId: 'pty-1' }),
      mainPhase('main-data-relay', 'end', { windowId: 1, ptyId: 'pty-1', ok: false }),
    ]);
  });
});

describe('createTerminalManager — lifecycle reap', () => {
  test('killForWindow requests shutdown, then force-kills at the deadline', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    const utility = h.forked[0];
    h.mgr.killForWindow(1);
    expect(utility?.posted.at(-1)).toEqual({ type: 'shutdown' });
    expect(utility?.killed).toBe(0);
    expect(h.timerDelays.at(-1)).toBe(2000);
    h.runTimers();
    expect(utility?.killed).toBe(1);
    expect(h.warns).toContainEqual({ event: 'terminal-manager-shutdown-deadline' });
    utility?.emitExit(0);
    expect(h.exits()).toEqual([]);
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.forked).toHaveLength(2);
  });

  test('a cooperative host exit cancels the force-kill deadline', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    const utility = h.forked[0];
    h.mgr.killForWindow(1);
    utility?.emitExit(0);
    h.runTimers();

    expect(utility?.posted.at(-1)).toEqual({ type: 'shutdown' });
    expect(utility?.killed).toBe(0);
  });

  test("a shell's folder and foreground state reported while its host shuts down are recorded with its tab once the host exits", () => {
    const recorded: unknown[] = [];
    const h = makeManager({ onShutdownSessions: (sessions) => recorded.push(sessions) });
    const docs = startedPtyId(
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: terminalScope('brain:a'),
        cols: 80,
        rows: 24,
      }),
    );
    const unnamed = startedPtyId(
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: terminalScope('brain:a'),
        cols: 80,
        rows: 24,
      }),
    );
    h.mgr.setSessionMeta({ windowId: 1, ptyId: docs, ordinal: 2 });
    const utility = h.forked[0];

    h.mgr.killForWindow(1);
    utility?.emitMessage({
      type: 'shutdown-state',
      ptyId: docs,
      cwd: `${BRAIN}/docs`,
      programRunning: false,
    });
    utility?.emitMessage({ type: 'shutdown-state', ptyId: unnamed, cwd: `${BRAIN}/unnamed` });
    utility?.emitMessage({ type: 'shutdown-state', ptyId: docs, cwd: 7 });
    expect(recorded).toEqual([]);

    utility?.emitExit(0);
    expect(recorded).toEqual([
      [
        {
          windowId: 1,
          scope: 'brain:a',
          ordinal: 2,
          cwd: `${BRAIN}/docs`,
          programRunning: false,
        },
      ],
    ]);
    h.runTimers();
    expect(recorded).toHaveLength(1);
  });

  test('killAll settles only after the working folders it was told about are recorded', async () => {
    const recorded: unknown[] = [];
    const h = makeManager({ onShutdownSessions: (sessions) => recorded.push(sessions) });
    const ptyId = startedPtyId(
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: terminalScope('brain:a'),
        cols: 80,
        rows: 24,
      }),
    );
    h.mgr.setSessionMeta({ windowId: 1, ptyId, ordinal: 1 });
    const utility = h.forked[0];
    let settled = false;
    const quit = h.mgr.killAll('quit').then(() => {
      settled = true;
      return recorded.length;
    });
    utility?.emitMessage({ type: 'shutdown-state', ptyId, cwd: '/tmp' });
    await Promise.resolve();
    expect(settled).toBe(false);
    utility?.emitExit(0);
    expect(await quit).toBe(1);
  });

  test('a shell started in a requested folder, and its launch identity, are listed for a reloaded window', () => {
    const h = makeManager();
    const ptyId = startedPtyId(
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
        cwd: `${BRAIN}/docs`,
      }),
    );
    expect(h.forked[0]?.posted.find((m) => m.type === 'create')).toMatchObject({
      cwd: `${BRAIN}/docs`,
    });
    h.mgr.setSessionMeta({ windowId: 1, ptyId, launch: { kind: 'cli', cli: 'claude' } });
    expect(h.mgr.listSessions(1, null)).toEqual([
      {
        ptyId,
        customLabel: null,
        ordinal: null,
        folder: BRAIN,
        cwd: `${BRAIN}/docs`,
        launch: { kind: 'cli', cli: 'claude' },
      },
    ]);
    h.mgr.setSessionMeta({ windowId: 1, ptyId, launch: null });
    expect(h.mgr.listSessions(1, null)[0]).not.toHaveProperty('launch');
  });

  test('a shell started outside any brain folder starts where it was asked and reports no brain folder', () => {
    const h = makeManager();
    const result = createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      ...terminalCreateFolders({ kind: 'home', folder: HOME }, undefined),
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(result).toEqual({ ok: true, ptyId: 'pty-1', folder: null });
    expect(h.forked[0]?.posted.find((m) => m.type === 'create')).toMatchObject({ cwd: HOME });
    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-1', customLabel: null, ordinal: null, folder: null, cwd: HOME },
    ]);
  });

  test('a saved working folder that no longer exists starts the shell in the home directory when the terminal root is the home directory', async () => {
    const h = makeManager();
    const missing = join(tmpdir(), `ok-missing-terminal-folder-${randomUUID()}`);
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      ...terminalCreateFolders(
        { kind: 'home', folder: HOME },
        await resolveTerminalSpawnCwd(missing, { home: HOME }),
      ),
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.forked[0]?.posted.find((m) => m.type === 'create')).toMatchObject({ cwd: HOME });
  });

  test('a shell started in a brain folder lists that folder whether or not a working folder was asked for', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      ...terminalCreateFolders({ kind: 'brain-folder', folder: BRAIN }, undefined),
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      ...terminalCreateFolders({ kind: 'brain-folder', folder: BRAIN }, `${BRAIN}/docs`),
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.forked[0]?.posted.filter((m) => m.type === 'create')).toMatchObject([
      { cwd: BRAIN },
      { cwd: `${BRAIN}/docs` },
    ]);
    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-1', customLabel: null, ordinal: null, folder: BRAIN },
      { ptyId: 'pty-2', customLabel: null, ordinal: null, folder: BRAIN, cwd: `${BRAIN}/docs` },
    ]);
  });

  test('a pending offer to run a restored launch again is listed for a reloaded window until the launch is forgotten', () => {
    const h = makeManager();
    const ptyId = startedPtyId(
      createStartedTerminal(h.mgr, {
        windowId: 1,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      }),
    );
    h.mgr.setSessionMeta({
      windowId: 1,
      ptyId,
      launch: { kind: 'cli', cli: 'claude' },
      rerunOffered: true,
    });
    expect(h.mgr.listSessions(1, null)[0]).toMatchObject({
      launch: { kind: 'cli', cli: 'claude' },
      rerunOffered: true,
    });
    h.mgr.setSessionMeta({ windowId: 1, ptyId, launch: null });
    expect(h.mgr.listSessions(1, null)[0]).not.toHaveProperty('rerunOffered');
  });

  test('killForWindow on an unknown window is a no-op', () => {
    const h = makeManager();
    expect(() => h.mgr.killForWindow(42)).not.toThrow();
  });

  test('killAll reaps every window host', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 2,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.killAll('quit');
    expect(h.forked[0]?.posted.at(-1)).toEqual({ type: 'shutdown' });
    expect(h.forked[1]?.posted.at(-1)).toEqual({ type: 'shutdown' });
    expect(h.forked[0]?.killed).toBe(0);
    expect(h.forked[1]?.killed).toBe(0);
    h.runTimers();
    expect(h.forked[0]?.killed).toBe(1);
    expect(h.forked[1]?.killed).toBe(1);
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.forked).toHaveLength(3);
  });

  test('the killAll promise stays pending until the host exit arrives', async () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    let settled = false;
    const quit = h.mgr.killAll('quit').then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    h.forked[0]?.emitExit(0);
    await quit;
    expect(settled).toBe(true);
  });

  test('the killAll promise settles at the deadline when the host never exits', async () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    let settled = false;
    const quit = h.mgr.killAll('quit').then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    h.runTimers();
    await quit;
    expect(settled).toBe(true);
    expect(h.forked[0]?.killed).toBe(1);
  });

  test('killAll completes the reap even when one host throws on kill (no orphans)', () => {
    const forked: ThrowingUtility[] = [];
    const timers: Array<() => void> = [];
    let idn = 0;
    const mgr = createTerminalManager({
      forkPtyHost: () => {
        const u = new ThrowingUtility(forked.length === 0);
        forked.push(u);
        return u as unknown as PtyUtilityLike;
      },
      sendData: () => {},
      sendExit: () => {},
      newPtyId: () => `pty-${++idn}`,
      setTimer: (cb) => {
        timers.push(cb);
        return timers.length - 1;
      },
      clearTimer: () => {},
    });
    for (const windowId of [1, 2, 3]) {
      createStartedTerminal(mgr, {
        windowId,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });
    }

    expect(() => mgr.killAll('quit')).not.toThrow();
    for (const timer of timers) expect(() => timer()).not.toThrow();
    expect(forked.map((u) => u.killAttempts)).toEqual([1, 1, 1]);
  });

  test('a shutdown-send failure is surfaced even when it carries a kill-shaped code', () => {
    const h = makeManager();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    const utility = h.forked[0];
    if (utility) utility.throwOnPost = Object.assign(new Error('post failed'), { code: 'ESRCH' });

    h.mgr.killForWindow(1);

    expect(h.warns).toContainEqual({
      event: 'terminal-manager-shutdown-send-failed',
      code: 'ESRCH',
    });
    expect(utility?.killed).toBe(1);
    expect(h.liveTimerCount()).toBe(0);
  });

  test('killForWindow swallows a throwing kill instead of crashing the reap', () => {
    const forked: ThrowingUtility[] = [];
    const timers: Array<() => void> = [];
    let idn = 0;
    const mgr = createTerminalManager({
      forkPtyHost: () => {
        const u = new ThrowingUtility(true);
        forked.push(u);
        return u as unknown as PtyUtilityLike;
      },
      sendData: () => {},
      sendExit: () => {},
      newPtyId: () => `pty-${++idn}`,
      setTimer: (cb) => {
        timers.push(cb);
        return timers.length - 1;
      },
      clearTimer: () => {},
    });
    createStartedTerminal(mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(() => mgr.killForWindow(1)).not.toThrow();
    expect(() => timers.at(-1)?.()).not.toThrow();
    expect(forked[0]?.killAttempts).toBe(1);
  });
});

class ThrowingUtility {
  killAttempts = 0;
  constructor(private readonly throwsOnKill: boolean) {}
  postMessage(): void {}
  on(): void {}
  kill(): boolean {
    this.killAttempts += 1;
    if (this.throwsOnKill) throw new Error('host already gone');
    return true;
  }
}

describe('createTerminalManager — telemetry', () => {
  function makeTelemetryManager() {
    const shellExits: Array<{ crashed: boolean }> = [];
    const sessions: true[] = [];
    const concurrent: Array<{ count: number }> = [];
    const h = makeManager({
      recordShellExit: (info) => shellExits.push(info),
      recordTerminalSession: () => sessions.push(true),
      recordConcurrentSessions: (info) => concurrent.push(info),
    });
    const start = (windowId: number): void => {
      createStartedTerminal(h.mgr, {
        windowId,
        webContents: makeWebContents(),
        projectRoot: BRAIN,
        scope: null,
        cols: 80,
        rows: 24,
      });
    };
    return { ...h, shellExits, sessions, concurrent, start };
  }

  test('a clean shell exit emits a non-crash shell-exit; no session without a command', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.shellExits).toEqual([{ crashed: false }]);
    expect(h.sessions).toEqual([]);
  });

  test('a session with at least one command emits one terminal-session on exit', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'ls -la\r' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.sessions).toHaveLength(1);
    expect(h.shellExits).toEqual([{ crashed: false }]);
  });

  test('keystrokes without a line terminator do not count as a command', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'ls' });
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: ' -la' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.sessions).toEqual([]);
  });

  test('a newline-terminated input also counts as a command', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'pwd\n' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.sessions).toHaveLength(1);
  });

  test('a start that never reaches the host is not counted as a crashed shell', () => {
    const h = makeTelemetryManager();
    const wc = makeWebContents();
    const created = h.mgr.create({
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(created.ok).toBe(true);
    const utility = h.forked[0];
    if (!utility) throw new Error('missing host');
    utility.throwOnPost = new Error('host gone');
    expect(
      h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-1', webContents: wc, start: true }),
    ).toEqual({ ok: false, reason: 'host-unavailable' });
    expect(h.shellExits).toEqual([]);
  });

  test('the concurrency count reports live shells only, never outstanding reservations', () => {
    const h = makeTelemetryManager();
    const wc = makeWebContents();
    h.start(1);
    h.mgr.create({ windowId: 1, webContents: wc, projectRoot: BRAIN, cols: 80, rows: 24 });
    h.mgr.create({ windowId: 1, webContents: wc, projectRoot: BRAIN, cols: 80, rows: 24 });
    expect(
      h.mgr.adoptSession({ windowId: 1, ptyId: 'pty-2', webContents: wc, start: true }).ok,
    ).toBe(true);
    expect(h.concurrent).toEqual([{ count: 1 }, { count: 2 }]);
  });

  test('the concurrency count drops a killed shell at the kill, not at its exit', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(1);
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    h.start(1);
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    h.start(1);
    expect(h.concurrent.map((c) => c.count)).toEqual([1, 2, 2, 3]);
  });

  test('a host death books a shell the window had already closed as a clean exit', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(1);
    h.mgr.kill({ windowId: 1, ptyId: 'pty-1' });
    h.forked[0]?.emitExit(1);
    expect(h.shellExits).toEqual([{ crashed: false }, { crashed: true }]);
  });

  test('a spawn-error books no shell exit at all — the shell never ran', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.forked[0]?.emitMessage({ type: 'spawn-error', ptyId: 'pty-1', message: 'EMFILE' });
    expect(h.shellExits).toEqual([]);
    expect(h.sessions).toEqual([]);
    expect(h.warns).toContainEqual(
      expect.objectContaining({ event: 'terminal-manager-spawn-error', message: 'EMFILE' }),
    );
  });

  test('a host crash emits a crashed shell-exit and counts the session if a command ran', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'npm test\r' });
    h.forked[0]?.emitExit(1);
    expect(h.shellExits).toEqual([{ crashed: true }]);
    expect(h.sessions).toHaveLength(1);
  });

  test('a window-close reap counts the session but emits no shell-exit', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'git status\r' });
    h.mgr.killForWindow(1);
    expect(h.sessions).toHaveLength(1);
    expect(h.shellExits).toEqual([]);
  });

  test('a window-close reap with no command run emits neither signal', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.killForWindow(1);
    expect(h.sessions).toEqual([]);
    expect(h.shellExits).toEqual([]);
  });

  test('killAll counts only the windows that ran a command', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(2);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'build\r' });
    h.mgr.killAll('quit');
    expect(h.sessions).toHaveLength(1);
    expect(h.shellExits).toEqual([]);
  });

  test('each PTY lifecycle is one session: a post-restart shell with no command is not counted', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'first\r' });
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    h.start(1);
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-2', exitCode: 0, signal: null });
    expect(h.sessions).toHaveLength(1);
    expect(h.shellExits).toEqual([{ crashed: false }, { crashed: false }]);
  });

  test('a window-close reap counts every concurrent session that ran a command', () => {
    const h = makeTelemetryManager();
    h.start(1);
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'a\r' });
    h.mgr.input({ windowId: 1, ptyId: 'pty-2', data: 'b\r' });
    h.mgr.killForWindow(1);
    expect(h.sessions).toHaveLength(2);
    expect(h.shellExits).toEqual([]);
  });

  test('a host crash emits a crashed shell-exit per session and counts only the ones that ran a command', () => {
    const h = makeTelemetryManager();
    h.start(1);
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'a\r' });
    h.forked[0]?.emitExit(1);
    expect(h.shellExits).toEqual([{ crashed: true }, { crashed: true }]);
    expect(h.sessions).toHaveLength(1);
  });

  test('each started shell emits the concurrency signal with the window’s live session count', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(1);
    expect(h.concurrent.map((c) => c.count)).toEqual([1, 2]);
  });

  test('a reservation that never started emits no concurrency signal', () => {
    const h = makeTelemetryManager();
    h.mgr.create({
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.concurrent).toEqual([]);
  });

  test('a host crash books no crashed shell-exit for a session that never spawned', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.create({
      windowId: 1,
      webContents: makeWebContents(),
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.forked[0]?.emitExit(1);
    expect(h.shellExits).toEqual([{ crashed: true }]);
    expect(h.exits().map((e) => e.ptyId)).toEqual(['pty-1', 'pty-2']);
  });

  test('concurrency is counted per window independently', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(1);
    h.start(2);
    expect(h.concurrent.map((c) => c.count)).toEqual([1, 2, 1]);
  });

  test('a create reaching a concurrency level again after an exit re-emits that level', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(1);
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    h.start(1);
    expect(h.concurrent.map((c) => c.count)).toEqual([1, 2, 2]);
  });

  test('a session exit does not emit a concurrency signal (it marks concurrency reached on open)', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.start(1);
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    h.mgr.killForWindow(1);
    expect(h.concurrent.map((c) => c.count)).toEqual([1, 2]);
  });

  test('the concurrency signal carries only the bounded count — command input never leaks into it', () => {
    const h = makeTelemetryManager();
    h.start(1);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'secret --token=abc\r' });
    h.start(1);
    expect(h.concurrent.every((c) => Object.keys(c).join(',') === 'count')).toBe(true);
    expect(h.concurrent.map((c) => c.count)).toEqual([1, 2]);
  });
});

describe('createTerminalManager — concurrent sessions', () => {
  function twoSessions(over?: Partial<TerminalManagerDeps>) {
    const h = makeManager({ highWaterBytes: 100, lowWaterBytes: 20, ...over });
    const wc = makeWebContents();
    const a = createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    const b = createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    return { h, a, b };
  }
  const dataFor = (h: ReturnType<typeof makeManager>, ptyId: string): string[] =>
    h.sent
      .filter((s) => s.channel === 'ok:pty:data' && s.payload.ptyId === ptyId)
      .map((s) => s.payload.data as string);

  test('a second create adds a session over the same host without killing the first', () => {
    const { h, a, b } = twoSessions();
    expect(a).toEqual({ ok: true, ptyId: 'pty-1', folder: BRAIN });
    expect(b).toEqual({ ok: true, ptyId: 'pty-2', folder: BRAIN });
    expect(h.forked).toHaveLength(1);
    const posted = h.forked[0]?.posted ?? [];
    expect(posted).toContainEqual({
      type: 'create',
      ptyId: 'pty-1',
      cwd: BRAIN,
      cols: 80,
      rows: 24,
    });
    expect(posted).toContainEqual({
      type: 'create',
      ptyId: 'pty-2',
      cwd: BRAIN,
      cols: 80,
      rows: 24,
    });
    expect(posted.filter((m) => m.type === 'kill')).toEqual([]);
  });

  test('input routes to the addressed session only', () => {
    const { h } = twoSessions();
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'in-A\r' });
    h.mgr.input({ windowId: 1, ptyId: 'pty-2', data: 'in-B\r' });
    const posted = h.forked[0]?.posted ?? [];
    expect(posted).toContainEqual({ type: 'input', ptyId: 'pty-1', data: 'in-A\r' });
    expect(posted).toContainEqual({ type: 'input', ptyId: 'pty-2', data: 'in-B\r' });
  });

  test("each session's output renders only in its own tab", () => {
    const { h } = twoSessions();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'alpha' });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-2', data: 'beta' });
    h.runTimers();
    expect(dataFor(h, 'pty-1')).toEqual(['alpha']);
    expect(dataFor(h, 'pty-2')).toEqual(['beta']);
  });

  test('a flood in one session pauses only that session; the other keeps flushing', () => {
    const { h } = twoSessions();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-2', data: 'y'.repeat(10) });
    h.runTimers();
    const posted = h.forked[0]?.posted ?? [];
    expect(posted).toContainEqual({ type: 'pause', ptyId: 'pty-1' });
    expect(posted).not.toContainEqual({ type: 'pause', ptyId: 'pty-2' });
    expect(dataFor(h, 'pty-2')).toEqual(['y'.repeat(10)]);
  });

  test('drain resumes only the session that fell below the low-water mark', () => {
    const { h } = twoSessions();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-2', data: 'y'.repeat(150) });
    h.runTimers();
    expect(h.forked[0]?.posted).toContainEqual({ type: 'pause', ptyId: 'pty-1' });
    expect(h.forked[0]?.posted).toContainEqual({ type: 'pause', ptyId: 'pty-2' });
    h.mgr.drain({ windowId: 1, ptyId: 'pty-1', bytes: 140 });
    expect(h.forked[0]?.posted).toContainEqual({ type: 'resume', ptyId: 'pty-1' });
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'resume', ptyId: 'pty-2' });
  });

  test('a paused session never leaks its pause latch to a sibling', () => {
    const { h } = twoSessions();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    h.mgr.drain({ windowId: 1, ptyId: 'pty-2', bytes: 5 });
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'resume', ptyId: 'pty-2' });
  });

  test('an exit in one session leaves the other running', () => {
    const { h } = twoSessions();
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-1', exitCode: 0, signal: null });
    expect(h.exits()).toContainEqual({ ptyId: 'pty-1', exitCode: 0, signal: null });
    const before = h.forked[0]?.posted.length ?? 0;
    h.mgr.input({ windowId: 1, ptyId: 'pty-2', data: 'alive\r' });
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'ghost\r' });
    expect(h.forked[0]?.posted.length).toBe(before + 1);
    expect(h.forked[0]?.posted).toContainEqual({ type: 'input', ptyId: 'pty-2', data: 'alive\r' });
  });

  test("one session's flood and pause do not disturb a sibling's exit accounting", () => {
    const { h } = twoSessions();
    h.forked[0]?.emitMessage({ type: 'data', ptyId: 'pty-1', data: 'x'.repeat(150) });
    h.runTimers();
    h.forked[0]?.emitMessage({ type: 'exit', ptyId: 'pty-2', exitCode: 0, signal: null });
    expect(h.exits()).toContainEqual({ ptyId: 'pty-2', exitCode: 0, signal: null });
    h.mgr.drain({ windowId: 1, ptyId: 'pty-1', bytes: 150 });
    expect(h.forked[0]?.posted).toContainEqual({ type: 'resume', ptyId: 'pty-1' });
  });

  test('a host crash surfaces an exit on every live session in the window', () => {
    const { h } = twoSessions();
    h.forked[0]?.emitExit(7);
    expect(h.exits()).toContainEqual({
      ptyId: 'pty-1',
      exitCode: 7,
      signal: null,
      hostExited: true,
    });
    expect(h.exits()).toContainEqual({
      ptyId: 'pty-2',
      exitCode: 7,
      signal: null,
      hostExited: true,
    });
  });

  test('killForWindow reaps a multi-session window with a single host kill', () => {
    const { h } = twoSessions();
    h.mgr.killForWindow(1);
    expect(h.forked).toHaveLength(1);
    expect(h.forked[0]?.posted.at(-1)).toEqual({ type: 'shutdown' });
    h.runTimers();
    expect(h.forked[0]?.killed).toBe(1);
  });
});

describe('clampPtyDimension', () => {
  test('passes a valid in-range integer through', () => {
    expect(clampPtyDimension(80, DEFAULT_PTY_COLS)).toBe(80);
    expect(clampPtyDimension(1, DEFAULT_PTY_ROWS)).toBe(1);
    expect(clampPtyDimension(1000, DEFAULT_PTY_COLS)).toBe(1000);
  });

  test('falls back for NaN, zero, negative, non-integer, and over-range values', () => {
    expect(clampPtyDimension(Number.NaN, DEFAULT_PTY_COLS)).toBe(DEFAULT_PTY_COLS);
    expect(clampPtyDimension(0, DEFAULT_PTY_COLS)).toBe(DEFAULT_PTY_COLS);
    expect(clampPtyDimension(-5, DEFAULT_PTY_ROWS)).toBe(DEFAULT_PTY_ROWS);
    expect(clampPtyDimension(40.5, DEFAULT_PTY_ROWS)).toBe(DEFAULT_PTY_ROWS);
    expect(clampPtyDimension(5_000_000, DEFAULT_PTY_COLS)).toBe(DEFAULT_PTY_COLS);
  });

  test('falls back for non-number inputs (a malformed renderer payload)', () => {
    expect(clampPtyDimension('80', DEFAULT_PTY_COLS)).toBe(DEFAULT_PTY_COLS);
    expect(clampPtyDimension(undefined, DEFAULT_PTY_ROWS)).toBe(DEFAULT_PTY_ROWS);
    expect(clampPtyDimension(null, DEFAULT_PTY_COLS)).toBe(DEFAULT_PTY_COLS);
  });
});

describe('createTerminalManager — reload-survival metadata (label + order)', () => {
  test('listSessions returns creation order with null label/ordinal until set', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-1', customLabel: null, ordinal: null, folder: BRAIN },
      { ptyId: 'pty-2', customLabel: null, ordinal: null, folder: BRAIN },
    ]);
  });

  test('setSessionMeta persists name + ordinal, setSessionOrder reorders, listSessions restores both', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });

    h.mgr.setSessionMeta({ windowId: 1, ptyId: 'pty-1', customLabel: 'alpha', ordinal: 1 });
    h.mgr.setSessionMeta({ windowId: 1, ptyId: 'pty-3', customLabel: 'gamma', ordinal: 3 });
    h.mgr.setSessionOrder({ windowId: 1, orderedPtyIds: ['pty-3', 'pty-1', 'pty-2'] });

    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-3', customLabel: 'gamma', ordinal: 3, folder: BRAIN },
      { ptyId: 'pty-1', customLabel: 'alpha', ordinal: 1, folder: BRAIN },
      { ptyId: 'pty-2', customLabel: null, ordinal: null, folder: BRAIN },
    ]);
  });

  test('setSessionMeta is a partial update — one field never clobbers the other', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.setSessionMeta({ windowId: 1, ptyId: 'pty-1', ordinal: 5 });
    h.mgr.setSessionMeta({ windowId: 1, ptyId: 'pty-1', customLabel: 'renamed' });
    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-1', customLabel: 'renamed', ordinal: 5, folder: BRAIN },
    ]);
    h.mgr.setSessionMeta({ windowId: 1, ptyId: 'pty-1', customLabel: null });
    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-1', customLabel: null, ordinal: 5, folder: BRAIN },
    ]);
  });

  test('a session created after a reorder appends after the reordered block', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.setSessionOrder({ windowId: 1, orderedPtyIds: ['pty-2', 'pty-1'] });
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    expect(h.mgr.listSessions(1, null).map((e) => e.ptyId)).toEqual(['pty-2', 'pty-1', 'pty-3']);
  });

  test('setSessionMeta / setSessionOrder on an unknown window or ptyId is a no-op', () => {
    const h = makeManager();
    const wc = makeWebContents();
    createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
    });
    h.mgr.setSessionMeta({ windowId: 999, ptyId: 'pty-1', customLabel: 'x' });
    h.mgr.setSessionMeta({ windowId: 1, ptyId: 'pty-UNKNOWN', customLabel: 'x' });
    h.mgr.setSessionOrder({ windowId: 999, orderedPtyIds: ['pty-1'] });
    expect(h.mgr.listSessions(1, null)).toEqual([
      { ptyId: 'pty-1', customLabel: null, ordinal: null, folder: BRAIN },
    ]);
  });
});

describe('createTerminalManager — a window lists the sessions of what it shows', () => {
  const BRAIN_A = terminalScope('local/brain-a');
  const BRAIN_B = terminalScope('https://cloud.example.test/b/brain-b');
  const LONE_FILE = terminalScope('/Users/someone/notes/today.md');

  function startIn(
    h: ReturnType<typeof makeManager>,
    wc: FakeWebContents,
    scope: TerminalScope | null,
  ) {
    return createStartedTerminal(h.mgr, {
      windowId: 1,
      webContents: wc,
      projectRoot: BRAIN,
      scope,
      cols: 80,
      rows: 24,
    });
  }

  test('lists only the sessions started while the window showed the same brain or file', () => {
    const h = makeManager();
    const wc = makeWebContents();
    startIn(h, wc, BRAIN_A);
    startIn(h, wc, BRAIN_B);
    startIn(h, wc, BRAIN_A);
    startIn(h, wc, LONE_FILE);
    startIn(h, wc, null);

    expect(h.mgr.listSessions(1, BRAIN_A).map((e) => e.ptyId)).toEqual(['pty-1', 'pty-3']);
    expect(h.mgr.listSessions(1, BRAIN_B).map((e) => e.ptyId)).toEqual(['pty-2']);
    expect(h.mgr.listSessions(1, LONE_FILE).map((e) => e.ptyId)).toEqual(['pty-4']);
    expect(h.mgr.listSessions(1, null).map((e) => e.ptyId)).toEqual(['pty-5']);
  });

  test('a session of a brain the window no longer shows keeps running and is listed again when it shows that brain', () => {
    const h = makeManager();
    const wc = makeWebContents();
    startIn(h, wc, BRAIN_A);

    expect(h.mgr.listSessions(1, BRAIN_B)).toEqual([]);
    h.mgr.input({ windowId: 1, ptyId: 'pty-1', data: 'still-here\r' });

    expect(h.forked[0]?.posted).toContainEqual({
      type: 'input',
      ptyId: 'pty-1',
      data: 'still-here\r',
    });
    expect(h.forked[0]?.posted).not.toContainEqual({ type: 'shutdown' });
    expect(h.mgr.listSessions(1, BRAIN_A).map((e) => e.ptyId)).toEqual(['pty-1']);
  });

  test('closing the window ends its sessions of every brain', () => {
    const h = makeManager();
    const wc = makeWebContents();
    startIn(h, wc, BRAIN_A);
    startIn(h, wc, BRAIN_B);

    h.mgr.killForWindow(1);

    expect(h.forked[0]?.posted).toContainEqual({ type: 'shutdown' });
    expect(h.mgr.listSessions(1, BRAIN_A)).toEqual([]);
    expect(h.mgr.listSessions(1, BRAIN_B)).toEqual([]);
    expect(
      h.infos
        .filter((w) => w.event === 'terminal-manager-session-exit')
        .map((w) => w.ptyId)
        .sort(),
    ).toEqual(['pty-1', 'pty-2']);
  });
});

describe('createTerminalManager — each terminal reports its end once', () => {
  function endReporting() {
    const ended: TerminalSessionEnd[] = [];
    const h = makeManager({ onSessionEnded: (end) => ended.push(end) });
    const webContents = makeWebContents();
    const request = (windowId: number, agentSession?: AgentCliSession) => ({
      windowId,
      webContents,
      projectRoot: BRAIN,
      scope: null,
      cols: 80,
      rows: 24,
      ...(agentSession === undefined ? {} : { agentSession }),
    });
    const open = (windowId = 1, agentSession?: AgentCliSession): string =>
      startedPtyId(createStartedTerminal(h.mgr, request(windowId, agentSession)));
    const reserve = (windowId = 1, agentSession?: AgentCliSession): string =>
      startedPtyId(h.mgr.create(request(windowId, agentSession)));
    const host = (index = 0): FakeUtility => {
      const utility = h.forked[index];
      if (utility === undefined) throw new Error(`no PTY host ${index}`);
      return utility;
    };
    return { ...h, ended, webContents, open, reserve, host };
  }

  test('a shell that exits by itself is reported ended once, when its exit message arrives', () => {
    const h = endReporting();
    const ptyId = h.open();
    expect(h.ended).toEqual([]);

    h.host().emitMessage({ type: 'exit', ptyId, exitCode: 0, signal: null });
    h.host().emitMessage({ type: 'exit', ptyId, exitCode: 0, signal: null });
    h.host().emitExit(0);
    h.runTimers();

    expect(h.ended).toEqual([{ windowId: 1, ptyId, shellEnd: 'observed' }]);
  });

  test('a killed shell is reported ended when the host reports its exit, not when the kill is sent', () => {
    const h = endReporting();
    const ptyId = h.open();

    h.mgr.kill({ windowId: 1, ptyId });
    expect(h.host().posted).toContainEqual({ type: 'kill', ptyId });
    expect(h.ended).toEqual([]);

    h.host().emitMessage({ type: 'exit', ptyId, exitCode: 0, signal: 15 });
    expect(h.ended).toEqual([{ windowId: 1, ptyId, shellEnd: 'observed' }]);
  });

  test.each([
    {
      ending: 'it is cancelled before its shell spawns',
      end: (h: ReturnType<typeof endReporting>) => {
        const ptyId = h.reserve();
        h.mgr.kill({ windowId: 1, ptyId });
        return ptyId;
      },
    },
    {
      ending: 'its shell fails to spawn',
      end: (h: ReturnType<typeof endReporting>) => {
        const ptyId = h.open();
        h.host().emitMessage({ type: 'spawn-error', ptyId, message: 'EMFILE' });
        return ptyId;
      },
    },
    {
      ending: 'its pty ends before its shell attaches',
      end: (h: ReturnType<typeof endReporting>) => {
        const ptyId = h.open();
        h.host().emitMessage({ type: 'spawn-error', ptyId, shellNeverAttached: true, exitCode: 1 });
        return ptyId;
      },
    },
    {
      ending: 'the host reports a spawn failure in a shape main reaps',
      end: (h: ReturnType<typeof endReporting>) => {
        const ptyId = h.open();
        h.host().emitMessage({ type: 'spawn-error', ptyId, launchFailure: 'made-up' });
        return ptyId;
      },
    },
    {
      ending: 'its start message cannot be posted',
      end: (h: ReturnType<typeof endReporting>) => {
        const ptyId = h.reserve();
        h.host().throwOnPost = new Error('host gone');
        expect(
          h.mgr.adoptSession({ windowId: 1, ptyId, webContents: h.webContents, start: true }),
        ).toEqual({ ok: false, reason: 'host-unavailable' });
        h.host().throwOnPost = null;
        return ptyId;
      },
    },
  ])('a terminal is reported ended once when $ending', ({ end }) => {
    const h = endReporting();

    const ptyId = end(h);
    expect(h.ended).toEqual([{ windowId: 1, ptyId, shellEnd: 'observed' }]);

    h.host().emitMessage({ type: 'exit', ptyId, exitCode: 0, signal: null });
    h.host().emitExit(0);
    h.runTimers();
    expect(h.ended).toHaveLength(1);
  });

  test.each([
    {
      ending: 'its shell fails to spawn',
      shellEnd: 'observed',
      end: (h: ReturnType<typeof endReporting>, session: AgentCliSession) => {
        const ptyId = h.open(1, session);
        h.host().emitMessage({ type: 'spawn-error', ptyId, message: 'EMFILE' });
        return ptyId;
      },
    },
    {
      ending: 'it is cancelled before its shell spawns',
      shellEnd: 'observed',
      end: (h: ReturnType<typeof endReporting>, session: AgentCliSession) => {
        const ptyId = h.reserve(1, session);
        h.mgr.kill({ windowId: 1, ptyId });
        return ptyId;
      },
    },
    {
      ending: 'its window closes and its PTY host outlives the shutdown deadline',
      shellEnd: 'assumed',
      end: (h: ReturnType<typeof endReporting>, session: AgentCliSession) => {
        const ptyId = h.open(1, session);
        h.mgr.killForWindow(1);
        h.runTimers();
        return ptyId;
      },
    },
  ] as const)(
    'a terminal made for an agent CLI session names that session in its end report when $ending',
    ({ end, shellEnd }) => {
      const h = endReporting();
      const session: AgentCliSession = {
        id: mintTerminalSessionId(),
        folder: '/state/terminal-sessions/one',
      };

      const ptyId = end(h, session);

      expect(h.ended).toEqual([{ windowId: 1, ptyId, shellEnd, agentSession: session }]);
    },
  );

  test('a PTY host that exits under its terminals reports each of them ended once, started or not', () => {
    const h = endReporting();
    const first = h.open();
    const second = h.open();
    const reserved = h.reserve();

    h.host().emitExit(1);
    h.runTimers();

    expect(h.ended).toEqual(
      [first, second, reserved].map((ptyId) => ({ windowId: 1, ptyId, shellEnd: 'observed' })),
    );
  });

  test('closing a window reports its terminals ended only once its PTY host has exited', () => {
    const h = endReporting();
    const exited = h.open();
    const running = h.open();
    const reserved = h.reserve();
    h.open(2);
    h.mgr.kill({ windowId: 1, ptyId: exited });

    h.mgr.killForWindow(1);
    expect(h.host().posted.at(-1)).toEqual({ type: 'shutdown' });
    h.host().emitMessage({ type: 'exit', ptyId: exited, exitCode: 0, signal: 15 });
    expect(h.ended).toEqual([]);

    h.host().emitExit(0);
    h.runTimers();
    expect(h.ended).toEqual(
      [exited, running, reserved].map((ptyId) => ({ windowId: 1, ptyId, shellEnd: 'observed' })),
    );
  });

  test('a window whose PTY host outlives the shutdown deadline reports its shells assumed ended', () => {
    const h = endReporting();
    const running = h.open();
    const reserved = h.reserve();

    h.mgr.killForWindow(1);
    h.runTimers();
    expect(h.host().killed).toBe(1);
    h.host().emitExit(null);

    expect(h.ended).toEqual([
      { windowId: 1, ptyId: running, shellEnd: 'assumed' },
      { windowId: 1, ptyId: reserved, shellEnd: 'observed' },
    ]);
  });

  test('a shutdown request the PTY host cannot be sent reports its shells assumed ended', () => {
    const h = endReporting();
    const running = h.open();
    h.host().throwOnPost = new Error('host gone');

    h.mgr.killForWindow(1);
    h.host().emitExit(null);
    h.runTimers();

    expect(h.ended).toEqual([{ windowId: 1, ptyId: running, shellEnd: 'assumed' }]);
  });

  test.each(['quit', 'update-install', 'relaunch'] as const)(
    'an app %s reports every window’s terminals ended before it settles',
    async (cause) => {
      const h = endReporting();
      const exitsInTime = h.open(1);
      const outlivesDeadline = h.open(2);
      const reportedWhenSettled = h.mgr.killAll(cause).then(() => [...h.ended]);
      await Promise.resolve();
      expect(h.ended).toEqual([]);

      h.host(0).emitExit(0);
      h.runTimers();
      h.host(1).emitExit(null);

      expect(await reportedWhenSettled).toEqual([
        { windowId: 1, ptyId: exitsInTime, shellEnd: 'observed' },
        { windowId: 2, ptyId: outlivesDeadline, shellEnd: 'assumed' },
      ]);
      expect(h.ended).toHaveLength(2);
    },
  );

  test('no end is reported for a terminal that nothing ended', () => {
    const h = endReporting();
    const running = h.open();
    const reserved = h.reserve();
    const elsewhere = h.open(2);

    h.mgr.input({ windowId: 1, ptyId: running, data: 'ls\r' });
    h.mgr.resize({ windowId: 1, ptyId: running, cols: 100, rows: 30 });
    h.mgr.resize({ windowId: 1, ptyId: reserved, cols: 100, rows: 30 });
    h.mgr.setSessionMeta({ windowId: 1, ptyId: running, customLabel: 'build', ordinal: 1 });
    h.mgr.setSessionOrder({ windowId: 1, orderedPtyIds: [reserved, running] });
    h.mgr.listSessions(1, null);
    h.mgr.noteAppShutdown('quit');
    h.mgr.withdrawAppShutdown();
    h.host().emitMessage({ type: 'data', ptyId: running, data: 'x'.repeat(200) });
    h.host().emitMessage({
      type: 'shell-notice',
      ptyId: running,
      notice: 'shell-resolved',
      shellFamily: 'posix',
    });
    h.host().emitMessage({ type: 'exit', ptyId: 'pty-unknown', exitCode: 0, signal: null });
    h.host().emitMessage({ type: 'exit', ptyId: elsewhere, exitCode: 0, signal: null });
    h.runTimers();
    h.mgr.drain({ windowId: 1, ptyId: running, bytes: 200 });
    expect(
      h.mgr.adoptSession({ windowId: 1, ptyId: running, webContents: h.webContents }),
    ).toMatchObject({ ok: true });
    expect(h.mgr.listSessions(1, null).map((entry) => entry.ptyId)).toEqual([running]);

    expect(h.ended).toEqual([]);
  });
});

describe('the terminals a window lists for what it shows', () => {
  const THIS_MAC_HOME: DockShown = { kind: 'home', place: { host: 'device' } };
  const WORKSPACE_HOME: DockShown = { kind: 'home', place: workspace('ws_one') };
  const OTHER_WORKSPACE_HOME: DockShown = { kind: 'home', place: workspace('ws_two') };
  const A_BRAIN: DockShown = { kind: 'brain', brain: localBrain(1) };

  test('each Home lists only the terminals opened on it, and a brain in the same window lists none of them', () => {
    const h = makeManager();
    const webContents = makeWebContents();
    const startOn = (shown: DockShown): string => {
      const created = h.mgr.create({
        windowId: 1,
        webContents,
        projectRoot: HOME,
        scope: windowDockKeyFor(shown),
        cols: 80,
        rows: 24,
      });
      if (!created.ok) throw new Error(`no terminal was created: ${created.reason}`);
      expect(
        h.mgr.adoptSession({ windowId: 1, ptyId: created.ptyId, webContents, start: true }).ok,
      ).toBe(true);
      return created.ptyId;
    };
    const listedOn = (shown: DockShown): string[] =>
      h.mgr.listSessions(1, windowDockKeyFor(shown)).map((entry) => entry.ptyId);

    const onThisMac = startOn(THIS_MAC_HOME);
    const onWorkspace = startOn(WORKSPACE_HOME);

    expect(listedOn(THIS_MAC_HOME)).toEqual([onThisMac]);
    expect(listedOn(WORKSPACE_HOME)).toEqual([onWorkspace]);
    expect(listedOn(OTHER_WORKSPACE_HOME)).toEqual([]);
    expect(listedOn(A_BRAIN)).toEqual([]);
    expect(listedOn({ kind: 'nothing' })).toEqual([]);
  });
});
