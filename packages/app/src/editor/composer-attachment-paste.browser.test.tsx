import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, test } from 'vitest';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { ComposerMentionInput, type ComposerMentionInputHandle } from './ComposerMentionInput';
import { consumeComposerFilePaste } from './composer-attachment-paste';
import { useComposerAttachments } from './use-composer-attachments';

afterEach(() => {
  cleanup();
  delete window.okDesktop;
});

test('Desktop file paste preserves a selected instruction and screenshot paste displays its staged image', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const staged: Uint8Array[] = [];
  window.okDesktop = {
    getPathForFile: (file: File) => (file.name === 'receipt.pdf' ? '/Downloads/receipt.pdf' : null),
    chatAttachments: {
      dispatch: async (request) => {
        if (request.kind === 'create')
          return {
            ok: true,
            kind: 'create',
            draftId: '93770000-0000-4000-8000-000000000005',
            directory: '/private/uploads/draft',
          };
        if (request.kind === 'stage-path')
          return {
            ok: true,
            kind: 'stage',
            path: '/private/uploads/draft/receipt.pdf',
            sizeBytes: 2,
            reused: false,
          };
        if (request.kind === 'stage') {
          staged.push(request.bytes);
          return {
            ok: true,
            kind: 'stage',
            path: '/private/uploads/draft/screenshot.png',
            sizeBytes: request.bytes.length,
            reused: false,
          };
        }
        return { ok: true, kind: 'discard' };
      },
    },
  } as unknown as OkDesktopBridge;
  const composer = createRef<ComposerMentionInputHandle>();
  const errors: string[] = [];
  function PasteComposer() {
    const attachments = useComposerAttachments({
      absPathOf: window.okDesktop?.getPathForFile,
      onError: (message) => {
        errors.push(message);
      },
    });
    return (
      <div
        onPasteCapture={(event) => {
          const files = consumeComposerFilePaste(event);
          if (files.length === 0) return;
          void attachments.ingestFiles(files);
        }}
      >
        <ComposerMentionInput
          ref={composer}
          ariaLabel="Message"
          onEmptyChange={() => {}}
          onSubmit={() => {}}
          attachmentDrop={{ kind: 'host' }}
          initialDoc={{
            type: 'doc',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Keep this instruction' }] },
            ],
          }}
        />
        <PendingImageStrip
          testIdPrefix="paste"
          images={attachments.pendingAttachments}
          uploads={attachments.pendingUploads}
          onRemove={attachments.removeAt}
        />
      </div>
    );
  }
  render(
    <I18nProvider i18n={i18n}>
      <PasteComposer />
    </I18nProvider>,
  );
  const textbox = screen.getByRole('textbox', { name: 'Message' });
  const range = document.createRange();
  range.selectNodeContents(textbox);
  const selection = window.getSelection();
  if (selection === null) throw new Error('Missing selection');
  selection.removeAllRanges();
  selection.addRange(range);
  const paste = (file: File) => {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: transfer,
    });
    act(() => {
      textbox.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  };
  paste(new File([new Uint8Array([0, 255])], 'receipt.pdf', { type: 'application/pdf' }));
  await screen.findByRole('button', { name: 'Remove receipt.pdf' });
  expect(composer.current?.getContent().instruction).toBe('Keep this instruction');
  const canvas = new OffscreenCanvas(8, 8);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Missing canvas');
  context.fillStyle = '#f00';
  context.fillRect(0, 0, 8, 8);
  const screenshot = await canvas.convertToBlob({ type: 'image/png' });
  paste(new File([screenshot], 'screenshot.png', { type: 'image/png' }));
  const thumbnail = await screen.findByAltText<HTMLImageElement>('screenshot.png');
  await waitFor(() => expect(thumbnail.naturalWidth).toBe(8));
  expect(thumbnail.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(staged).toHaveLength(1);
  expect(await crypto.subtle.digest('SHA-256', staged[0])).toEqual(
    await crypto.subtle.digest('SHA-256', await screenshot.arrayBuffer()),
  );
  expect(errors).toEqual([]);
  expect(composer.current?.getContent().instruction).toBe('Keep this instruction');
});
