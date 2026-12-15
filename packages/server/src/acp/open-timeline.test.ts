import { describe, expect, test } from 'vitest';
import { type OpenSpan, OpenTimeline } from './open-timeline.ts';

function clockAt(start: number): { now: () => number; advance: (ms: number) => void } {
  let at = start;
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

function endOf(span: OpenSpan): number {
  return span.startMs + span.ms;
}

function overlap(a: OpenSpan, b: OpenSpan): boolean {
  return a.startMs < endOf(b) && b.startMs < endOf(a);
}

describe('OpenTimeline', () => {
  test('keeps each step as a span with its offset from the start of the open, in start order', async () => {
    const clock = clockAt(5_000);
    const timeline = new OpenTimeline(clock.now);

    clock.advance(10);
    await timeline.time('registry', async () => clock.advance(30));
    const endWorkspace = timeline.begin('workspace');
    clock.advance(5);
    endWorkspace();
    clock.advance(2);

    expect(timeline.read()).toEqual({
      msTotal: 47,
      steps: { registry: 30, workspace: 5 },
      spans: [
        { step: 'registry', startMs: 10, ms: 30 },
        { step: 'workspace', startMs: 40, ms: 5 },
      ],
    });
  });

  test('shows two steps that ran side by side as overlapping spans, and steps in sequence as not', () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now);

    const endLoginShellPath = timeline.begin('loginShellPath');
    clock.advance(2);
    const endProjectSkill = timeline.begin('projectSkill');
    clock.advance(8);
    endLoginShellPath();
    clock.advance(5);
    endProjectSkill();
    const endAgentStart = timeline.begin('agentStart');
    clock.advance(50);
    endAgentStart();

    const [loginShellPath, projectSkill, agentStart] = timeline.read().spans;
    if (loginShellPath === undefined || projectSkill === undefined || agentStart === undefined)
      throw new Error('three spans were recorded');
    expect([loginShellPath.step, projectSkill.step, agentStart.step]).toEqual([
      'loginShellPath',
      'projectSkill',
      'agentStart',
    ]);
    expect(overlap(loginShellPath, projectSkill)).toBe(true);
    expect(overlap(projectSkill, agentStart)).toBe(false);
    expect(agentStart.startMs).toBe(endOf(projectSkill));
  });

  test('keeps the repeats of one step as separate spans and adds them up in steps', async () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now);

    await timeline.time('launchCheck', async () => clock.advance(3));
    clock.advance(20);
    await timeline.time('launchCheck', async () => clock.advance(4));

    const reading = timeline.read();
    expect(reading.spans).toEqual([
      { step: 'launchCheck', startMs: 0, ms: 3 },
      { step: 'launchCheck', startMs: 23, ms: 4 },
    ]);
    expect(reading.steps).toEqual({ launchCheck: 7 });
  });

  test('places a duration that another layer measured as a span that ends at its report', () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now);

    const endLaunchCheck = timeline.begin('launchCheck');
    clock.advance(100);
    timeline.ended('packageInstall', 40);
    clock.advance(1);
    endLaunchCheck();

    expect(timeline.read().spans).toEqual([
      { step: 'launchCheck', startMs: 0, ms: 101 },
      { step: 'packageInstall', startMs: 60, ms: 40 },
    ]);
  });

  test('records the span of work that fails, and leaves out a span that never ended', async () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now);

    timeline.begin('session');
    await expect(
      timeline.time('mcpServers', async () => {
        clock.advance(6);
        throw new Error('no servers');
      }),
    ).rejects.toThrow('no servers');

    const reading = timeline.read();
    expect(reading.spans).toEqual([{ step: 'mcpServers', startMs: 0, ms: 6 }]);
    expect(reading.steps).toEqual({ mcpServers: 6 });
  });

  test('never reports a step that began at the end of another as starting before that end', () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now);

    clock.advance(10.6);
    const endAgentStart = timeline.begin('agentStart');
    clock.advance(5.6);
    endAgentStart();
    clock.advance(0.1);
    const endSession = timeline.begin('session');
    clock.advance(1.3);
    endSession();

    const [agentStart, session] = timeline.read().spans;
    if (agentStart === undefined || session === undefined)
      throw new Error('two spans were recorded');
    expect(agentStart).toEqual({ step: 'agentStart', startMs: 11, ms: 5 });
    expect(session.startMs).toBeGreaterThanOrEqual(endOf(agentStart));
  });

  test('adds the time the client measured before its create frame to a total from the click', () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now, { msToCreateCall: 300, msToCreateFrame: 350 });

    clock.advance(60);

    expect(timeline.read()).toMatchObject({
      msTotal: 60,
      msFromClick: 410,
      clickLead: { msToCreateCall: 300, msToCreateFrame: 350 },
    });
  });

  test('reports no total from the click for an open whose client sent no lead', () => {
    const timeline = new OpenTimeline(clockAt(0).now);

    const reading = timeline.read();

    expect(reading).not.toHaveProperty('msFromClick');
    expect(reading).not.toHaveProperty('clickLead');
  });

  test('counts a claimed open from the create that claimed it, not from the early start', () => {
    const clock = clockAt(1_000);
    const timeline = new OpenTimeline(clock.now);

    clock.advance(4_000);
    timeline.noteClaim({
      receivedAt: clock.now(),
      clickLead: { msToCreateCall: 30, msToCreateFrame: 45 },
      claimedWhile: 'ready',
      heldForMs: 4_000,
    });
    clock.advance(20);

    expect(timeline.read()).toMatchObject({
      msTotal: 4_020,
      msFromCreate: 20,
      msFromClick: 65,
      clickLead: { msToCreateCall: 30, msToCreateFrame: 45 },
      earlyStart: 'claimed',
      claimedWhile: 'ready',
      heldForMs: 4_000,
    });
  });

  test('marks a missed early start with its reason and age and keeps the total from the click', () => {
    const clock = clockAt(0);
    const timeline = new OpenTimeline(clock.now, { msToCreateCall: 10, msToCreateFrame: 15 });

    timeline.noteEarlyStartMiss({ reason: 'expired', ageMs: 1_200 });
    clock.advance(900);

    const reading = timeline.read();
    expect(reading).toMatchObject({
      msTotal: 900,
      msFromClick: 915,
      earlyStart: 'missed',
      earlyStartMiss: 'expired',
      earlyStartMissAgeMs: 1_200,
    });
    expect(reading).not.toHaveProperty('msFromCreate');
  });
});
