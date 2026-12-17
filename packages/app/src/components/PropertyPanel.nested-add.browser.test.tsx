import { HocuspocusProvider } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

const providers: HocuspocusProvider[] = [];

function makeProvider(documentPath: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1',
    name: documentPath,
    autoConnect: false,
  });
  providers.push(provider);
  return provider;
}

function seedYTextFm(provider: HocuspocusProvider, fenced: string): void {
  const ytext = provider.document.getText('source');
  provider.document.transact(() => {
    ytext.delete(0, ytext.length);
    ytext.insert(0, fenced);
  });
}

function readPanelMap(provider: HocuspocusProvider): Record<string, unknown> {
  return readFmMap(provider.document.getText('source').toString()) as Record<string, unknown>;
}

function renderPanel(provider: HocuspocusProvider) {
  return renderWithI18n(
    <TooltipProvider>
      <PropertyProvider>
        <PropertyPanel provider={provider} />
      </PropertyProvider>
    </TooltipProvider>,
  );
}

async function draftNestedProperty(parentKey: string, name: string, value: string) {
  const addTrigger = await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLButtonElement>(
      `button[data-testid="object-widget-add-trigger"][data-key="${parentKey}"]`,
    );
    if (!trigger) throw new Error(`no add trigger for ${parentKey}`);
    return trigger;
  });
  await userEvent.click(addTrigger);
  const nameInput = await screen.findByTestId('add-property-name-input');
  await userEvent.click(nameInput);
  await userEvent.keyboard(name);
  const valueInput = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-testid="text-widget"][data-key="__add__"]',
  );
  if (!valueInput) throw new Error('no value input in the add row');
  await userEvent.click(valueInput);
  await userEvent.keyboard(value);
  await userEvent.keyboard('{Tab}');
  const addCommit = await screen.findByTestId('add-property-commit');
  await vi.waitFor(() => expect((addCommit as HTMLButtonElement).disabled).toBe(false));
  return addCommit;
}

afterEach(() => {
  cleanup();
  for (const provider of providers.splice(0)) provider.destroy();
});

describe('PropertyPanel — adding a nested key', () => {
  test('adding a nested key uses binding.patchPath (preserves siblings)', async () => {
    const provider = makeProvider('nested-add-leaf-doc');
    seedYTextFm(provider, '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n---\n');
    renderPanel(provider);

    await userEvent.click(await draftNestedProperty('metadata', 'license', 'MIT'));

    await vi.waitFor(() =>
      expect(readPanelMap(provider)).toEqual({
        metadata: { version: '1.0.0', author: 'Inkeep', license: 'MIT' },
      }),
    );
  });

  test('adding a duplicate nested key surfaces an inline error and does not commit', async () => {
    const provider = makeProvider('nested-add-dup-doc');
    seedYTextFm(provider, '---\nmetadata:\n  version: "1.0.0"\n---\n');
    renderPanel(provider);

    await userEvent.click(await draftNestedProperty('metadata', 'version', 'whatever'));

    const errorEl = await screen.findByTestId('add-property-error');
    expect(errorEl.textContent ?? '').toContain('version');
    expect(readPanelMap(provider)).toEqual({ metadata: { version: '1.0.0' } });
  });
});
