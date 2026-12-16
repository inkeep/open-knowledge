import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const addPage = vi.fn();
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ addPage }),
  };
});

const { NewItemDialog } = await import('./NewItemDialog');

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000005';

interface Host {
  readonly name: string;
  readonly isCreate: (input: RequestInfo | URL) => boolean;
  readonly answer: () => Response;
  readonly sends: number;
}

const HOSTS: readonly Host[] = [
  {
    name: 'a Cloud create the server could not confirm',
    isCreate: (input) => brainApiRoute(input) === 'documents',
    answer: () =>
      Response.json(
        { defined: false, code: 'GATEWAY_TIMEOUT', message: 'Gateway Timeout' },
        { status: 504 },
      ),
    sends: 4,
  },
  {
    name: 'a create whose success answer cannot be read',
    isCreate: (input) => brainApiRoute(input) === 'documents',
    answer: () => Response.json({}),
    sends: 1,
  },
];

let createRequests = 0;
const onCreated = vi.fn();

function Dialog() {
  const [open, setOpen] = useState(true);
  return (
    <NewItemDialog
      open={open}
      onOpenChange={setOpen}
      kind="file"
      initialDir="notes"
      suggestedName="plan"
      onCreated={onCreated}
    />
  );
}

beforeEach(() => {
  createRequests = 0;
  onCreated.mockClear();
  addPage.mockClear();
  setBrowserBrainId(BRAIN_ID);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  vi.useRealTimers();
  setBrowserBrainId(null);
  setBrainRuntime(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(HOSTS)('$name', (host) => {
  beforeEach(() => {
    setBrainRuntime(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (!host.isCreate(input)) throw new Error(`Unexpected request: ${String(input)}`);
        createRequests++;
        return host.answer();
      }),
    );
  });

  test('closes the dialog so it cannot be retried at once, and leaves the message up until it is closed', async () => {
    renderWithI18n(
      <>
        <Dialog />
        <BaseToaster />
      </>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Create' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /new file/i })).toBeNull());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(createRequests).toBe(host.sends);
    expect(onCreated).not.toHaveBeenCalled();
    expect(addPage).not.toHaveBeenCalled();
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Your page may already be created. Check Files before trying again.',
        description: null,
      },
    ]);
    const [notice] = document.querySelectorAll<HTMLElement>(
      '[data-slot="toast-viewport"] [data-slot="notice-card"]',
    );
    expect(notice && within(notice).queryByRole('button', { name: 'Close toast' })).not.toBeNull();
  });
});

describe('a new file Cloud refuses because the workspace is out of storage for documents', () => {
  beforeEach(() => {
    setBrainRuntime(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (brainApiRoute(input) !== 'documents')
          throw new Error(`Unexpected request: ${String(input)}`);
        createRequests++;
        return publicApiError(
          507,
          'INSUFFICIENT_STORAGE',
          STORAGE_LIMIT_REACHED_MESSAGES.documentStorage,
          {
            type: 'urn:openknowledge:error:storage-limit-reached',
            reason: 'storage_limit_reached',
          },
        );
      }),
    );
  });

  test('closes the New file dialog and shows the out-of-storage notice', async () => {
    renderWithI18n(
      <>
        <Dialog />
        <BaseToaster />
      </>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Create' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: 'This workspace is out of storage',
          description:
            "New documents can't be added until there's room for them. Delete documents you no longer need, or upgrade the workspace plan.",
        },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /new file/i })).toBeNull());
    expect(createRequests).toBe(1);
    expect(onCreated).not.toHaveBeenCalled();
  });
});

expectPageListDoublesToConform('usePageList');

test.each([
  { typed: ' a // plan ', path: 'notes/a/plan.md', preview: /notes\/a\/plan.md/ },
  {
    typed: ' .private ',
    path: 'notes/.private.md',
    preview: /notes\/\.private.md.*hidden by default/,
  },
  { typed: 'planning .md', path: 'notes/planning .md', preview: /^$/ },
])(
  'sends $typed as $path and keeps the dialog open on a collision',
  async ({ typed, path, preview }) => {
    setBrainRuntime(true);
    const calls: Request[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Request(input, init));
      return publicApiError(409, 'DOC_ALREADY_EXISTS', 'File already exists.');
    });
    renderWithI18n(<Dialog />);
    const input = await screen.findByRole('textbox', { name: 'File name' });
    const create = screen.getByRole('button', { name: 'Create' });
    const status = screen.getByRole('status');
    await userEvent.fill(input, 'aux/plan');
    await userEvent.click(create);
    expect(await screen.findByText(/Windows reserves/)).toBeTruthy();
    expect(calls).toHaveLength(0);
    await userEvent.fill(input, typed);
    expect(status.textContent).toMatch(preview);
    await userEvent.click(create);
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toBe('File already exists.');
    expect(calls).toHaveLength(1);
    expect(await calls[0]?.json()).toMatchObject({ path });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    expect(addPage).not.toHaveBeenCalled();
  },
);
