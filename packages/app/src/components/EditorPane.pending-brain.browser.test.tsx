import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorModeToggle } from './EditorModeToggle';

const MODE_KEY = 'ok-editor-mode-v1';
const provider = { document: new Y.Doc() };

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  const context = () => ({
    activeDocName: 'notes',
    collabUrl: 'ws://test',
    activeProvider: provider,
  });
  return { ...actual, useDocumentContext: context, useOptionalDocumentContext: context };
});
const promotePreviewTab = vi.fn();
vi.doMock('@/editor/preview-tab-promotion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/preview-tab-promotion')>();
  return { ...actual, requestPreviewTabPromotion: promotePreviewTab };
});
vi.doMock('./EditorArea', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorArea')>();
  return {
    ...actual,
    EditorArea: ({
      editorMode,
      onModeChange,
    }: {
      editorMode: EditorModeValue;
      onModeChange: (mode: EditorModeValue) => void;
    }) => <EditorModeToggle isSourceMode={editorMode === 'source'} onModeChange={onModeChange} />,
  };
});
vi.doMock('./acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acp/AgentThreadClientBinder')>();
  return { ...actual, AgentThreadClientBinder: () => null };
});
vi.doMock('./SessionsHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionsHost')>();
  return { ...actual, SessionsHost: () => null };
});

const { EditorPane } = await import('./EditorPane');

beforeEach(() => {
  localStorage.setItem(MODE_KEY, 'source');
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  promotePreviewTab.mockClear();
  __resetLocalMenuActionBusForTests();
  act(() => presentPendingBrain(null));
  localStorage.removeItem(MODE_KEY);
});

const HELD_TOAST = {
  type: 'info',
  title: 'Markdown source',
  description: 'Available when setup finishes.',
};

async function expectHeldAfter(route: () => Promise<void> | void) {
  act(() => {
    toast.clearAll();
  });
  await vi.waitFor(() => expect(shownNotices()).toEqual([]));
  await route();
  await vi.waitFor(() => expect(shownNotices()).toEqual([HELD_TOAST]));
}

test('with source saved and the Brain being set up, the pane opens the visual editor, holds every route into source with the reason, and stays visual when setup finishes', async () => {
  act(() => presentPendingBrain('brain-being-set-up'));
  renderWithI18n(
    <TooltipProvider>
      <EditorPane />
      <BaseToaster />
    </TooltipProvider>,
  );
  const toggle = await screen.findByRole('button', { name: 'Markdown editor' });
  expect(toggle).toHaveAttribute('aria-pressed', 'false');

  await expectHeldAfter(() => userEvent.keyboard('{Control>}{Alt>}[KeyM]{/Alt}{/Control}'));
  await expectHeldAfter(() => userEvent.keyboard('{Control>}{Alt>}[KeyE]{/Alt}{/Control}'));
  await expectHeldAfter(() => act(() => emitLocalMenuAction('toggle-source')));

  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(localStorage.getItem(MODE_KEY)).toBe('source');
  expect(promotePreviewTab).not.toHaveBeenCalled();

  act(() => presentPendingBrain(null));
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(localStorage.getItem(MODE_KEY)).toBe('source');

  await userEvent.keyboard('{Control>}{Alt>}[KeyM]{/Alt}{/Control}');
  expect(toggle).toHaveAttribute('aria-pressed', 'true');
});
