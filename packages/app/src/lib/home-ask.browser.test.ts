import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { switchBrainScope } from './brain-scope';
import {
  homeAskAgent,
  homeAskClickedAt,
  peekHomeAsk,
  queueHomeArrival,
  rememberHomeAsk,
  settleHomeAsk,
  takeArrivalPrompt,
} from './home-ask';
import { bindPageAccount, resetPageAccountForTests } from './page-account';

const CODEX = 'in-app-thread:registry:codex-acp';
const ASK = {
  brainPath: '/acme/field-notes/',
  prompt: 'Summarize this week',
  agent: CODEX,
  agentName: 'Codex',
} as const;

afterEach(() => {
  const kept = peekHomeAsk();
  if (kept !== null) settleHomeAsk(kept.id);
  takeArrivalPrompt('/');
  switchBrainScope({ brainPath: null });
  resetPageAccountForTests();
  sessionStorage.clear();
});

describe('a prompt carried from Home', () => {
  test('is found by a page in the brain it was meant for', () => {
    rememberHomeAsk(ASK);

    expect(peekHomeAsk('/acme/field-notes/plan')).toEqual({
      ...ASK,
      id: expect.any(String),
      fileCount: 0,
      askedAt: expect.any(Number),
      files: [],
    });
  });

  test('names the in-app agent it asks and the moment Home sent it on this page clock', () => {
    onTestFinished(() => vi.restoreAllMocks());
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_250);
    rememberHomeAsk(ASK);
    const ask = peekHomeAsk('/acme/field-notes/') ?? expect.unreachable();

    expect(homeAskAgent(ask)).toEqual({ source: 'registry', id: 'codex-acp' });
    expect(homeAskClickedAt(ask)).toBe(1_250);
    expect(homeAskAgent({ ...ask, agent: 'cursor' })).toBeNull();
    expect(homeAskClickedAt({ ...ask, askedAt: undefined })).toBeUndefined();
    now.mockReturnValue(1_000);
    expect(homeAskClickedAt(ask)).toBeUndefined();
  });

  test('carries the files picked on Home, and a later ask without files carries none', () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    rememberHomeAsk({ ...ASK, prompt: 'Summarize these' }, [notes]);

    expect(peekHomeAsk('/acme/field-notes/')).toMatchObject({ fileCount: 1, files: [notes] });
    expect(peekHomeAsk('/acme/launch-plan/')).toBeNull();

    rememberHomeAsk({ ...ASK, prompt: 'No files this time' });
    expect(peekHomeAsk('/acme/field-notes/')?.files).toEqual([]);
  });

  test('stays for Home when another brain opens instead', () => {
    rememberHomeAsk(ASK);

    expect(peekHomeAsk('/acme/field-notes-archive/')).toBeNull();
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
  });

  test('reaches the arrival composer only in that brain and only shortly after arrival', () => {
    rememberHomeAsk(ASK);

    queueHomeArrival();
    expect(takeArrivalPrompt('/acme/field-notes')?.prompt).toBe('Summarize this week');
    expect(takeArrivalPrompt('/acme/field-notes')).toBeNull();

    queueHomeArrival();
    expect(takeArrivalPrompt('/acme/launch-plan/')).toBeNull();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    queueHomeArrival();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(takeArrivalPrompt('/acme/field-notes/')).toBeNull();
  });

  test('stays for Home, files included, until a brain sends it', () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    rememberHomeAsk(ASK, [notes]);

    queueHomeArrival();
    const taken = takeArrivalPrompt('/acme/field-notes/');
    expect(taken?.files).toEqual([notes]);
    expect(peekHomeAsk()).toMatchObject({ prompt: 'Summarize this week', files: [notes] });

    settleHomeAsk(taken?.id ?? '');
    expect(peekHomeAsk()).toBeNull();
  });

  test('a brain sending an earlier ask leaves a newer ask from Home alone', () => {
    rememberHomeAsk(ASK);
    queueHomeArrival();
    const taken = takeArrivalPrompt('/acme/field-notes/');
    rememberHomeAsk({ ...ASK, prompt: 'Draft the launch post' });

    settleHomeAsk(taken?.id ?? '');

    expect(peekHomeAsk()?.prompt).toBe('Draft the launch post');
  });

  test('an arrival ends when the window moves to another brain before it is taken', () => {
    switchBrainScope({ brainPath: '/acme/field-notes' });
    rememberHomeAsk(ASK);
    queueHomeArrival();

    switchBrainScope({ brainPath: '/acme/launch-plan' });
    switchBrainScope({ brainPath: '/acme/field-notes' });

    expect(takeArrivalPrompt('/acme/field-notes/')).toBeNull();
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
  });

  test('is not readable once another account signs in, nor are its files', () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    bindPageAccount('bob');
    rememberHomeAsk({ ...ASK, prompt: "Bob's earlier ask" });
    resetPageAccountForTests();
    bindPageAccount('ada');
    rememberHomeAsk({ ...ASK, prompt: "Ada's ask" }, [notes]);
    expect(peekHomeAsk()?.files).toEqual([notes]);

    resetPageAccountForTests();
    bindPageAccount('bob');

    expect(peekHomeAsk()).toMatchObject({ prompt: "Bob's earlier ask", files: [] });
  });
});
