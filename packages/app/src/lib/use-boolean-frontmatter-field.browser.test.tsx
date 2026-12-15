import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { useBooleanFrontmatterField } from './use-boolean-frontmatter-field';

const documents: Y.Doc[] = [];

afterEach(() => {
  cleanup();
  for (const document of documents.splice(0)) document.destroy();
});

function providerWith(source: string): HocuspocusProvider {
  const document = new Y.Doc();
  documents.push(document);
  document.getText('source').insert(0, source);
  return { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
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
}: {
  provider: HocuspocusProvider;
  label: string;
  committed?: boolean[];
}) {
  const deck = useBooleanFrontmatterField(provider, 'slides');
  useLayoutEffect(() => {
    committed?.push(deck);
  });
  return <p data-testid={label}>{String(deck)}</p>;
}

test('a reader that returns to a deck whose frontmatter does not parse gets the same answer as the reader that stayed on it', () => {
  const deck = providerWith('---\nslides: true\n---\n# Deck\n');
  const page = providerWith('---\ntitle: Notes\n---\nbody\n');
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
  const deck = providerWith('---\nslides: true\n---\n# Deck\n');
  const page = providerWith('---\ntitle: Notes\n---\nbody\n');
  const committed: boolean[] = [];
  const { rerender } = render(<Reader provider={deck} label="pane" committed={committed} />);
  expect(committed).toEqual([true]);

  committed.length = 0;
  rerender(<Reader provider={page} label="pane" committed={committed} />);

  expect(committed.length).toBeGreaterThan(0);
  expect(committed).not.toContain(true);
});
