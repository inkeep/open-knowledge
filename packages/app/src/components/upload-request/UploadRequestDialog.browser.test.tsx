import type { UploadRequestPage } from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  assetBytes,
  installTestCloudUploadQueue,
  type LifecycleCloud,
  lifecycleCloud,
  uploadRefusal,
  uploadRoute,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { setBrowserBrainId, setBrowserBrainName } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { UploadRequestDialog } from './UploadRequestDialog';

const REQUEST_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const PAGE = { requestId: REQUEST_ID, folder: 'inbox', name: 'receipt.jpg', client: 'Claude' };

const realFetch = globalThis.fetch;
let picked: File[] = [];

function jpegFile(name: string): File {
  return new File([assetBytes('jpeg', 256)], name, { type: 'image/jpeg' });
}

function installCloud(cloud: LifecycleCloud): LifecycleCloud {
  globalThis.fetch = cloud.fetch;
  installTestCloudUploadQueue();
  setBrowserBrainName('Acme notes');
  return cloud;
}

function renderDialog(page: UploadRequestPage | undefined) {
  const onClose = vi.fn();
  renderWithI18n(<UploadRequestDialog page={page} onClose={onClose} />);
  return { onClose, dialog: screen.getByRole('dialog') };
}

function dropFile(dialog: HTMLElement, file: File) {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
  act(() => {
    within(dialog).getByTestId('upload-request-drop-zone').dispatchEvent(drop);
  });
}

async function screenshotFile(): Promise<File> {
  const canvas = new OffscreenCanvas(8, 8);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Missing canvas');
  context.fillStyle = '#0a0';
  context.fillRect(0, 0, 8, 8);
  return new File([await canvas.convertToBlob({ type: 'image/png' })], 'image.png', {
    type: 'image/png',
  });
}

function paste(target: Element, transfer: DataTransfer): ClipboardEvent {
  const event = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: transfer,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

async function chooseFile(user: ReturnType<typeof userEvent.setup>, file: File) {
  picked = [file];
  const choose = await screen.findByRole('button', { name: 'Choose a file' });
  await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
  await user.click(choose);
}

beforeEach(() => {
  picked = [];
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
    this: HTMLInputElement,
  ) {
    if (this.type !== 'file') return;
    Object.defineProperty(this, 'files', { configurable: true, value: picked });
    this.dispatchEvent(new Event('change'));
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetCloudUploadQueueForTests();
  setBrowserBrainId(null);
  globalThis.fetch = realFetch;
});

describe('the upload-request dialog', () => {
  test('shows the project, the target folder, an editable name and the client that asked', async () => {
    installCloud(lifecycleCloud({ folder: 'inbox' }));
    const { dialog } = renderDialog(PAGE);

    expect(within(dialog).getByRole('heading', { name: 'Add a file to Acme notes' })).toBeTruthy();
    expect(within(dialog).getByText('Claude asked for a file.')).toBeTruthy();
    expect(within(dialog).getByText('inbox')).toBeTruthy();
    expect(within(dialog).getByRole('textbox', { name: 'File name' })).toHaveProperty(
      'value',
      'receipt.jpg',
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole('button', { name: 'Choose a file' }).getAttribute('aria-disabled'),
      ).toBeNull(),
    );

    await waitFor(() =>
      expect(
        document
          .getAnimations()
          .some(
            (animation) =>
              animation.timeline === document.timeline && animation.playState === 'running',
          ),
      ).toBe(false),
    );
    const results = await axe.run(document.body, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
    expect(results.violations).toEqual([]);
  });

  test('a chosen file uploads for the request under the edited name, and the dialog says where it landed', async () => {
    const user = userEvent.setup();
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    const { dialog } = renderDialog(PAGE);

    const status = within(dialog).getByRole('status');
    expect(status.textContent).toBe('');
    const name = within(dialog).getByRole('textbox', { name: 'File name' });
    await waitFor(() => expect(name).toHaveProperty('disabled', false));
    await user.clear(name);
    await user.type(name, 'march.jpg');
    await chooseFile(user, jpegFile('IMG_0042.jpg'));

    expect((await within(dialog).findByTestId('upload-request-landed')).textContent).toContain(
      'Done. You can return to your chat.',
    );
    expect(within(dialog).getByRole('status')).toBe(status);
    expect(status.textContent).toBe('Done. You can return to your chat.');
    expect(within(dialog).getByText('inbox/march.jpg')).toBeTruthy();
    expect(cloud.createBodies).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({ kind: 'new', name: 'march.jpg', folder: 'inbox' }),
        channel: 'upload_page',
        requestId: REQUEST_ID,
      }),
    ]);
  });

  test('a double-click that opens two file choosers starts one attempt for the request', async () => {
    const user = userEvent.setup();
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    const choosers: HTMLInputElement[] = [];
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
      this: HTMLInputElement,
    ) {
      if (this.type === 'file') choosers.push(this);
    });
    const pick = (chooser: HTMLInputElement | undefined, file: File) => {
      if (chooser === undefined) throw new Error('no file chooser opened');
      Object.defineProperty(chooser, 'files', { configurable: true, value: [file] });
      chooser.dispatchEvent(new Event('change'));
    };
    const { dialog } = renderDialog(PAGE);

    const name = within(dialog).getByRole('textbox', { name: 'File name' });
    await waitFor(() => expect(name).toHaveProperty('disabled', false));
    await user.clear(name);
    await user.dblClick(within(dialog).getByRole('button', { name: 'Choose a file' }));
    expect(choosers).toHaveLength(2);
    pick(choosers[0], jpegFile('first.jpg'));
    pick(choosers[1], jpegFile('second.jpg'));

    expect((await within(dialog).findByTestId('upload-request-landed')).textContent).toContain(
      'Done. You can return to your chat.',
    );
    expect(within(dialog).getByText('inbox/first.jpg')).toBeTruthy();
    expect(cloudUploadQueue().jobs().size).toBe(1);
    expect(cloud.createBodies.map((body) => body.target.name)).toEqual(['first.jpg']);
  });

  function importStorageError(committed: boolean) {
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    const imports: unknown[] = [];
    globalThis.fetch = async (input, init) => {
      if (uploadRoute(input, init) !== 'POST /v1/brains/project-1/files/import')
        return cloud.fetch(input, init);
      imports.push(await new Request(input, init).json());
      return Response.json(
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Storage error.',
          data: { reason: 'storage_error', committed },
        },
        { status: 503 },
      );
    };
    return imports;
  }

  test('a saved file without an upload receipt prompts a check and cannot be submitted again', async () => {
    const user = userEvent.setup();
    const imports = importStorageError(true);
    const { dialog, onClose } = renderDialog({ ...PAGE, name: 'notes.md' });

    await chooseFile(user, new File(['# Notes'], 'notes.md'));

    const failure = await within(dialog).findByTestId('upload-request-failure');
    expect(failure.getAttribute('role')).toBe('alert');
    expect(imports).toEqual([
      expect.objectContaining({ path: 'inbox/notes.md', uploadRequestId: REQUEST_ID }),
    ]);
    expect(failure.textContent).toBe(
      'The file was saved. Check the brain and the upload request before uploading again.',
    );
    expect(within(dialog).queryByRole('button', { name: 'Choose a file' })).toBeNull();
    expect(within(dialog).queryByTestId('upload-request-drop-zone')).toBeNull();
    expect(within(dialog).queryByTestId('upload-request-landed')).toBeNull();
    const transfer = new DataTransfer();
    transfer.items.add(new File(['# More notes'], 'notes.md'));
    paste(dialog, transfer);
    expect(cloudUploadQueue().hasPending()).toBe(false);
    expect(within(dialog).getByTestId('upload-request-failure')).toBe(failure);
    await user.click(within(dialog).getByText('Close', { selector: 'button' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(imports).toHaveLength(1);
  });

  test('a saved import unrelated to the request only asks to check the brain', async () => {
    const user = userEvent.setup();
    const imports = importStorageError(true);
    const { dialog } = renderDialog(PAGE);
    await chooseFile(user, jpegFile('receipt.jpg'));
    await user.click(await within(dialog).findByRole('button', { name: 'Add a different file' }));

    await chooseFile(user, new File(['# Notes'], 'notes.md'));

    const failure = await within(dialog).findByTestId('upload-request-failure');
    expect(failure.textContent).toBe('The file was saved. Check the brain before uploading again.');
    expect(imports).toHaveLength(1);
    expect(imports[0]).not.toHaveProperty('uploadRequestId');
    expect(within(dialog).queryByRole('button', { name: 'Choose a file' })).toBeNull();
  });

  test('an import that confirms nothing was saved leaves the picker available', async () => {
    const user = userEvent.setup();
    const imports = importStorageError(false);
    const { dialog } = renderDialog({ ...PAGE, name: 'notes.md' });

    await chooseFile(user, new File(['# Notes'], 'notes.md'));

    const failure = await within(dialog).findByTestId('upload-request-failure');
    expect(failure.textContent).toBe('Upload failed');
    expect(within(dialog).getByRole('button', { name: 'Choose a file' })).toBeTruthy();
    expect(imports).toHaveLength(1);
  });

  test('a refused file is shown inline and the request stays open for a dropped file', async () => {
    const user = userEvent.setup();
    let creates = 0;
    const cloud = installCloud(
      lifecycleCloud({
        folder: 'inbox',
        refuseCreate: () =>
          creates++ === 0
            ? uploadRefusal('urn:openknowledge:error:storage-quota-exceeded', {
                limitBytes: 100,
                usedBytes: 100,
                requestedBytes: 256,
              })
            : undefined,
      }),
    );
    const { dialog } = renderDialog(PAGE);

    await chooseFile(user, jpegFile('first.jpg'));
    const failure = await within(dialog).findByTestId('upload-request-failure');
    expect(failure.getAttribute('role')).toBe('alert');
    expect(failure.textContent).not.toBe('');

    dropFile(dialog, jpegFile('second.jpg'));
    expect((await within(dialog).findByTestId('upload-request-landed')).textContent).toContain(
      'Done. You can return to your chat.',
    );
    expect(cloud.createBodies.map((body) => body.requestId)).toEqual([REQUEST_ID, REQUEST_ID]);
  });

  function holdRequestStatus(): () => Promise<void> {
    const passThrough = globalThis.fetch;
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    let held = 0;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes(`/uploads?requestId=${REQUEST_ID}`)) {
        held++;
        await released;
      }
      return passThrough(input, init);
    };
    return async () => {
      await vi.waitFor(() => expect(held, 'the request read was held').toBe(1));
      release();
    };
  }

  test('a file dropped while the page is still checking the request waits, says so, then uploads for the request', async () => {
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    const release = holdRequestStatus();
    const { dialog } = renderDialog(PAGE);
    expect(dialog.getAttribute('data-view')).toBe('checking');

    dropFile(dialog, jpegFile('early.jpg'));

    expect(within(dialog).getByTestId('upload-request-queued').textContent).toBe(
      'early.jpg will upload as soon as this page is ready.',
    );
    expect(within(dialog).getByRole('status').textContent).toBe(
      'early.jpg will upload as soon as this page is ready.',
    );
    expect(cloud.createBodies).toEqual([]);

    await release();
    expect((await within(dialog).findByTestId('upload-request-landed')).textContent).toContain(
      'Done. You can return to your chat.',
    );
    expect(within(dialog).getByText('inbox/receipt.jpg')).toBeTruthy();
    expect(cloud.createBodies).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({ kind: 'new', name: 'receipt.jpg', folder: 'inbox' }),
        requestId: REQUEST_ID,
      }),
    ]);
  });

  test('a file dropped while checking a request that already has its file is reported as not uploaded', async () => {
    const user = userEvent.setup();
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    renderDialog(PAGE);
    await chooseFile(user, jpegFile('receipt.jpg'));
    await screen.findByTestId('upload-request-landed');
    cleanup();

    const release = holdRequestStatus();
    const { dialog } = renderDialog(PAGE);
    dropFile(dialog, jpegFile('late.jpg'));
    await release();

    expect((await within(dialog).findByTestId('upload-request-unsent')).textContent).toBe(
      'This request already has its file, so late.jpg was not uploaded. Choose Add a different file to upload it anyway.',
    );
    expect(within(dialog).getByText('inbox/receipt.jpg')).toBeTruthy();
    expect(cloud.createBodies).toHaveLength(1);
  });

  test('a dropped name with a bidi control shows escaped while it waits, in the status line too', async () => {
    installCloud(lifecycleCloud({ folder: 'inbox' }));
    holdRequestStatus();
    const { dialog } = renderDialog(PAGE);

    dropFile(dialog, jpegFile('invoice‮gnp.exe'));

    const waiting = 'invoice\\u202egnp.exe will upload as soon as this page is ready.';
    expect(within(dialog).getByTestId('upload-request-queued').textContent).toBe(waiting);
    expect(within(dialog).getByRole('status').textContent).toBe(waiting);
    expect(dialog.textContent).not.toContain('‮');
  });

  test('a dropped name with a bidi control shows escaped when it was not uploaded', async () => {
    const user = userEvent.setup();
    installCloud(lifecycleCloud({ folder: 'inbox' }));
    renderDialog(PAGE);
    await chooseFile(user, jpegFile('receipt.jpg'));
    await screen.findByTestId('upload-request-landed');
    cleanup();

    const release = holdRequestStatus();
    const { dialog } = renderDialog(PAGE);
    dropFile(dialog, jpegFile('late‮gnp.exe'));
    await release();

    expect((await within(dialog).findByTestId('upload-request-unsent')).textContent).toBe(
      'This request already has its file, so late\\u202egnp.exe was not uploaded. Choose Add a different file to upload it anyway.',
    );
    expect(dialog.textContent).not.toContain('‮');
  });

  test('an uploading name with a bidi control shows escaped, in the status line too', async () => {
    const user = userEvent.setup();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const cloud = lifecycleCloud({ folder: 'inbox' });
    installCloud({
      ...cloud,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT') await held;
        return cloud.fetch(input, init);
      }) as typeof fetch,
    });
    const { dialog } = renderDialog({ ...PAGE, name: undefined });

    await chooseFile(user, jpegFile('slow‮gpj.exe'));

    expect((await within(dialog).findByTestId('upload-request-progress')).textContent).toContain(
      'Uploading slow\\u202egpj.exe',
    );
    expect(within(dialog).getByRole('status').textContent).toBe('Uploading slow\\u202egpj.exe');
    expect(dialog.textContent).not.toContain('‮');
    release();
    await within(dialog).findByTestId('upload-request-landed');
    expect(cloudUploadQueue().hasPending()).toBe(false);
  });

  test('reopening the link after the file landed shows that file and offers an unrelated upload', async () => {
    const user = userEvent.setup();
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    renderDialog(PAGE);
    await chooseFile(user, jpegFile('receipt.jpg'));
    await screen.findByTestId('upload-request-landed');
    cleanup();

    const { dialog } = renderDialog(PAGE);
    expect((await within(dialog).findByTestId('upload-request-landed')).textContent).toContain(
      'Done. You can return to your chat.',
    );
    expect(within(dialog).getByText('inbox/receipt.jpg')).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: 'Add a different file' }));
    await chooseFile(user, jpegFile('other.jpg'));
    await within(dialog).findByText('inbox/other.jpg');
    expect(cloud.createBodies).toHaveLength(2);
    expect(cloud.createBodies[1]).not.toHaveProperty('requestId');
    expect(cloud.createBodies[1]).toMatchObject({ channel: 'upload_page' });
  });

  test('closing the dialog mid-upload discards the attempt', async () => {
    const user = userEvent.setup();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const cloud = lifecycleCloud({ folder: 'inbox' });
    installCloud({
      ...cloud,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT') await held;
        return cloud.fetch(input, init);
      }) as typeof fetch,
    });
    const { dialog, onClose } = renderDialog(PAGE);

    const status = within(dialog).getByRole('status');
    await chooseFile(user, jpegFile('slow.jpg'));
    expect((await within(dialog).findByTestId('upload-request-progress')).textContent).toContain(
      'Uploading receipt.jpg',
    );
    expect(status.textContent).toBe('Uploading receipt.jpg');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    release();

    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(cloud.routes).toContain('DELETE /v1/brains/project-1/uploads/u1'));
  });

  test('the dialog opens with focus on Choose a file, and the name field asks for no autocorrect', async () => {
    installCloud(lifecycleCloud({ folder: 'inbox' }));
    const { dialog } = renderDialog(PAGE);
    const choose = within(dialog).getByRole('button', { name: 'Choose a file' });

    await waitFor(() => expect(document.activeElement).toBe(choose));
    const name = within(dialog).getByRole('textbox', { name: 'File name' });
    expect({
      autocomplete: name.getAttribute('autocomplete'),
      autocapitalize: name.getAttribute('autocapitalize'),
      autocorrect: name.getAttribute('autocorrect'),
      spellcheck: name.getAttribute('spellcheck'),
    }).toEqual({
      autocomplete: 'off',
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
    });
  });

  test('a link that lost its request says so and offers nothing to upload', () => {
    installCloud(lifecycleCloud());
    const { dialog } = renderDialog(undefined);
    expect(
      within(dialog).getByRole('heading', { name: 'This upload link is incomplete' }),
    ).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Choose a file' })).toBeNull();
  });

  test('an image pasted into the upload-link page uploads for the request, while pasted text, even beside an image, stays in the name field', async () => {
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    const { dialog } = renderDialog({ requestId: REQUEST_ID, folder: 'inbox', client: 'Claude' });
    const name = within(dialog).getByRole('textbox', { name: 'File name' });
    await waitFor(() => expect(name).toHaveProperty('disabled', false));

    const text = new DataTransfer();
    text.setData('text/plain', 'march.png');
    expect(paste(name, text).defaultPrevented).toBe(false);
    expect(cloud.createBodies).toEqual([]);

    const officeCell = new DataTransfer();
    officeCell.setData('text/plain', 'Q3 budget');
    officeCell.items.add(await screenshotFile());
    expect(paste(name, officeCell).defaultPrevented).toBe(false);
    expect(cloud.createBodies).toEqual([]);

    const image = new DataTransfer();
    image.items.add(await screenshotFile());
    expect(paste(name, image).defaultPrevented).toBe(true);

    const landed = await within(dialog).findByTestId('upload-request-landed');
    expect(within(landed).getByText('inbox/image.png')).toBeTruthy();
    expect(cloud.createBodies).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({ kind: 'new', name: 'image.png', folder: 'inbox' }),
        channel: 'upload_page',
        requestId: REQUEST_ID,
      }),
    ]);
  });

  test('a file that carries text, pasted outside the name field, uploads for the request', async () => {
    const cloud = installCloud(lifecycleCloud({ folder: 'inbox' }));
    const { dialog } = renderDialog({ requestId: REQUEST_ID, folder: 'inbox', client: 'Claude' });
    const name = within(dialog).getByRole('textbox', { name: 'File name' });
    await waitFor(() => expect(name).toHaveProperty('disabled', false));

    const copiedFile = new DataTransfer();
    copiedFile.setData('text/plain', 'image.png');
    copiedFile.items.add(await screenshotFile());
    expect(paste(dialog, copiedFile).defaultPrevented).toBe(true);

    const landed = await within(dialog).findByTestId('upload-request-landed');
    expect(within(landed).getByText('inbox/image.png')).toBeTruthy();
    expect(cloud.createBodies).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({ kind: 'new', name: 'image.png', folder: 'inbox' }),
        requestId: REQUEST_ID,
      }),
    ]);
  });
});
