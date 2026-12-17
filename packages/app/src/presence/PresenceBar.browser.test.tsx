import { fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';

let guest = true;

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: 'shared',
    systemProvider: null,
    readOnlyDocument: guest ? { documentId: 'shared-file' } : undefined,
  }),
}));

const person: HumanParticipant = {
  kind: 'human',
  clientId: 1,
  user: { type: 'human', name: 'Sam', color: '#2563eb', tabId: 'sam-tab', principalId: 'sam' },
  tabCount: 1,
  currentDoc: 'shared',
  lastActiveAt: 100,
};

afterEach(() => {
  guest = true;
});

function showPresence() {
  renderWithI18n(
    <TooltipProvider>
      <PresenceBar current={[person]} crossDoc={[]} />
    </TooltipProvider>,
  );
}

test('Guest avatar is an enabled caret-label action without Follow toggle semantics', ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  showPresence();
  const { getByText } = renderWithI18n(<span className="collaboration-cursor__label">Sam</span>);
  const label = getByText('Sam');
  const avatar = screen.getByRole('button', { name: 'Sam' });
  expect(avatar).toBeEnabled();
  expect(avatar.hasAttribute('aria-disabled')).toBe(false);
  expect(avatar.hasAttribute('aria-pressed')).toBe(false);
  expect(label.classList.contains('is-temporarily-visible')).toBe(false);
  fireEvent.click(avatar);
  expect(label.classList.contains('is-temporarily-visible')).toBe(true);
  expect(avatar.hasAttribute('aria-pressed')).toBe(false);
  expect(screen.queryByRole('button', { name: 'Stop following Sam' })).toBeNull();
});

test('project member avatar retains the Follow action and toggle semantics', () => {
  guest = false;
  showPresence();
  const avatar = screen.getByRole('button', { name: 'Follow Sam' });
  expect(avatar.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(avatar);
  expect(screen.getByRole('button', { name: 'Stop following Sam' })).toBe(avatar);
  expect(avatar.getAttribute('aria-pressed')).toBe('true');
});
