import { act, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { formatSentAt } from './sent-at';
import {
  echoThread,
  mountThread,
  receive,
  resetThreadView,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(async () => {
  resetThreadView();
  await act(() => dynamicActivate('en'));
});

const BROKE_AT = Date.UTC(2026, 10, 3, 14, 30);

test('a chat whose saved history stops taking writes says so, from when, and what keeps the rest saved', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info);
  await screen.findByRole('textbox', { name: 'Message Echo' });
  expect(screen.queryByTestId('agent-thread-saved-log')).toBeNull();

  await receive({
    op: 'info',
    info: { ...info, savedLog: { state: 'not-saving', reason: 'disk-full', since: BROKE_AT } },
  });

  const notice = await screen.findByTestId('agent-thread-saved-log');
  expect(notice.closest('[role="status"]')).toBe(
    screen.getByTestId('agent-thread-saved-log-region'),
  );
  expect(screen.getByTestId('agent-thread-saved-log-title').textContent).toBe(
    "This chat isn't being saved",
  );
  const detail = screen.getByTestId('agent-thread-saved-log-detail').textContent;
  expect(detail).toContain('The disk ran out of space.');
  expect(detail).toContain(`Messages since ${formatSentAt(BROKE_AT, Date.now(), 'en')}`);
  expect(detail).toContain('free up disk space and start a new chat');
});

test('an archived chat whose history has a gap says part of it was not saved', async () => {
  const info = echoThread({
    status: 'exited',
    archived: true,
    savedLog: { state: 'incomplete', reason: 'not-writable', since: BROKE_AT },
  });
  mountThread(info, [{ kind: 'user_message', content: 'kept', ts: 1 }]);

  await screen.findByTestId('agent-thread-saved-log');
  expect(screen.getByTestId('agent-thread-saved-log-title').textContent).toBe(
    "Part of this chat wasn't saved",
  );
  expect(screen.getByTestId('agent-thread-saved-log-detail').textContent).toContain(
    "OpenKnowledge couldn't write to its chat history folder.",
  );
});

test('a saved history failure with a reason this app does not know still explains itself', async () => {
  const info = echoThread({
    status: 'ready',
    savedLog: { state: 'not-saving', reason: 'quota-exceeded' as 'write-failed', since: BROKE_AT },
  });
  mountThread(info);

  await screen.findByTestId('agent-thread-saved-log');
  expect(screen.getByTestId('agent-thread-saved-log-detail').textContent).toContain(
    'Writing to the chat history failed.',
  );
});

test('the notice follows a language switch without a new report from the server', async () => {
  const info = echoThread({
    status: 'ready',
    savedLog: { state: 'not-saving', reason: 'disk-full', since: BROKE_AT },
  });
  mountThread(info);
  const title = await screen.findByTestId('agent-thread-saved-log-title');
  expect(title.textContent).toBe("This chat isn't being saved");

  await act(() => dynamicActivate('es'));

  expect(screen.getByTestId('agent-thread-saved-log-title').textContent).toBe(
    'Este chat no se está guardando',
  );
});
