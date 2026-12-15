import {
  HocuspocusProvider,
  type HocuspocusProviderConfiguration,
  type HocuspocusProviderWebsocketConfiguration,
} from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { HeldWriteHandlers } from '@/editor/provider-pool';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropertyProvider, useProperties } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

const DOC_NAME = 'first-property-waits';
const WAIT_MESSAGE = 'This property is added as soon as your latest edits reach the brain.';
const providers: HocuspocusProvider[] = [];

const brain = vi.hoisted(() => {
  const heldWrites = new Map<
    object,
    { provider: HocuspocusProvider; handlers: HeldWriteHandlers }
  >();
  const state = { awaiting: true };
  const offerHeldWrite = (owner: object) => {
    const held = heldWrites.get(owner);
    if (held === undefined) return;
    heldWrites.delete(owner);
    if (held.handlers.write(held.provider) === 'still-held') heldWrites.set(owner, held);
  };
  return {
    state,
    pool: {
      localEditsAwaitServer: () => state.awaiting,
      holdWriteUntilServerHoldsLocalEdits(
        provider: HocuspocusProvider,
        owner: object,
        handlers: HeldWriteHandlers,
      ) {
        heldWrites.set(owner, { provider, handlers });
        if (!state.awaiting) offerHeldWrite(owner);
      },
      releaseHeldWrite(_provider: unknown, owner: object) {
        heldWrites.delete(owner);
      },
    },
    acknowledge() {
      state.awaiting = false;
      for (const owner of Array.from(heldWrites.keys())) offerHeldWrite(owner);
    },
    closePage() {
      const held = [...heldWrites.values()];
      heldWrites.clear();
      for (const { handlers } of held) handlers.pageClosed();
    },
    recyclePage(replacement: HocuspocusProvider) {
      for (const held of heldWrites.values()) held.provider = replacement;
    },
    reset() {
      state.awaiting = true;
      heldWrites.clear();
    },
  };
});

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () => ({ providerPool: brain.pool }),
}));

function providerWithTypedBody(): HocuspocusProvider {
  const configuration = {
    url: 'ws://localhost:1/collab',
    name: DOC_NAME,
    autoConnect: false,
  } satisfies HocuspocusProviderConfiguration &
    Pick<HocuspocusProviderWebsocketConfiguration, 'autoConnect'>;
  const provider = new HocuspocusProvider(configuration);
  providers.push(provider);
  provider.document.transact(() => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Typed body')]);
    provider.document.getXmlFragment('default').insert(0, [paragraph]);
  });
  return provider;
}

function source(provider: HocuspocusProvider): string {
  return provider.document.getText('source').toString();
}

function errorToastTexts(): string[] {
  return [...document.querySelectorAll('[data-slot="notice-card"][data-type="error"]')].map(
    (shown) => shown.textContent ?? '',
  );
}

function AddPropertyTrigger() {
  const { requestAddProperty } = useProperties();
  return <Button onClick={() => requestAddProperty(DOC_NAME)}>Start property</Button>;
}

function Panel({
  provider,
  visible = true,
  mounted = true,
}: {
  provider: HocuspocusProvider;
  visible?: boolean;
  mounted?: boolean;
}) {
  return (
    <TooltipProvider>
      <BaseToaster />
      <PropertyProvider>
        <AddPropertyTrigger />
        <Activity mode={visible ? 'visible' : 'hidden'}>
          {mounted ? <PropertyPanel provider={provider} /> : null}
        </Activity>
      </PropertyProvider>
    </TooltipProvider>
  );
}

const tagsValue = () => page.getByRole('textbox', { name: 'tags value', exact: true });

async function typeFirstProperty(name: string, value: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Start property' }));
  const nameInput = await screen.findByRole<HTMLInputElement>('textbox', {
    name: 'New property name',
  });
  await userEvent.type(page.getByRole('textbox', { name: 'New property name', exact: true }), name);
  await userEvent.type(page.getByRole('textbox', { name: '__add__ value', exact: true }), value);
  await userEvent.keyboard('{Enter}');
  return nameInput;
}

async function typeFirstTag(tag: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Start property' }));
  await userEvent.type(tagsValue(), `${tag}{Enter}`);
  await waitFor(() =>
    expect(screen.getByTestId('property-notice')).toHaveTextContent(WAIT_MESSAGE),
  );
}

beforeEach(() => {
  brain.reset();
});

afterEach(() => {
  cleanup();
  for (const provider of providers.splice(0)) provider.destroy();
});

describe('adding the first property while the brain has not acknowledged the page edits', () => {
  test('says the property is on its way, keeps it and adds it by itself once the edits are acknowledged', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);

    const nameInput = await typeFirstProperty('status', 'draft');

    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );
    expect(screen.getByTestId('add-property-notice')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(nameInput).not.toHaveAttribute('aria-invalid');
    expect(nameInput.value).toBe('status');
    expect(source(provider)).toBe('');

    act(() => brain.acknowledge());

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ status: 'draft' }));
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
  });

  test('keeps held first tags on screen, adds further tags to them and writes them all once acknowledged', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);

    await typeFirstTag('docs');
    await userEvent.type(tagsValue(), 'api{Enter}');

    await waitFor(() =>
      expect(screen.getAllByTestId('list-chip').map((chip) => chip.textContent)).toEqual([
        '#docs',
        '#api',
      ]),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(source(provider)).toBe('');

    act(() => brain.acknowledge());

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ tags: ['docs', 'api'] }));
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
  });

  test('adds held first tags to tags another writer added while they were held', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');

    act(() => {
      provider.document.getText('source').insert(0, '---\ntags:\n  - api\n---\n');
      brain.acknowledge();
    });

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ tags: ['api', 'docs'] }));
  });

  test('does not write a held first property over a property of the same name another writer added meanwhile', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstProperty('status', 'draft');
    await waitFor(() => expect(screen.getByText(WAIT_MESSAGE)).toBeInTheDocument());

    act(() => {
      provider.document.getText('source').insert(0, '---\nstatus: published\n---\n');
      brain.acknowledge();
    });

    await waitFor(() =>
      expect(screen.getByTestId('add-property-error')).toHaveTextContent(
        'Property "status" already exists',
      ),
    );
    expect(readFmMap(source(provider))).toEqual({ status: 'published' });
  });

  test('releases a held first property when its name is edited, so only a new commit writes it', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    const nameInput = await typeFirstProperty('status', 'draft');
    await waitFor(() => expect(screen.getByText(WAIT_MESSAGE)).toBeInTheDocument());

    await userEvent.type(nameInput, '-ed');
    act(() => brain.acknowledge());

    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
    expect(source(provider)).toBe('');
    await userEvent.click(screen.getByTestId('add-property-commit'));
    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ 'status-ed': 'draft' }));
  });

  test('releases a held first property when its value is edited, so only a new commit writes it', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstProperty('status', 'draft');
    await waitFor(() => expect(screen.getByText(WAIT_MESSAGE)).toBeInTheDocument());

    const valueInput = document.querySelector<HTMLElement>(
      '[data-testid="text-widget"][data-key="__add__"]',
    );
    if (valueInput === null) throw new Error('the new property value field did not render');
    await userEvent.type(valueInput, 's');
    await userEvent.tab();
    act(() => brain.acknowledge());

    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
    expect(source(provider)).toBe('');
  });

  test('adds the first property right away when the brain holds every edit to the page', async () => {
    const provider = providerWithTypedBody();
    brain.state.awaiting = false;
    renderWithI18n(<Panel provider={provider} />);

    await userEvent.click(screen.getByRole('button', { name: 'Start property' }));
    await userEvent.type(tagsValue(), 'docs{Enter}');

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ tags: ['docs'] }));
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
  });

  test('adds held first tags to a single tag another writer added meanwhile', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');

    act(() => {
      provider.document.getText('source').insert(0, '---\ntags: api\n---\n');
      brain.acknowledge();
    });

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ tags: ['api', 'docs'] }));
  });

  test('writes a held first tag only after the edits are acknowledged when the panel is hidden first', async () => {
    const provider = providerWithTypedBody();
    const { rerender } = renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');

    rerender(<Panel provider={provider} visible={false} />);

    expect(source(provider)).toBe('');

    act(() => brain.acknowledge());

    expect(readFmMap(source(provider))).toEqual({ tags: ['docs'] });
  });

  test('writes a held first property only after the edits are acknowledged when the panel closes first', async () => {
    const provider = providerWithTypedBody();
    const { rerender } = renderWithI18n(<Panel provider={provider} />);
    await typeFirstProperty('status', 'draft');
    await waitFor(() => expect(screen.getByText(WAIT_MESSAGE)).toBeInTheDocument());

    rerender(<Panel provider={provider} mounted={false} />);

    expect(source(provider)).toBe('');

    act(() => brain.acknowledge());

    expect(readFmMap(source(provider))).toEqual({ status: 'draft' });
  });

  test('writes a held first property once when the panel is hidden and shown again before the edits are acknowledged', async () => {
    const provider = providerWithTypedBody();
    const { rerender } = renderWithI18n(<Panel provider={provider} />);
    await typeFirstProperty('status', 'draft');
    await waitFor(() => expect(screen.getByText(WAIT_MESSAGE)).toBeInTheDocument());

    rerender(<Panel provider={provider} visible={false} />);
    rerender(<Panel provider={provider} />);
    act(() => brain.acknowledge());

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ status: 'draft' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
  });
  test('holds a first property again for the page that replaces its recycled page, and writes it there once acknowledged', async () => {
    const recycled = providerWithTypedBody();
    const { rerender } = renderWithI18n(<Panel provider={recycled} />);
    await typeFirstProperty('status', 'draft');
    await waitFor(() => expect(screen.getByText(WAIT_MESSAGE)).toBeInTheDocument());

    const replacement = providerWithTypedBody();
    act(() => brain.recyclePage(replacement));
    rerender(<Panel provider={replacement} />);

    expect(source(replacement)).toBe('');
    act(() => brain.acknowledge());

    await waitFor(() => expect(readFmMap(source(replacement))).toEqual({ status: 'draft' }));
    expect(source(recycled)).toBe('');
  });

  test('keeps a held first property when another property is started, and writes it once acknowledged', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstProperty('status', 'draft');
    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Start property' }));

    await waitFor(() => expect(screen.getAllByTestId('add-property-row')).toHaveLength(2));
    expect(
      screen
        .getAllByRole<HTMLInputElement>('textbox', { name: 'New property name' })
        .map((input) => input.value),
    ).toEqual(['status', '']);

    act(() => brain.acknowledge());

    await waitFor(() => expect(readFmMap(source(provider))).toEqual({ status: 'draft' }));
  });

  test('keeps a held first tag and its notice on screen after the new property row is cancelled', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');

    await userEvent.click(screen.getByTestId('add-property-cancel'));

    await waitFor(() => expect(screen.queryByTestId('add-property-row')).toBeNull());
    expect(screen.getByTestId('property-notice')).toHaveTextContent(WAIT_MESSAGE);
    expect(screen.getAllByTestId('list-chip').map((chip) => chip.textContent)).toEqual(['#docs']);
  });

  test('shows held first properties and tags as not added when the page holds unreadable properties by the time they are written', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');
    await typeFirstProperty('status', 'draft');
    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );

    act(() => {
      provider.document.getText('source').insert(0, '---\nstatus: [unterminated\n---\n');
      brain.acknowledge();
    });

    await waitFor(() => expect(screen.getByTestId('add-property-error')).not.toBeEmptyDOMElement());
    expect(screen.getByTestId('property-error')).not.toBeEmptyDOMElement();
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
    expect(source(provider)).toBe('---\nstatus: [unterminated\n---\n');
  });

  test('does not write held first properties into a page that turned view-only while they were held, and tells the user while the page stays view-only', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');
    await typeFirstProperty('status', 'draft');
    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );
    onTestFinished(() => {
      resetAppUpdateRequiredForTests();
      toast.clearAll();
    });

    act(() => {
      reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
      brain.acknowledge();
    });

    await waitFor(() => expect(errorToastTexts()).toHaveLength(2));
    expect(errorToastTexts().toSorted()).toEqual([
      `Couldn't add property status to ${DOC_NAME}. You can view this page but not change it.`,
      `Couldn't add property tags to ${DOC_NAME}. You can view this page but not change it.`,
    ]);
    expect(source(provider)).toBe('');

    act(() => resetAppUpdateRequiredForTests());

    await waitFor(() => expect(screen.getByTestId('add-property-row')).toBeInTheDocument());
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
    expect(source(provider)).toBe('');
  });

  test('keeps held first properties through a write hold and writes them once editing resumes', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');
    await typeFirstProperty('status', 'draft');
    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );
    onTestFinished(() => setBrainOpenState(BRAIN_OPEN));

    act(() => {
      setBrainOpenState({ phase: 'checking', done: 0, total: 1 });
      brain.acknowledge();
    });
    expect(source(provider)).toBe('');
    act(() => setBrainOpenState(BRAIN_OPEN));

    await waitFor(() =>
      expect(readFmMap(source(provider))).toEqual({ tags: ['docs'], status: 'draft' }),
    );
  });

  test('tells the user which held first properties and tags were not added, and to which page, when its page closes', async () => {
    const provider = providerWithTypedBody();
    renderWithI18n(<Panel provider={provider} />);
    onTestFinished(() => {
      toast.clearAll();
    });
    await typeFirstTag('docs');
    await typeFirstProperty('status', 'draft');
    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );

    act(() => brain.closePage());

    await waitFor(() => expect(errorToastTexts()).toHaveLength(2));
    expect(errorToastTexts().toSorted()).toEqual([
      `Couldn't add property status to ${DOC_NAME}. It was waiting for your latest edits to reach the brain.`,
      `Couldn't add property tags to ${DOC_NAME}. It was waiting for your latest edits to reach the brain.`,
    ]);
    expect(screen.queryByText(WAIT_MESSAGE)).toBeNull();
    act(() => brain.acknowledge());
    expect(source(provider)).toBe('');
  });

  test('keeps what another writer added meanwhile when held writes are made after the panel is hidden', async () => {
    const provider = providerWithTypedBody();
    const { rerender } = renderWithI18n(<Panel provider={provider} />);
    await typeFirstTag('docs');
    await typeFirstProperty('status', 'draft');
    await waitFor(() =>
      expect(screen.getByTestId('add-property-notice')).toHaveTextContent(WAIT_MESSAGE),
    );

    rerender(<Panel provider={provider} visible={false} />);
    act(() => {
      provider.document.getText('source').insert(0, '---\ntags: api\nstatus: published\n---\n');
      brain.acknowledge();
    });

    expect(readFmMap(source(provider))).toEqual({ tags: ['api', 'docs'], status: 'published' });
  });
});
