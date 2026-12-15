import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { SlidePreviewCopy } from '@inkeep/openknowledge-core/slides-preview';
import { type Tracer, trace } from '@opentelemetry/api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkSlidesOpenResult } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SlidesToolbarControls } from './SlidesToolbarControls';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const documents: Y.Doc[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function deckProvider(documentId = 'deck'): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
  documents.push(document);
  document.getText('source').insert(0, '---\nslides: true\n---\nbody\n');
  return { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
}

function frontmatterParses(provider: HocuspocusProvider): boolean {
  const binding = bindFrontmatterDoc(provider);
  const parses = binding.current().parseError === undefined;
  binding.dispose();
  return parses;
}

function showLocalBrain(open: (documentId: string) => Promise<OkSlidesOpenResult>) {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    server: 'http://127.0.0.1:52011',
    name: 'proj',
    folder: '/proj',
  });
  const openSpy = vi.fn((documentId: string, _copy: SlidePreviewCopy) => open(documentId));
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'darwin',
    slides: { openCloud: openSpy },
  };
  return openSpy;
}

function controls(provider: HocuspocusProvider) {
  return (
    <>
      <TooltipProvider>
        <SlidesToolbarControls provider={provider} />
      </TooltipProvider>
      <BaseToaster />
    </>
  );
}

function renderDeck() {
  return renderWithI18n(controls(deckProvider()));
}

function recordedSpans(): string[] {
  const spanNames: string[] = [];
  const getTracerSpy = vi.spyOn(trace, 'getTracer').mockImplementation(
    () =>
      ({
        startSpan: (name: string) => {
          spanNames.push(name);
          return { end: () => undefined };
        },
      }) as unknown as Tracer,
  );
  onTestFinished(() => getTracerSpy.mockRestore());
  return spanNames;
}

afterEach(async () => {
  act(() => {
    toast.clearAll();
  });
  cleanup();
  setBrainRuntime(false);
  switchBrainScope({ brainPath: null });
  for (const document of documents.splice(0)) document.destroy();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

test('cloud presentation double clicks share one pending open and expose busy state', async () => {
  setBrainRuntime(true);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://app.example')), accountId: 'a-1' },
      workspaceId: 'w-1',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud brain',
  });
  const pending = Promise.withResolvers<OkSlidesOpenResult>();
  onTestFinished(() => pending.resolve({ kind: 'open', ok: true }));
  const openCloud = vi.fn((_documentId: string) => pending.promise);
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'darwin',
    slides: { openCloud },
  };
  renderWithI18n(controls(deckProvider()));

  const action = await screen.findByTestId('slides-toolbar-action');
  await userEvent.dblClick(action);

  expect(openCloud).toHaveBeenCalledTimes(1);
  expect(openCloud.mock.calls[0]?.[0]).toBe('deck');
  expect(action).toHaveAttribute('aria-busy', 'true');
  await act(async () => pending.resolve({ kind: 'open', ok: true }));
  await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'false'));
});

describe('SlidesToolbarControls — visibility', () => {
  test('a document offers Open in Slidev once slides: true is added, without remount', async () => {
    showLocalBrain(async () => ({ kind: 'open', ok: true }));
    const document = new Y.Doc();
    documents.push(document);
    document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'deck');
    document.getText('source').insert(0, '---\ntitle: Notes\n---\nbody\n');
    const provider = { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
    renderWithI18n(controls(provider));
    expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();

    act(() => {
      const writer = bindFrontmatterDoc(provider);
      writer.patch({ slides: true });
      writer.dispose();
    });

    expect(await screen.findByRole('button', { name: 'Open in Slidev' })).toBeVisible();
  });
});

describe('SlidesToolbarControls — visibility while frontmatter does not parse', () => {
  test('Open in Slidev stays offered while a frontmatter line is typed one key at a time', async () => {
    showLocalBrain(async () => ({ kind: 'open', ok: true }));
    const provider = deckProvider();
    renderWithI18n(controls(provider));
    expect(await screen.findByRole('button', { name: 'Open in Slidev' })).toBeVisible();

    const source = provider.document.getText('source');
    const at = source.toString().indexOf('slides: true') + 'slides: true'.length;
    const keys = '\nlayout: cover';
    let sawUnparseableFrontmatter = false;
    for (const [index, key] of [...keys].entries()) {
      act(() => {
        source.insert(at + index, key);
      });
      if (!frontmatterParses(provider)) sawUnparseableFrontmatter = true;
      const typed = JSON.stringify(keys.slice(0, index + 1));
      expect(screen.queryByTestId('slides-toolbar-action'), `after ${typed}`).not.toBeNull();
    }
    expect(sawUnparseableFrontmatter).toBe(true);
  });

  test('a document whose frontmatter does not parse does not inherit Open in Slidev from the deck shown before it', async () => {
    showLocalBrain(async () => ({ kind: 'open', ok: true }));
    const { rerender } = renderWithI18n(controls(deckProvider()));
    expect(await screen.findByRole('button', { name: 'Open in Slidev' })).toBeVisible();

    const broken = new Y.Doc();
    documents.push(broken);
    broken.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'broken');
    broken.getText('source').insert(0, '---\nslides: true\nl\n---\nbody\n');
    const brokenProvider = {
      document: broken,
      on: () => {},
      off: () => {},
    } as unknown as HocuspocusProvider;
    expect(frontmatterParses(brokenProvider)).toBe(false);
    rerender(controls(brokenProvider));

    await expect.poll(() => screen.queryByTestId('slides-toolbar-action')).toBeNull();
  });
});

describe('SlidesToolbarControls — activation', () => {
  test('activating the action on a local brain deck opens the managed presentation by document ID', async () => {
    const openSpy = showLocalBrain(async () => ({ kind: 'open', ok: true }));
    renderDeck();

    await userEvent.click(await screen.findByTestId('slides-toolbar-action'));

    await waitFor(() => expect(openSpy).toHaveBeenCalledOnce());
    expect(openSpy.mock.calls[0]?.[0]).toBe('deck');
    expect(openSpy.mock.calls[0]?.[1]).toMatchObject({ title: 'Slide preview' });
  });

  test('one in-flight open reports busy progress and suppresses duplicate activation', async () => {
    const spanNames = recordedSpans();
    const pending = Promise.withResolvers<OkSlidesOpenResult>();
    onTestFinished(() => pending.resolve({ kind: 'open', ok: true }));
    const openSpy = showLocalBrain(() => pending.promise);
    renderDeck();

    const action = await screen.findByTestId('slides-toolbar-action');
    await userEvent.click(action);
    await userEvent.click(action);

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(spanNames.filter((name) => name === 'ok.slides.opened')).toHaveLength(1);
    expect(action).toHaveAttribute('aria-busy', 'true');
    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: null, title: 'Opening...', description: null }]),
    );

    await act(async () => pending.resolve({ kind: 'open', ok: true }));
    await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'false'));
    await waitFor(() => expect(shownNotices()).toEqual([]));
  });

  test.each([
    { reason: 'load-failed', retry: true },
    { reason: 'invalid-path', retry: false },
  ] as const)('a $reason open surfaces the open-failure message', async ({ reason, retry }) => {
    showLocalBrain(async () => ({ kind: 'open', ok: false, reason }));
    renderDeck();

    await userEvent.click(await screen.findByTestId('slides-toolbar-action'));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't open this document in Slidev.", description: null },
      ]),
    );
    expect(screen.queryAllByRole('button', { name: 'Try again' })).toHaveLength(retry ? 1 : 0);
  });

  test('a refusal arriving after leaving the brain cannot offer its deck again', async () => {
    const pending = Promise.withResolvers<OkSlidesOpenResult>();
    onTestFinished(() => pending.resolve({ kind: 'open', ok: false, reason: 'cancelled' }));
    showLocalBrain(() => pending.promise);
    renderDeck();
    const action = await screen.findByRole('button', { name: 'Open in Slidev' });
    await userEvent.click(action);
    await waitFor(() => expect(shownNotices().map((item) => item.title)).toEqual(['Opening...']));

    act(() => switchBrainScope({ brainPath: null }));
    await act(async () => pending.resolve({ kind: 'open', ok: false, reason: 'load-failed' }));
    expect(action).toHaveAttribute('aria-busy', 'false');
    expect(shownNotices()).toEqual([]);
  });

  test('retry keeps the failed path without blocking another deck', async () => {
    const spanNames = recordedSpans();
    const retryOpen = Promise.withResolvers<OkSlidesOpenResult>();
    const deckBOpen = Promise.withResolvers<OkSlidesOpenResult>();
    onTestFinished(() => {
      retryOpen.resolve({ kind: 'open', ok: true });
      deckBOpen.resolve({ kind: 'open', ok: true });
    });
    let attempts = 0;
    const openSpy = showLocalBrain((documentId) => {
      attempts += 1;
      if (attempts === 1)
        return Promise.resolve({ kind: 'open', ok: false, reason: 'load-failed' });
      return documentId === 'deck-a' ? retryOpen.promise : deckBOpen.promise;
    });
    const view = renderWithI18n(controls(deckProvider('deck-a')));

    await userEvent.click(await screen.findByTestId('slides-toolbar-action'));
    const retry = await screen.findByRole('button', { name: 'Try again' });

    view.rerender(controls(deckProvider('deck-b')));
    await userEvent.click(retry);

    const action = await screen.findByTestId('slides-toolbar-action');
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
    expect(action).toHaveAttribute('aria-busy', 'false');
    await userEvent.click(action);

    expect(openSpy.mock.calls.map(([documentId]) => documentId)).toEqual([
      'deck-a',
      'deck-a',
      'deck-b',
    ]);
    expect(spanNames.filter((name) => name === 'ok.slides.opened')).toHaveLength(2);
    expect(action).toHaveAttribute('aria-busy', 'true');

    await act(async () => retryOpen.resolve({ kind: 'open', ok: true }));
    expect(action).toHaveAttribute('aria-busy', 'true');
    await act(async () => deckBOpen.resolve({ kind: 'open', ok: true }));
    await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'false'));
  });

  test('closing the hidden window cancels progress without showing an error', async () => {
    const pending = Promise.withResolvers<OkSlidesOpenResult>();
    onTestFinished(() => pending.resolve({ kind: 'open', ok: false, reason: 'cancelled' }));
    showLocalBrain(() => pending.promise);
    renderDeck();

    const action = await screen.findByTestId('slides-toolbar-action');
    await userEvent.click(action);
    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: null, title: 'Opening...', description: null }]),
    );

    await act(async () => pending.resolve({ kind: 'open', ok: false, reason: 'cancelled' }));

    await waitFor(() => expect(shownNotices()).toEqual([]));
    expect(action).toHaveAttribute('aria-busy', 'false');
  });

  test('an open that rejects at the IPC boundary surfaces an error and logs the cause', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());
    showLocalBrain(() => Promise.reject(new Error('transport failed')));
    renderDeck();

    await userEvent.click(await screen.findByTestId('slides-toolbar-action'));

    await waitFor(() => expect(shownNotices().map((shown) => shown.type)).toEqual(['error']));
    expect(warnSpy).toHaveBeenCalledWith('[slides] open dispatch failed:', expect.any(Error));
  });
});
