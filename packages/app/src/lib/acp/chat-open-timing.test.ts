import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  AGENT_CHAT_OPEN_BREADCRUMB,
  type ChatOpenReport,
  ChatOpenTimings,
  chatOpenTimings,
  clickLeadAt,
} from './chat-open-timing';

function timings() {
  let clock = 0;
  const reports: ChatOpenReport[] = [];
  const waits: Array<() => void> = [];
  const subject = new ChatOpenTimings(
    () => clock,
    (report) => reports.push(report),
    (run) => waits.push(run),
  );
  return {
    subject,
    reports,
    endWaits: () => {
      for (const run of waits.splice(0)) run();
    },
    at: (ms: number) => {
      clock = ms;
    },
  };
}

describe('ChatOpenTimings', () => {
  test('reports each step from the click once the agent is ready', () => {
    const { subject, reports, at } = timings();
    at(140);
    subject.track('thread-1', {
      agentId: 'claude-acp',
      entryPoint: 'composer',
      clickedAt: 40,
      requestedAt: 100,
      sentAt: 120,
    });
    at(180);
    subject.markPainted('thread-1');
    at(190);
    subject.markPainted('thread-1');
    subject.observe({ threadId: 'thread-1', status: 'spawning' });
    expect(reports).toEqual([]);
    at(3100);
    subject.observe({ threadId: 'thread-1', status: 'ready' });
    expect(reports).toEqual([
      {
        threadId: 'thread-1',
        agentId: 'claude-acp',
        entryPoint: 'composer',
        earlyStart: null,
        status: 'ready',
        msClickToRequest: 20,
        msRequestToCreated: 20,
        msClickToPaint: 80,
        msClickToSettled: 3000,
        msFromClickToRequest: 80,
        msFromClickToPaint: 140,
        msFromClickToSettled: 3060,
      },
    ]);
  });

  test('a chat opened with no click stamp reports no time from the click', () => {
    const { subject, reports, at } = timings();
    subject.track('thread-3', {
      agentId: 'claude-acp',
      entryPoint: 'sessions',
      requestedAt: 100,
      sentAt: 120,
    });
    at(180);
    subject.markPainted('thread-3');
    at(400);
    subject.observe({ threadId: 'thread-3', status: 'ready' });
    expect(reports[0]).toMatchObject({
      msClickToRequest: 20,
      msClickToSettled: 300,
      msFromClickToRequest: null,
      msFromClickToPaint: null,
      msFromClickToSettled: null,
    });
  });

  test('the click lead counts from the click to the create call and to the create frame', () => {
    expect(clickLeadAt({ clickedAt: 40.2, requestedAt: 350.4, sentAt: 395.9 })).toEqual({
      msToCreateCall: 310,
      msToCreateFrame: 356,
    });
  });

  test('a chat that never painted reports no paint time after the paint wait, and only reports once', () => {
    const { subject, reports, at, endWaits } = timings();
    subject.track('thread-2', {
      agentId: 'codex-acp',
      entryPoint: 'sessions',
      requestedAt: 0,
      sentAt: 5,
    });
    at(900);
    subject.observe({ threadId: 'thread-2', status: 'error' });
    subject.observe({ threadId: 'thread-2', status: 'ready' });
    expect(reports).toEqual([]);
    endWaits();
    subject.markPainted('thread-2');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ status: 'error', msClickToPaint: null });
  });

  test('a brain switch forgets chats still opening', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    const breadcrumbs = () =>
      info.mock.calls.filter(([line]) => String(line).includes(AGENT_CHAT_OPEN_BREADCRUMB));

    const opened = {
      agentId: 'claude-acp',
      entryPoint: 'sessions',
      requestedAt: 0,
      sentAt: 0,
    } as const;
    chatOpenTimings.track('kept', opened);
    chatOpenTimings.markPainted('kept');
    chatOpenTimings.observe({ threadId: 'kept', status: 'ready' });
    expect(breadcrumbs()).toHaveLength(1);

    chatOpenTimings.track('left', opened);
    chatOpenTimings.markPainted('left');
    switchBrainScope({ brainPath: null });
    chatOpenTimings.observe({ threadId: 'left', status: 'ready' });
    expect(breadcrumbs()).toHaveLength(1);
  });
});
