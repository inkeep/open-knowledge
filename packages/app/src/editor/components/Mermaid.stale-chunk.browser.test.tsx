import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { MermaidView } from './Mermaid';

const lazyLoad = vi.hoisted(() => ({
  failure: null as Error | null,
  renderFailure: new Error('unset'),
}));

vi.mock('@/lib/mermaid-renderer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/mermaid-renderer')>()),
  loadMermaid: async () => {
    if (lazyLoad.failure) throw lazyLoad.failure;
    return {
      initialize: () => {},
      parse: () => Promise.resolve({}),
      render: () => Promise.reject(lazyLoad.renderFailure),
    };
  },
}));

const STALE_CHUNK_URL = 'https://app.example/assets/mermaid.core-abc.js';
const STALE_DIAGRAM_URL = 'https://app.example/assets/flowDiagram-v2-xyz.js';
const CHART = 'graph TD\n  A --> B';

afterEach(() => {
  cleanup();
  lazyLoad.failure = null;
});

function staleChunk(url: string): TypeError {
  return new TypeError(`Failed to fetch dynamically imported module: ${url}`);
}

test('a Mermaid chunk that fails to load after a deploy offers Reload instead of the module URL', async () => {
  lazyLoad.failure = staleChunk(STALE_CHUNK_URL);
  const view = renderWithI18n(<MermaidView chart={CHART} />);

  const alert = await view.findByRole('alert');
  expect(alert.textContent).toContain("Couldn't load part of the app");
  expect(alert.textContent).toContain(
    'A newer version may have been deployed since this tab opened.',
  );
  expect(view.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(alert.textContent).not.toContain(STALE_CHUNK_URL);
  expect(alert.textContent).not.toContain('Mermaid diagram failed to render.');
  expect(view.container.querySelector(`[title*="${STALE_CHUNK_URL}"]`)).toBeNull();
});

test('a diagram type whose chunk fails to load while rendering offers Reload instead of the module URL', async () => {
  lazyLoad.renderFailure = staleChunk(STALE_DIAGRAM_URL);
  const view = renderWithI18n(<MermaidView chart={CHART} />);

  const alert = await view.findByRole('alert', {}, { timeout: 5_000 });
  expect(alert.textContent).toContain("Couldn't load part of the app");
  expect(view.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(alert.textContent).not.toContain(STALE_DIAGRAM_URL);
  expect(view.container.querySelector(`[title*="${STALE_DIAGRAM_URL}"]`)).toBeNull();
});

test('a Mermaid syntax error while rendering still shows its own message', async () => {
  lazyLoad.renderFailure = new Error("Parse error on line 2: Expecting 'SEMI', got 'EOF'");
  const view = renderWithI18n(<MermaidView chart={CHART} />);

  const alert = await view.findByRole('alert', {}, { timeout: 5_000 });
  expect(alert.textContent).toContain('Mermaid diagram failed to render.');
  expect(alert.textContent).toContain('Parse error on line 2');
  expect(view.queryByRole('button', { name: 'Reload' })).toBeNull();
});

test('a Mermaid load failure that is not a stale chunk still shows its own message', async () => {
  lazyLoad.failure = new Error('boom');
  const view = renderWithI18n(<MermaidView chart={CHART} />);

  const alert = await view.findByRole('alert');
  expect(alert.textContent).toContain('Mermaid diagram failed to render.');
  expect(alert.textContent).toContain('boom');
  expect(view.queryByRole('button', { name: 'Reload' })).toBeNull();
});

test('editing the chart after a stale-chunk failure loads the diagram again', async () => {
  lazyLoad.failure = staleChunk(STALE_CHUNK_URL);
  const view = renderWithI18n(<MermaidView chart={CHART} />);
  await view.findByRole('button', { name: 'Reload' });

  lazyLoad.failure = new Error('boom');
  view.rerender(<MermaidView chart={`${CHART}\n  B --> C`} />);

  await vi.waitFor(() => expect(view.getByRole('alert').textContent).toContain('boom'));
  expect(view.queryByRole('button', { name: 'Reload' })).toBeNull();
});

test('Reload reloads the page', async () => {
  const navigations: string[] = [];
  const keepPage = (event: NavigateEvent) => {
    navigations.push(event.navigationType);
    event.preventDefault();
  };
  window.navigation.addEventListener('navigate', keepPage);
  onTestFinished(() => window.navigation.removeEventListener('navigate', keepPage));
  lazyLoad.failure = staleChunk(STALE_CHUNK_URL);
  const view = renderWithI18n(<MermaidView chart={CHART} />);

  await userEvent.click(await view.findByRole('button', { name: 'Reload' }));

  expect(navigations).toEqual(['reload']);
});
