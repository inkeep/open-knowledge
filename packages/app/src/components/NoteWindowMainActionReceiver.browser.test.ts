import { describe, expect, test } from 'vitest';
import {
  consumePendingDocPanelTabRequest,
  subscribeToDocPanelTabRequests,
} from '@/components/doc-panel-events';
import { subscribeToActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { subscribeToTerminalLaunchRequests } from '@/components/handoff/terminal-launch-events';
import { subscribeToAgentThreadLaunchRequests } from '@/components/handoff/thread-launch-events';
import { dispatchNoteWindowMainAction } from './NoteWindowMainActionReceiver';

describe('dispatchNoteWindowMainAction', () => {
  test('re-enters the owning renderer conversation buses', ({ onTestFinished }) => {
    const target = new EventTarget();
    const received: unknown[] = [];
    const unsubscribe = [
      subscribeToActiveTerminalInput((detail) => received.push(detail), target),
      subscribeToAgentThreadLaunchRequests((detail) => received.push(detail), target),
      subscribeToTerminalLaunchRequests((request) => {
        if (request.kind === 'cli') {
          received.push({ prompt: request.prompt, cli: request.cli, stage: request.stage });
        }
      }, target),
    ];
    for (const stop of unsubscribe) onTestFinished(stop);

    dispatchNoteWindowMainAction(
      { kind: 'active-input', text: 'Explain', newTab: true, submit: true },
      target,
    );
    dispatchNoteWindowMainAction(
      {
        kind: 'agent-thread',
        agentSource: 'custom',
        agentId: 'reviewer',
        prompt: 'Review',
        documentPath: 'notes/alpha',
        titleHint: 'Review',
        newChatSettings: null,
      },
      target,
    );
    dispatchNoteWindowMainAction(
      { kind: 'terminal-launch', prompt: 'Review', cli: 'codex', stage: false },
      target,
    );

    expect(received).toEqual([
      { text: 'Explain', newTab: true, submit: true },
      {
        agent: { source: 'custom', id: 'reviewer' },
        prompt: 'Review',
        documentPath: 'notes/alpha',
        titleHint: 'Review',
        newChatSettings: null,
        attachments: null,
        entryPoint: 'note-window',
      },
      { prompt: 'Review', cli: 'codex', stage: false },
    ]);
  });

  test('routes comment reveals through the owning renderer target', ({ onTestFinished }) => {
    const target = new EventTarget();
    const received: string[] = [];
    onTestFinished(subscribeToDocPanelTabRequests((tab) => received.push(tab), target));

    dispatchNoteWindowMainAction(
      { kind: 'reveal-comments', scope: 'doc', documentPath: 'notes/alpha' },
      target,
    );

    expect(received).toEqual(['comments']);
    expect(consumePendingDocPanelTabRequest()).toBeNull();
  });
});
