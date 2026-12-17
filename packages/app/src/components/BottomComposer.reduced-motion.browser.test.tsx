import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SUGGESTION_FADE_MS, SUGGESTION_HOLD_MS } from '@/hooks/use-rotating-suggestion';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { transitionsSettled } from '../../tests/foundation/controlled-time.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
}));
vi.mock('@/hooks/use-selection-context', () => ({
  useSelectionContext: () => null,
  usePublishFrontmatterSelection: () => {},
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({
    states: {
      'claude-code': { installed: true },
      codex: { installed: true },
      cursor: { installed: true },
    },
    refresh: () => Promise.resolve(),
  }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));

let query: QueryClient;

async function setReducedMotion(value: 'reduce' | 'no-preference'): Promise<void> {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function renderComposer(
  props: { documentPath?: string; surface?: 'wysiwyg'; folderPath?: string } = {
    documentPath: 'notes',
    surface: 'wysiwyg',
  },
) {
  return render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <div className="relative h-64 w-[40rem]">
            <BottomComposer {...props} />
          </div>
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function paintedPlaceholder(): { text: string | null; opacity: string | null } {
  const overlay = document.querySelector<HTMLElement>(
    '[data-testid="ask-ai-composer-placeholder"]',
  );
  if (overlay === null) return { text: null, opacity: null };
  const phrase = overlay.querySelector<HTMLElement>('[data-rotating-placeholder]');
  if (phrase === null) return { text: null, opacity: getComputedStyle(overlay).opacity };
  const content = getComputedStyle(phrase, '::before').content;
  const text = content.startsWith('"') && content.endsWith('"') ? JSON.parse(content) : null;
  return { text, opacity: getComputedStyle(overlay).opacity };
}

async function settledPlaceholder(): Promise<{ text: string | null; opacity: string | null }> {
  await transitionsSettled();
  return paintedPlaceholder();
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function advanceOneCycle(): void {
  advance(SUGGESTION_HOLD_MS);
  advance(SUGGESTION_FADE_MS);
}

beforeEach(() => {
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  query.clear();
  setComposerDraftDoc(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('Ask AI composer reduced-motion placeholder', () => {
  test('shows a static Ask AI placeholder without rotating in document mode under reduced motion', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setReducedMotion('reduce');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    renderComposer({ documentPath: 'notes', surface: 'wysiwyg' });

    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });

    advance(SUGGESTION_HOLD_MS);
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });

    advance(SUGGESTION_FADE_MS);
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });

    advanceOneCycle();
    advanceOneCycle();
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });

    vi.useRealTimers();
    const input = page.getByRole('textbox', { name: 'Ask AI' });
    await input.click();
    await userEvent.type(input, 'summarize this');
    await expect.poll(() => paintedPlaceholder().text).toBeNull();
  });

  test('shows the same static Ask AI placeholder in folder overview mode', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setReducedMotion('reduce');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const folderView = renderComposer({ folderPath: 'specs/roadmap' });
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });
    advance(SUGGESTION_HOLD_MS);
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });
    advance(SUGGESTION_FADE_MS);
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });
    folderView.unmount();
  });

  test('rotates example prompts under normal motion and switches cleanly when reduced motion toggles', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setReducedMotion('no-preference');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    renderComposer({ documentPath: 'notes', surface: 'wysiwyg' });

    expect(await settledPlaceholder()).toEqual({
      text: 'Research the extinction of flightless birds',
      opacity: '1',
    });

    advance(SUGGESTION_HOLD_MS);
    expect(await settledPlaceholder()).toEqual({
      text: 'Research the extinction of flightless birds',
      opacity: '0',
    });

    advance(SUGGESTION_FADE_MS);
    expect(await settledPlaceholder()).toEqual({
      text: 'Condense my AGENTS.md file to less than 40k characters',
      opacity: '1',
    });

    await setReducedMotion('reduce');
    await expect.poll(() => paintedPlaceholder().text).toBe('Ask AI');

    advance(SUGGESTION_HOLD_MS);
    expect(await settledPlaceholder()).toEqual({ text: 'Ask AI', opacity: '1' });

    await setReducedMotion('no-preference');
    await expect
      .poll(() => paintedPlaceholder().text)
      .toBe('Research the extinction of flightless birds');

    advanceOneCycle();
    expect(await settledPlaceholder()).toEqual({
      text: 'Condense my AGENTS.md file to less than 40k characters',
      opacity: '1',
    });
  });
});
