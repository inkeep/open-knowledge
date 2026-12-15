import { cleanup, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
} from './CommentMentionInput';

vi.mock('@/components/emoji-picker', async () => {
  const { Button } = await import('@/components/ui/base-button');
  const { Input } = await import('@/components/ui/input');
  return {
    FrimousseEmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
      <div className="flex h-[326px] w-[320px] flex-col gap-2 p-2">
        <Input placeholder="Search emoji" />
        <Button
          type="button"
          variant="ghost"
          aria-label="Party popper"
          onClick={() => onSelect('🎉')}
        >
          🎉
        </Button>
      </div>
    ),
  };
});

vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPages: async () => [
    { docName: 'notes/plan', title: 'Plan', path: 'notes/plan.md', kind: 'page' },
    { docName: 'notes', title: 'Notes', path: 'notes', kind: 'folder' },
  ],
}));

afterEach(() => {
  cleanup();
});

function FloatingCard() {
  const inputRef = useRef<CommentMentionInputHandle>(null);
  return (
    <div className="fixed inset-x-0 top-0 z-[60] h-[600px] w-88 bg-popover p-3">
      <CommentMentionInput
        inputRef={inputRef}
        value=""
        mentions={[]}
        onChange={() => {}}
        onSubmit={() => {}}
        ariaLabel="Comment"
        placeholder="Comment"
      />
      <CommentEmojiButton inputRef={inputRef} />
    </div>
  );
}

function renderInFloatingCard() {
  return renderWithI18n(<FloatingCard />);
}

async function openEmojiPicker() {
  await userEvent.click(screen.getByRole('button', { name: 'Emoji' }));
  return screen.findByRole('dialog', { name: 'Emoji picker' });
}

test('the emoji picker opens above the floating comment card', async () => {
  renderInFloatingCard();

  const picker = await openEmojiPicker();

  const box = picker.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  expect(hit !== null && picker.contains(hit)).toBe(true);
});

test('opening the emoji picker puts focus in its search field', async () => {
  renderInFloatingCard();

  await openEmojiPicker();

  const search = screen.getByPlaceholderText('Search emoji');
  await waitFor(() => expect(document.activeElement).toBe(search));
});

test('Escape closes the emoji picker and returns focus to the comment', async () => {
  renderInFloatingCard();
  await openEmojiPicker();

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  const comment = screen.getByRole('textbox', { name: 'Comment' });
  await waitFor(() => expect(comment.contains(document.activeElement)).toBe(true));
});

test('choosing an emoji puts it in the comment and returns focus there', async () => {
  renderInFloatingCard();
  await openEmojiPicker();

  await userEvent.click(screen.getByRole('button', { name: 'Party popper' }));

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  const comment = screen.getByRole('textbox', { name: 'Comment' });
  expect(comment.textContent).toContain('🎉');
  await waitFor(() => expect(comment.contains(document.activeElement)).toBe(true));
});

test('formats Markdown, links and code blocks in the comment composer', async () => {
  renderWithI18n(
    <CommentMentionInput
      value={'**Review** https://example.com\n\n- ✅ Ready\n\n```ts\nconst timeoutMs = 5000;\n```'}
      mentions={[]}
      onChange={() => {}}
      onSubmit={() => {}}
      ariaLabel="Markdown comment"
      placeholder="Comment"
    />,
  );
  const field = await screen.findByRole('textbox', { name: 'Markdown comment' });
  expect(field.querySelector('strong')?.textContent).toBe('Review');
  expect(field.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  expect(field.querySelector('li')?.textContent).toBe('✅ Ready');
  expect(field.querySelector('pre > code')?.textContent).toBe('const timeoutMs = 5000;');
});

function UnsharedComment({
  initialBody = '',
  audience = 'private',
  focusAt = 'end',
}: {
  initialBody?: string;
  audience?: string;
  focusAt?: 'start' | 'end';
}) {
  const [body, setBody] = useState(initialBody);
  return (
    <CommentMentionInput
      value={body}
      mentions={[]}
      onChange={(next) => setBody(next.body)}
      onSubmit={() => {}}
      audience={audience}
      focusOnMount={focusAt}
      ariaLabel="Unshared comment"
      placeholder="Comment"
    />
  );
}

test('typing @ in a private Cloud comment offers files and explains the people restriction', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await userEvent.type(field, 'Hi @');

  expect((await screen.findByRole('status')).textContent).toContain(
    'People can only be mentioned in comments visible to Everyone.',
  );
  expect(await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' })).toBeTruthy();
  expect(screen.getAllByRole('option')).toHaveLength(1);
});

test('pressing the mention list outside its options keeps the mention being typed in the middle of a comment', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment initialBody="end" focusAt="start" />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('Hi @');
  await waitFor(() => expect(field.textContent).toBe('Hi @end'));
  const option = await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' });
  const list = option.closest<HTMLElement>('.bg-popover');
  if (list === null) throw new Error('the mention option is not in its list');

  await page.elementLocator(list).click({ position: { x: 2, y: 2 } });

  expect(screen.getByRole('option', { name: 'Mention Plan (notes/plan.md)' })).toBeTruthy();
  expect(field.textContent).toBe('Hi @end');
  expect(field.contains(document.activeElement)).toBe(true);
});

test('typing @ in a Cloud comment whose audience this build does not know offers files without saying only you can see it', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment audience="workspace" />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await userEvent.type(field, 'Hi @');

  expect(await screen.findByRole('option', { name: 'Mention Plan (notes/plan.md)' })).toBeTruthy();
  expect(screen.getAllByRole('option')).toHaveLength(1);
  expect(screen.queryByRole('status')).toBeNull();
});

test('a private formatted Cloud comment derives the mention hint from the visible caret', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment initialBody="**Hi** @" />);

  expect((await screen.findByRole('status')).textContent).toContain(
    'People can only be mentioned in comments visible to Everyone.',
  );
});
