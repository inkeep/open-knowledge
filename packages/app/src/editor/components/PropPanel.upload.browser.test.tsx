import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
  type PropDef,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, fireEvent, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { documentIndexOf } from '@/editor/document-index';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  lifecycleCloud,
} from '@/editor/image-upload/cloud-lifecycle.test-helper.ts';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue.ts';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store.ts';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { JsxComponentDescriptor } from '../registry/types.ts';

const ANY_FILE_ACCEPT = ['*/*'] as const;

vi.mock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const pageList = pageListDouble();
  return { ...actual, usePageList: () => pageList, useOptionalPageList: () => pageList };
});

const { PropPanel } = await import('./PropPanel');

beforeEach(() => {
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  setBrowserBrainEntryAccess(null);
  cleanup();
  toast.clearAll();
});

function NoopComponent() {
  return null;
}

function makeDescriptor(props: PropDef[]): JsxComponentDescriptor {
  return {
    name: 'TestDescriptor',
    surface: 'canonical',
    displayName: 'TestDescriptor',
    hasChildren: false,
    props,
    serialize: () => ({ type: 'paragraph', children: [] }),
    Component: NoopComponent,
    reactNodePropNames: new Set(),
  };
}

describe('PropPanel — a string prop written with a non-text value', () => {
  const cases: [string, PropDef, unknown, string][] = [
    [
      'a valueless media src as an empty field',
      { name: 'src', type: 'string', required: true, accept: ALLOWED_IMAGE_MIME_TYPES },
      true,
      '',
    ],
    [
      'a numeric media src as its text',
      { name: 'src', type: 'string', required: true, accept: ALLOWED_IMAGE_MIME_TYPES },
      42,
      '42',
    ],
    [
      'a numeric plain string as its text',
      { name: 'title', type: 'string', required: false },
      2024,
      '2024',
    ],
  ];

  test.each(cases)('shows %s instead of failing', (_case, prop, value, shown) => {
    const { container } = render(
      <PropPanel
        descriptor={makeDescriptor([prop])}
        values={{ [prop.name]: value }}
        onChange={() => {}}
      />,
    );
    expect((container.querySelector(`input#prop-${prop.name}`) as HTMLInputElement).value).toBe(
      shown,
    );
  });
});

describe('PropPanel — Enter on a single-line string input dismisses', () => {
  test('Enter on a plain string Input (no autocomplete) calls onDismiss', () => {
    const onDismiss = vi.fn(() => {});
    const d = makeDescriptor([
      { name: 'label', type: 'string', required: true, autoFocus: true, defaultValue: 'Tab' },
    ]);
    const { container } = render(
      <PropPanel
        descriptor={d}
        values={{ label: 'Tab 1' }}
        onChange={() => {}}
        onDismiss={onDismiss}
      />,
    );
    const input = container.querySelector('input#prop-label') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test('Enter on a string Input WITHOUT an onDismiss is harmless (no throw, no-op)', () => {
    const d = makeDescriptor([
      { name: 'label', type: 'string', required: true, autoFocus: true, defaultValue: 'Tab' },
    ]);
    const { container } = render(
      <PropPanel descriptor={d} values={{ label: 'Tab 1' }} onChange={() => {}} />,
    );
    const input = container.querySelector('input#prop-label') as HTMLInputElement;
    expect(() => fireEvent.keyDown(input, { key: 'Enter' })).not.toThrow();
  });

  test('Enter on an advanced-tier string Input also calls onDismiss (parity with common tier)', () => {
    const onDismiss = vi.fn(() => {});
    const d = makeDescriptor([
      { name: 'label', type: 'string', required: true, defaultValue: 'Tab' },
      { name: 'id', type: 'string', required: false, advanced: true },
    ]);
    const { container } = render(
      <PropPanel
        descriptor={d}
        values={{ label: 'Tab 1', id: 'tab-1' }}
        onChange={() => {}}
        onDismiss={onDismiss}
      />,
    );
    const advancedTrigger = container.querySelector(
      '[data-prop-panel-advanced-trigger]',
    ) as HTMLButtonElement;
    fireEvent.click(advancedTrigger);
    const advancedInput = container.querySelector('input#prop-id') as HTMLInputElement;
    expect(advancedInput).not.toBeNull();
    fireEvent.keyDown(advancedInput, { key: 'Enter' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test('Non-Enter keys do NOT dismiss (only Enter triggers the close gesture)', () => {
    const onDismiss = vi.fn(() => {});
    const d = makeDescriptor([
      { name: 'label', type: 'string', required: true, autoFocus: true, defaultValue: 'Tab' },
    ]);
    const { container } = render(
      <PropPanel
        descriptor={d}
        values={{ label: 'Tab 1' }}
        onChange={() => {}}
        onDismiss={onDismiss}
      />,
    );
    const input = container.querySelector('input#prop-label') as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'a' });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.keyDown(input, { key: 'Tab' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(onDismiss).not.toHaveBeenCalled();
  });

  test('Enter on a cssLengthInput string dismisses (Embed.width / Embed.height)', () => {
    const onDismiss = vi.fn(() => {});
    const d = makeDescriptor([
      { name: 'width', type: 'string', required: false, cssLengthInput: true },
    ]);
    const { container } = render(
      <PropPanel descriptor={d} values={{}} onChange={() => {}} onDismiss={onDismiss} />,
    );
    const input = container.querySelector('[data-prop-css-length-input]') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test('Enter on a number Input dismisses', () => {
    const onDismiss = vi.fn(() => {});
    const d = makeDescriptor([{ name: 'width', type: 'number', required: false }]);
    const { container } = render(
      <PropPanel descriptor={d} values={{}} onChange={() => {}} onDismiss={onDismiss} />,
    );
    const input = container.querySelector('input#prop-width') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe('number');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test('Enter on the accept-bearing SrcAutocomplete branch dismisses (PropPanel-level wiring)', () => {
    const onDismiss = vi.fn(() => {});
    const d = makeDescriptor([
      {
        name: 'src',
        type: 'string',
        required: true,
        autoFocus: true,
        defaultValue: '',
        accept: ALLOWED_IMAGE_MIME_TYPES,
      },
    ]);
    const { container } = render(
      <PropPanel descriptor={d} values={{}} onChange={() => {}} onDismiss={onDismiss} />,
    );
    const input = container.querySelector('input#prop-src') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('PropPanel — the cloud upload control follows what the server admits', () => {
  const CLOUD_PATHNAME = '/acme/handbook/';
  const LOCAL_PATHNAME = '/';

  afterEach(() => {
    window.history.replaceState(null, '', LOCAL_PATHNAME);
    __resetFileOpsCapabilityStoreForTests();
  });

  function renderSrcAt(
    pathname: string,
    accept: readonly string[],
    values: Record<string, unknown> = {},
  ): HTMLElement {
    window.history.replaceState(null, '', pathname);
    const d = makeDescriptor([
      { name: 'src', type: 'string', required: true, defaultValue: '', accept },
    ]);
    return render(<PropPanel descriptor={d} values={values} onChange={() => {}} />).container;
  }

  test('with both a restriction and a validation error, the description is announced in the rendered order', () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false }, true);
    const container = renderSrcAt(CLOUD_PATHNAME, ALLOWED_VIDEO_MIME_TYPES, {
      src: 'https://example.com/clip.txt',
    });
    const noMatches = within(container).getByText('No matching files.');
    const restriction = container.querySelector('[data-prop-cloud-upload-restriction]');
    const error = container.querySelector('[data-prop-media-error]');
    expect(restriction).not.toBeNull();
    expect(error).not.toBeNull();
    expect(noMatches.compareDocumentPosition(restriction as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(restriction?.compareDocumentPosition(error as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(
      container.querySelector('input#prop-src')?.getAttribute('aria-describedby')?.split(' '),
    ).toEqual([noMatches.id, restriction?.id, error?.id]);
  });

  test.for([
    ['video', ALLOWED_VIDEO_MIME_TYPES],
    ['audio', ALLOWED_AUDIO_MIME_TYPES],
    ['pdf', ALLOWED_PDF_MIME_TYPES],
    ['any file', ANY_FILE_ACCEPT],
  ] as const)(
    'a cloud project that admits uploads offers the control for a %s src, not only images',
    ([, accept]) => {
      const container = renderSrcAt(CLOUD_PATHNAME, accept);
      expect(container.querySelector('[data-prop-upload-trigger]')).not.toBeNull();
      expect(container.querySelector('[data-prop-cloud-upload-restriction]')).toBeNull();
    },
  );

  test.for([
    ['video', ALLOWED_VIDEO_MIME_TYPES],
    ['image', ALLOWED_IMAGE_MIME_TYPES],
  ] as const)(
    'a server that refuses uploads names the restriction for a %s src and offers no control',
    ([, accept]) => {
      setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false }, true);
      const container = renderSrcAt(CLOUD_PATHNAME, accept);
      expect(container.querySelector('[data-prop-upload-trigger]')).toBeNull();
      const field = container.querySelector('input#prop-src');
      const account = container.querySelector('[data-prop-cloud-upload-restriction]');
      expect(account?.textContent).toContain("Files can't be uploaded on this server");
      expect(field?.getAttribute('aria-describedby')?.split(' ')).toContain(account?.id);
    },
  );

  test('a cloud project keeps the upload control for an image src and names no restriction', () => {
    const container = renderSrcAt(CLOUD_PATHNAME, ALLOWED_IMAGE_MIME_TYPES);
    expect(container.querySelector('[data-prop-upload-trigger]')).not.toBeNull();
    expect(container.querySelector('[data-prop-cloud-upload-restriction]')).toBeNull();
  });

  test.for([
    ['video', ALLOWED_VIDEO_MIME_TYPES],
    ['pdf', ALLOWED_PDF_MIME_TYPES],
    ['image', ALLOWED_IMAGE_MIME_TYPES],
  ] as const)('a local project keeps the upload control for a %s src', ([, accept]) => {
    const container = renderSrcAt(LOCAL_PATHNAME, accept);
    expect(container.querySelector('[data-prop-upload-trigger]')).not.toBeNull();
    expect(container.querySelector('[data-prop-cloud-upload-restriction]')).toBeNull();
  });
});

describe('PropPanel — a prop upload in a Web tab that went offline', () => {
  let changes: unknown[];
  let page: Editor;

  beforeEach(() => {
    changes = [];
    window.history.replaceState(
      null,
      '',
      '/projects/12345678-1234-4234-8234-123456789012#/docs/note.md',
    );
    setPageListCache({
      pages: new Set(['docs/note.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(
        new Map([['docs/note.md', storedDocumentPath('docs/note.md')]]),
        true,
      ),
    });
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
    page = new Editor({ element: document.createElement('div'), extensions: sharedExtensions });
    registerEditor('docs/note.md', page);
  });

  afterEach(() => {
    unregisterEditor('docs/note.md', page);
    if (!page.isDestroyed) page.destroy();
    __resetCloudUploadQueueForTests();
    __resetFileOpsCapabilityStoreForTests();
    __resetPageListCacheForTests();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  function ImagePanel() {
    return (
      <PropPanel
        descriptor={makeDescriptor([
          {
            name: 'src',
            type: 'string',
            required: true,
            defaultValue: '',
            accept: ALLOWED_IMAGE_MIME_TYPES,
          },
        ])}
        values={{}}
        onChange={(_name, value) => changes.push(value)}
      />
    );
  }

  async function pickWhileOffline(): Promise<ReturnType<typeof installOfflineCloudUploadQueue>> {
    const offline = installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch);
    const { container } = render(<ImagePanel />);
    const input = container.querySelector('[data-prop-upload-input]');
    if (!(input instanceof HTMLInputElement)) throw new Error('prop upload input not rendered');
    fireEvent.change(input, {
      target: { files: [new File([assetBytes('png')], 'image.png', { type: 'image/png' })] },
    });
    await vi.waitFor(() =>
      expect([...cloudUploadQueue().jobs().values()].map((job) => job.phase.kind)).toEqual([
        'waiting',
      ]),
    );
    return offline;
  }

  test('closing the panel while its upload waits keeps the upload, which sets the prop once the tab is back online', async () => {
    const offline = await pickWhileOffline();

    cleanup();
    offline.goOnline();

    await vi.waitFor(() => expect(changes).toEqual(['/docs/image.png']));
  });

  test('closing the page while its upload waits cancels it with a notice rather than an error', async () => {
    render(<BaseToaster />);
    await pickWhileOffline();

    page.destroy();

    await expect.poll(shownNotices).toEqual([
      {
        type: 'warning',
        title: 'Upload of image.png was cancelled because you left the page.',
        description: null,
      },
    ]);
    expect(changes).toEqual([]);
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
