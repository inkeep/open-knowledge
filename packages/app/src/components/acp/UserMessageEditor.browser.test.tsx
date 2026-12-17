import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EMPTY_MENTION_RECENCY } from '@/editor/composer-mention/composer-mention';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { MentionRecencyContext } from './mention-recency-context';
import { UserMessageEditor } from './UserMessageActions';

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  consoleErrorSpy.mockRestore();
});

function editor() {
  return (
    <UserMessageEditor
      initialText="try again"
      currentAgent={{ source: 'registry', id: 'claude', name: 'Claude Agent' }}
      canSendHere
      onCancel={() => {}}
      onSend={() => Promise.resolve()}
    />
  );
}

describe('UserMessageEditor and its recency provider', () => {
  test('rendered with no provider above it, it fails loud rather than quietly losing the @ order', () => {
    expect(() => renderWithI18n(editor())).toThrow(/requires MentionRecencyContext/);
  });

  test('under an explicit provider the real, unmocked editor mounts without a single console error', () => {
    renderWithI18n(
      <MentionRecencyContext value={EMPTY_MENTION_RECENCY}>{editor()}</MentionRecencyContext>,
    );

    expect(screen.getByRole('textbox', { name: 'Edit and send again' }).textContent).toBe(
      'try again',
    );
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
