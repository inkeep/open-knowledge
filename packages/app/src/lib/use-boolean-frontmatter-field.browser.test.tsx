import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { useBooleanFrontmatterField } from './use-boolean-frontmatter-field';

const documents: Y.Doc[] = [];

afterEach(() => {
  cleanup();
  for (const document of documents.splice(0)) document.destroy();
});

function providerWith(source: string) {
  const document = new Y.Doc();
  documents.push(document);
  document.getText('source').insert(0, source);
  const syncedListeners = new Set<() => void>();
  const provider = {
    document,
    on(_event: 'synced', listener: () => void) {
      syncedListeners.add(listener);
    },
    off(_event: 'synced', listener: () => void) {
      syncedListeners.delete(listener);
    },
  } as unknown as HocuspocusProvider;
  return { provider, syncedListeners };
}

function frontmatterParses(provider: HocuspocusProvider): boolean {
  const binding = bindFrontmatterDoc(provider);
  const parses = binding.current().parseError === undefined;
  binding.dispose();
  return parses;
}

function Reader({
  provider,
  label,
  committed,
  active = true,
}: {
  provider: HocuspocusProvider;
  label: string;
  committed?: boolean[];
  active?: boolean;
}) {
  const deck = useBooleanFrontmatterField(provider, 'slides', active);
  useLayoutEffect(() => {
    committed?.push(deck);
  });
  return <p data-testid={label}>{String(deck)}</p>;
}

test('a reader that returns to a deck whose frontmatter does not parse gets the same answer as the reader that stayed on it', () => {
  const { provider: deck } = providerWith('---\nslides: true\n---\n# Deck\n');
  const { provider: page } = providerWith('---\ntitle: Notes\n---\nbody\n');
  const readers = (paneProvider: HocuspocusProvider) => (
    <>
      <Reader provider={deck} label="entry" />
      <Reader provider={paneProvider} label="pane" />
    </>
  );
  const { rerender } = render(readers(deck));
  expect(screen.getByTestId('pane').textContent).toBe('true');

  rerender(readers(page));
  expect(screen.getByTestId('pane').textContent).toBe('false');

  const source = deck.document.getText('source');
  act(() => {
    source.insert(source.toString().indexOf('slides: true') + 'slides: true'.length, '\nl');
  });
  expect(frontmatterParses(deck)).toBe(false);
  expect(screen.getByTestId('entry').textContent).toBe('true');

  rerender(readers(deck));
  expect({
    entry: screen.getByTestId('entry').textContent,
    pane: screen.getByTestId('pane').textContent,
  }).toEqual({ entry: 'true', pane: 'true' });
});

test('a reader moved from a deck to a page never commits the deck answer for the page', () => {
  const { provider: deck } = providerWith('---\nslides: true\n---\n# Deck\n');
  const { provider: page } = providerWith('---\ntitle: Notes\n---\nbody\n');
  const committed: boolean[] = [];
  const { rerender } = render(<Reader provider={deck} label="pane" committed={committed} />);
  expect(committed).toEqual([true]);

  committed.length = 0;
  rerender(<Reader provider={page} label="pane" committed={committed} />);

  expect(committed.length).toBeGreaterThan(0);
  expect(committed).not.toContain(true);
});

const deckSource = '---\nslides: true\n---\nbody\n';
const pageSource = '---\ntitle: Notes\n---\nbody\n';

function patchSlides(provider: HocuspocusProvider, value: boolean | null) {
  const writer = bindFrontmatterDoc(provider);
  try {
    expect(writer.patch({ slides: value }).ok).toBe(true);
  } finally {
    writer.dispose();
  }
}

function readFlag() {
  return screen.getByTestId('flag').textContent;
}

describe('useBooleanFrontmatterField — strict boolean identity', () => {
  test.each([
    ['the YAML boolean true reports true', deckSource, 'true'],
    ['the string "true" reports false', '---\nslides: "true"\n---\nbody\n', 'false'],
    ['the number 1 reports false', '---\nslides: 1\n---\nbody\n', 'false'],
    ['an absent key reports false', pageSource, 'false'],
    ['a document with no frontmatter reports false', 'just body text\n', 'false'],
  ] as const)('%s', (_title, source, expected) => {
    const { provider } = providerWith(source);
    render(<Reader provider={provider} label="flag" />);

    expect(readFlag()).toBe(expected);
  });
});

describe('useBooleanFrontmatterField — live updates', () => {
  test('adding slides: true flips the flag without remount', () => {
    const { provider } = providerWith(pageSource);
    render(<Reader provider={provider} label="flag" />);
    expect(readFlag()).toBe('false');

    act(() => patchSlides(provider, true));

    expect(readFlag()).toBe('true');
  });

  test('removing the slides key clears the flag without remount', () => {
    const { provider } = providerWith(deckSource);
    render(<Reader provider={provider} label="flag" />);
    expect(readFlag()).toBe('true');

    act(() => patchSlides(provider, null));

    expect(readFlag()).toBe('false');
  });
});

describe('useBooleanFrontmatterField — teardown', () => {
  test('an inactive field owns no subscription and adopts the current flag when enabled', () => {
    const { provider, syncedListeners } = providerWith(deckSource);
    const { rerender } = render(<Reader provider={provider} label="flag" active={false} />);
    expect(readFlag()).toBe('false');
    expect(syncedListeners.size).toBe(0);

    rerender(<Reader provider={provider} label="flag" />);
    expect(readFlag()).toBe('true');
    expect(syncedListeners.size).toBe(1);

    rerender(<Reader provider={provider} label="flag" active={false} />);
    expect(readFlag()).toBe('false');
    expect(syncedListeners.size).toBe(0);
  });

  test('unmount disposes the binding so no observer remains', () => {
    const { provider, syncedListeners } = providerWith(deckSource);
    const { unmount } = render(<Reader provider={provider} label="flag" />);
    expect(readFlag()).toBe('true');
    expect(syncedListeners.size).toBe(1);

    unmount();

    expect(syncedListeners.size).toBe(0);
  });

  test('a remounted reader sees a frontmatter edit made while it was unmounted', () => {
    const { provider } = providerWith(deckSource);
    const { unmount } = render(<Reader provider={provider} label="flag" />);
    expect(readFlag()).toBe('true');

    unmount();
    act(() => patchSlides(provider, false));

    render(<Reader provider={provider} label="flag" />);
    expect(readFlag()).toBe('false');
  });
});
