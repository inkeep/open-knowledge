import { act, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ViewInSourceBubbleButton } from '@/editor/bubble-menu/ViewInSourceBubbleButton';
import { useHeldEditorMode } from '@/editor/use-editor-mode';
import { EMPTY_STATS } from '@/lib/document-stats';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorFooter } from './EditorFooter';
import { EditorModeToggle } from './EditorModeToggle';

const brainId = '11111111-2222-4333-8444-555555555555';
const unmounts: (() => void)[] = [];

function show(ui: React.ReactElement) {
  const view = renderWithI18n(<TooltipProvider>{ui}</TooltipProvider>);
  unmounts.push(() => view.unmount());
  return view;
}

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  act(() => presentPendingBrain(null));
});

function ModeToggleWithPreference() {
  const [mode, setMode] = useState<'wysiwyg' | 'source'>('wysiwyg');
  return <EditorModeToggle isSourceMode={mode === 'source'} onModeChange={setMode} />;
}

test('the Markdown editor toggle stays in the tab order during setup and works once the brain is ready', async () => {
  act(() => presentPendingBrain(brainId));
  show(<ModeToggleWithPreference />);

  const toggle = page.getByRole('button', { name: 'Markdown editor', exact: true });
  await expect.element(toggle).toHaveAttribute('aria-disabled', 'true');
  await expect.element(toggle).toHaveAccessibleDescription('Available when setup finishes.');
  await userEvent.tab();
  await expect.element(toggle).toHaveFocus();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Available when setup finishes.');
  await userEvent.keyboard(' ');
  expect(toggle.element()).toHaveAttribute('aria-pressed', 'false');

  act(() => presentPendingBrain(null));
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard(' ');
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'true');
});

function ModeSwitcher({ persisted }: { persisted: 'wysiwyg' | 'source' }) {
  const [mode, choose] = useHeldEditorMode(persisted);
  return (
    <>
      <EditorModeToggle isSourceMode={mode === 'source'} onModeChange={choose} />
      <Button type="button" onClick={() => choose('source')}>
        Ask for source
      </Button>
    </>
  );
}

test('a page opened in a Brain being set up shows the visual editor even when source was last used, and stays in it when setup finishes', () => {
  act(() => presentPendingBrain(brainId));
  show(<ModeSwitcher persisted="source" />);

  const toggle = screen.getByRole('button', { name: 'Markdown editor' });
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(toggle).toHaveAttribute('aria-disabled', 'true');

  act(() => presentPendingBrain(null));
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(toggle).not.toHaveAttribute('aria-disabled', 'true');
});

test('asking for source while the Brain is set up keeps the visual editor, also after setup finishes', async () => {
  act(() => presentPendingBrain(brainId));
  show(<ModeSwitcher persisted="wysiwyg" />);
  const toggle = screen.getByRole('button', { name: 'Markdown editor' });

  await userEvent.click(screen.getByRole('button', { name: 'Ask for source' }));
  expect(toggle).toHaveAttribute('aria-pressed', 'false');

  act(() => presentPendingBrain(null));
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
});

test('the selection menu offers View in source only once setup finishes', () => {
  act(() => presentPendingBrain(brainId));
  show(<ViewInSourceBubbleButton editor={{} as Editor} />);

  expect(screen.queryByRole('button', { name: 'View in source markdown' })).toBeNull();

  act(() => presentPendingBrain(null));
  expect(screen.getByRole('button', { name: 'View in source markdown' })).toBeVisible();
});

test('the word count is withheld while the Brain is set up, keeping the status bar in place', () => {
  const stats = { ...EMPTY_STATS, words: 3, chars: 15 };
  const view = show(<EditorFooter stats={stats} statsWithheld />);

  expect(screen.getByRole('region', { name: 'Editor status bar' }).textContent).not.toContain(
    'words',
  );

  view.rerender(
    <TooltipProvider>
      <EditorFooter stats={stats} />
    </TooltipProvider>,
  );
  expect(screen.getByRole('region', { name: 'Document statistics' }).textContent).toContain(
    'words',
  );
});
