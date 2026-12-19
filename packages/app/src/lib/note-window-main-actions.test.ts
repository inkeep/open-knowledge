import type { OkNoteWindowMainActionResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { revealComments, revealQueue } from '@/comments/reveal-queue';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { requestTerminalLaunch } from '@/components/handoff/terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  requestAgentThreadLaunch,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { dispatchNoteWindowMainAction } from '@/components/NoteWindowMainActionReceiver';

const heldSettingEntry = vi.hoisted(() => vi.fn());
vi.mock('@/settings/root/setting-reader', () => ({ heldSettingEntry }));

function installNoteBridge(
  answer: OkNoteWindowMainActionResult = { ok: true },
): ReturnType<typeof vi.fn> {
  const dispatchToMain = vi.fn(async () => answer);
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      okDesktop: { windowKind: 'note', config: {}, noteWindow: { dispatchToMain } },
    }),
  );
  return dispatchToMain;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  heldSettingEntry.mockReset();
});

describe('note-window main action routing', () => {
  test('Ask AI input is handed to the owning brain window', () => {
    const dispatch = installNoteBridge();

    requestActiveTerminalInput('Review this passage', { newTab: true, submit: true });

    expect(dispatch).toHaveBeenCalledWith({
      kind: 'active-input',
      text: 'Review this passage',
      newTab: true,
      submit: true,
    });
  });

  test('agent and terminal launches are handed to the owning brain window', () => {
    const dispatch = installNoteBridge();

    requestAgentThreadLaunch({
      agent: { source: 'registry', id: 'claude' },
      prompt: 'Review this note',
      documentPath: 'notes/alpha',
      titleHint: 'Review',
      attachments: null,
    });
    requestTerminalLaunch('Review this note', 'codex', { stage: false });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      {
        kind: 'agent-thread',
        agentSource: 'registry',
        agentId: 'claude',
        prompt: 'Review this note',
        documentPath: 'notes/alpha',
        titleHint: 'Review',
        newChatSettings: null,
      },
      {
        kind: 'terminal-launch',
        prompt: 'Review this note',
        cli: 'codex',
        stage: false,
      },
    ]);
  });

  test('a launch that names no agent crosses to the brain window and arrives there naming no agent', () => {
    const dispatch = installNoteBridge();
    requestAgentThreadLaunch({
      agent: null,
      prompt: 'Summarize this note',
      documentPath: 'notes/alpha',
      titleHint: null,
      attachments: null,
    });
    const [forwarded] = dispatch.mock.calls.map(([action]) => action);
    expect(forwarded).toMatchObject({ kind: 'agent-thread', agentSource: 'registry', agentId: '' });

    const mainWindow = new EventTarget();
    const received: AgentThreadLaunchDetail[] = [];
    subscribeToAgentThreadLaunchRequests((detail) => received.push(detail), mainWindow);
    dispatchNoteWindowMainAction(forwarded, mainWindow);

    expect(received).toMatchObject([{ agent: null, prompt: 'Summarize this note' }]);
  });

  test("an agent launch carries the note window's held gear choice for that agent", () => {
    heldSettingEntry.mockReturnValue({
      value: {
        claude: { configOptions: { model: 'opus', effort: null }, mode: 'plan' },
        codex: { configOptions: { model: 'gpt' } },
      },
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    const dispatch = installNoteBridge();

    requestAgentThreadLaunch({
      agent: { source: 'registry', id: 'claude' },
      prompt: 'Review this note',
      documentPath: 'notes/alpha',
      titleHint: 'Review',
      attachments: null,
    });

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'agent-thread',
        agentId: 'claude',
        newChatSettings: { configOptions: { model: 'opus' }, mode: 'plan' },
      }),
    );
  });

  test('an agent launch with nothing chosen for that agent carries empty settings, not none', () => {
    heldSettingEntry.mockReturnValue({
      value: { codex: { configOptions: { model: 'gpt' } } },
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    const dispatch = installNoteBridge();

    requestAgentThreadLaunch({
      agent: { source: 'registry', id: 'claude' },
      prompt: null,
      documentPath: null,
      titleHint: null,
      attachments: null,
    });

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'agent-thread', newChatSettings: { configOptions: {} } }),
    );
  });

  test('the owning brain window launches with the settings the note window sent', () => {
    const target = new EventTarget();
    const launches: AgentThreadLaunchDetail[] = [];
    const unsubscribe = subscribeToAgentThreadLaunchRequests(
      (detail) => launches.push(detail),
      target,
    );

    dispatchNoteWindowMainAction(
      {
        kind: 'agent-thread',
        agentSource: 'registry',
        agentId: 'claude',
        prompt: 'Review this note',
        documentPath: 'notes/alpha',
        titleHint: 'Review',
        newChatSettings: { configOptions: { model: 'opus' }, mode: 'plan' },
      },
      target,
    );
    unsubscribe();

    expect(launches).toHaveLength(1);
    expect(launches[0]?.newChatSettings).toEqual({
      configOptions: { model: 'opus' },
      mode: 'plan',
    });
  });

  test('posting a comment opens its document scope in the owning brain window', () => {
    const dispatch = installNoteBridge();

    revealComments('doc', 'notes/alpha');

    expect(dispatch).toHaveBeenCalledWith({
      kind: 'reveal-comments',
      documentPath: 'notes/alpha',
      scope: 'doc',
    });
  });

  test('opening the brain queue stays brain-scoped in the owning brain window', () => {
    const dispatch = installNoteBridge();

    revealQueue('notes/alpha');

    expect(dispatch).toHaveBeenCalledWith({
      kind: 'reveal-comments',
      documentPath: 'notes/alpha',
      scope: 'queue',
    });
  });

  test('a main-side refusal that RESOLVES { ok: false } is logged, not silently dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installNoteBridge({ ok: false, reason: 'project-not-open' });

    requestActiveTerminalInput('Review this passage', { newTab: true, submit: true });

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        '[note-window] main-window action dispatch declined',
        expect.objectContaining({ reason: 'project-not-open', kind: 'active-input' }),
      ),
    );
  });
});

test('forwarding acknowledgment releases the launch without claiming prompt delivery', async () => {
  const dispatch = installNoteBridge();
  const settled = vi.fn();
  requestAgentThreadLaunch({
    agent: { source: 'registry', id: 'claude' },
    prompt: 'keep until accepted',
    documentPath: null,
    titleHint: null,
    attachments: null,
    onSettled: settled,
  });
  await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  expect(settled).toHaveBeenCalledWith('forwarded');
  expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty('onSettled');
});
