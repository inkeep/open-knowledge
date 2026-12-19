import { describe, expect, test } from 'vitest';
import type {
  RenderedItem,
  RenderedToolCall,
  ThreadRenderModel,
} from '@/lib/acp/thread-event-model';
import {
  nextThinkingIndex,
  runningToolDisplay,
  THINKING_HOLD_MS,
  thinkingHoldMs,
  thinkingStatusLines,
  workingStatus,
} from './working-status';

function toolCall(
  title: string,
  status: RenderedToolCall['status'],
  rawInput: unknown = null,
  identity: RenderedToolCall['identity'] = null,
): RenderedItem {
  return {
    kind: 'tool_call',
    toolCallId: `${title}-${status}`,
    title,
    toolKind: 'execute',
    status,
    diffs: [],
    terminalIds: [],
    content: [],
    locations: [],
    rawInput,
    identity,
  };
}

const message: RenderedItem = {
  kind: 'message',
  role: 'agent',
  text: 'hello',
  messageId: 'm1',
  turn: 1,
  sentAt: 2,
};

function oneTurn(items: RenderedItem[]): Pick<ThreadRenderModel, 'items' | 'turns'> {
  return { items, turns: [] };
}

describe('runningToolDisplay', () => {
  test('finds nothing in an empty or message-only transcript', () => {
    expect(runningToolDisplay(oneTurn([]))).toBeNull();
    expect(runningToolDisplay(oneTurn([message]))).toBeNull();
  });

  test('names a running command by its reported title, as its transcript row does', () => {
    expect(runningToolDisplay(oneTurn([toolCall('bash ./run-grid.sh', 'in_progress')]))).toEqual({
      text: 'bash ./run-grid.sh',
      verbatim: true,
    });
  });

  test('counts an accepted-but-not-started call as in flight', () => {
    expect(runningToolDisplay(oneTurn([toolCall('Search the docs', 'pending')]))).toEqual({
      text: 'Search the docs',
      verbatim: true,
    });
  });

  test('ignores calls that already settled', () => {
    expect(runningToolDisplay(oneTurn([toolCall('Read notes.md', 'completed')]))).toBeNull();
    expect(runningToolDisplay(oneTurn([toolCall('Edit notes.md', 'failed')]))).toBeNull();
  });

  test('names the most recent live call, not the first', () => {
    const items = [
      toolCall('Read notes.md', 'completed'),
      toolCall('pnpm build', 'in_progress'),
      toolCall('pnpm test', 'in_progress'),
    ];
    expect(runningToolDisplay(oneTurn(items))).toEqual({ text: 'pnpm test', verbatim: true });
  });

  test('looks past trailing messages to a still-running call', () => {
    expect(runningToolDisplay(oneTurn([toolCall('pnpm test', 'in_progress'), message]))).toEqual({
      text: 'pnpm test',
      verbatim: true,
    });
  });

  test('names a running MCP call the way its transcript row does, not by the id the adapter sent', () => {
    const mcpCall = (server: string, tool: string, rawInput: unknown): RenderedItem => ({
      ...toolCall(`mcp__${server}__${tool}`, 'in_progress'),
      toolKind: 'other',
      rawInput,
      identity: { name: `mcp__${server}__${tool}`, server, tool },
    });

    expect(
      runningToolDisplay(
        oneTurn([
          mcpCall('open-knowledge', 'write', { document: { path: 'meetings/standup.md' } }),
        ]),
      ),
    ).toEqual({ text: 'OpenKnowledge wrote to meetings/standup' });
    expect(runningToolDisplay(oneTurn([mcpCall('linear-server', 'list_issues', {})]))).toEqual({
      text: 'linear-server · list_issues',
      verbatim: true,
    });
  });

  test('a bare bash call shows the command it runs beside its name', () => {
    expect(
      runningToolDisplay(
        oneTurn([toolCall('bash', 'in_progress', { command: 'pnpm test -- --run src/grid' })]),
      ),
    ).toEqual({ text: 'bash', preview: 'pnpm test -- --run src/grid', verbatim: true });
  });

  test('a Claude Code Bash call shows the command it runs beside its name', () => {
    expect(
      runningToolDisplay(
        oneTurn([
          toolCall(
            'Bash',
            'in_progress',
            { command: 'git log --oneline -5' },
            { name: 'Bash', server: null, tool: 'Bash' },
          ),
        ]),
      ),
    ).toEqual({ text: 'Bash', preview: 'git log --oneline -5', verbatim: true });
  });

  test('a call titled by a description shows the command its input carries', () => {
    expect(
      runningToolDisplay(
        oneTurn([
          toolCall('Run the grid tests', 'in_progress', { command: 'pnpm test -- --run src/grid' }),
        ]),
      ),
    ).toEqual({
      text: 'Run the grid tests',
      preview: 'pnpm test -- --run src/grid',
      verbatim: true,
    });
  });

  test('a call with a blank title still shows the command it runs', () => {
    expect(
      runningToolDisplay(oneTurn([toolCall('', 'in_progress', { command: 'pnpm test' })])),
    ).toEqual({
      text: '',
      preview: 'pnpm test',
      verbatim: true,
    });
  });

  test('a running call with a blank title has nothing to name', () => {
    expect(runningToolDisplay(oneTurn([toolCall('', 'in_progress')]))).toBeNull();
    expect(runningToolDisplay(oneTurn([toolCall('  \n ', 'in_progress')]))).toBeNull();
  });

  test('a call with a blank title and a blank command falls back to the thinking line', () => {
    const items = [toolCall('', 'in_progress', { command: '  ' })];
    expect(runningToolDisplay(oneTurn(items))).toBeNull();
    expect(workingStatus(runningToolDisplay(oneTurn(items)), 0)).toEqual({ text: 'Thinking…' });
  });
});

describe('thinking rotation', () => {
  test('always lands on a different line', () => {
    const count = thinkingStatusLines().length;
    for (let current = 0; current < count; current++) {
      for (let step = 0; step < 40; step++) {
        const next = nextThinkingIndex(current, count, step / 40);
        expect(next).not.toBe(current);
        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThan(count);
      }
    }
  });

  test('can reach every other line from any starting point', () => {
    const count = thinkingStatusLines().length;
    for (let current = 0; current < count; current++) {
      const reached = new Set<number>();
      for (let step = 0; step < 200; step++) {
        reached.add(nextThinkingIndex(current, count, step / 200));
      }
      expect(reached.size).toBe(count - 1);
    }
  });

  test('degenerates safely to a single line', () => {
    expect(nextThinkingIndex(0, 1, 0.99)).toBe(0);
  });

  test('holds within the configured range so the beat never sounds metronomic', () => {
    expect(thinkingHoldMs(0)).toBe(THINKING_HOLD_MS.min);
    expect(thinkingHoldMs(1)).toBe(THINKING_HOLD_MS.max);
    expect(thinkingHoldMs(0.5)).toBeGreaterThan(THINKING_HOLD_MS.min);
    expect(thinkingHoldMs(0.5)).toBeLessThan(THINKING_HOLD_MS.max);
  });
});

describe('thinkingStatusLines', () => {
  test('offers several distinct, non-empty phrases', () => {
    const lines = thinkingStatusLines();
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.trim()).not.toBe('');
    expect(new Set(lines).size).toBe(lines.length);
  });
});

describe('workingStatus', () => {
  const LINE_COUNT = thinkingStatusLines().length;
  const EVERY_LINE = Array.from({ length: LINE_COUNT }, (_, i) => i);

  test('a running tool call outranks the idle rotation, shown as reported', () => {
    for (const line of EVERY_LINE) {
      expect(workingStatus({ text: 'bash ./run-grid.sh' }, line)).toEqual({
        text: 'bash ./run-grid.sh',
      });
    }
  });

  test('walks the whole idle vocabulary as the rotation advances', () => {
    const shown = EVERY_LINE.map((line) => workingStatus(null, line).text);
    expect(new Set(shown).size).toBe(LINE_COUNT);
  });

  test('renders a line for any index the rotation could hand it', () => {
    for (const index of [-1, 0, LINE_COUNT, LINE_COUNT * 3 + 1, 9_999]) {
      expect(workingStatus(null, index).text.trim()).not.toBe('');
    }
  });

  test('never promises a time', () => {
    for (const line of EVERY_LINE) {
      expect(workingStatus(null, line).text).not.toMatch(/almost|nearly|second|soon|%/i);
    }
  });
});
