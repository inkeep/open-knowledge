import { expect, test } from 'vitest';
import { type AcpModelsBody, acpModelPage, acpModelPageStart } from './catalog-response.ts';

function model(value: string) {
  return {
    value,
    label: value,
    description: null,
    group: null,
    contextChoices: [],
    context: null,
    selectability: 'selectable',
    setPhase: 'pre-session',
  };
}

const body: AcpModelsBody = {
  agentId: 'codex-acp',
  reason: null,
  candidates: ['gpt-e', 'gpt-b', 'gpt-d', 'gpt-a', 'gpt-c'].map(model),
};

test('pages an agent’s models in the order its tool listed them, each once, ending with a null cursor', () => {
  const values: string[][] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 5; pages++) {
    const start = acpModelPageStart('codex-acp', cursor);
    if (start === null) throw new Error('an issued cursor was refused');
    const page = acpModelPage(body, start, 2);
    values.push(page.items.map((item) => item.value));
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  expect(values).toEqual([['gpt-e', 'gpt-b'], ['gpt-d', 'gpt-a'], ['gpt-c']]);
});

test('answers the reason beside an empty last page when no model can be listed', () => {
  expect(acpModelPage({ agentId: 'gemini', reason: 'unsupported', candidates: [] }, 0, 50)).toEqual(
    { agentId: 'gemini', reason: 'unsupported', items: [], nextCursor: null },
  );
});

test('refuses a cursor from another agent’s list, and a malformed one', () => {
  const first = acpModelPage(body, 0, 2);
  expect(first.nextCursor).toEqual(expect.any(String));
  const cursor = first.nextCursor ?? '';

  expect(acpModelPageStart('codex-acp', cursor)).toBe(2);
  expect(acpModelPageStart('claude-acp', cursor)).toBeNull();
  expect(acpModelPageStart('codex-acp', 'not-a-cursor')).toBeNull();
  expect(acpModelPageStart('codex-acp', btoa(JSON.stringify(['codex-acp', 0])))).toBeNull();
});
