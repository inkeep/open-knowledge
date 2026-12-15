import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { commands } from 'vitest/browser';
import { PendingImageStrip } from './PendingImageStrip';

const stylesheet = document.createElement('style');
beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  i18n.load('en', {});
  i18n.activate('en');
});
afterAll(() => stylesheet.remove());
afterEach(() => {
  cleanup();
  delete window.okDesktop;
});

function mount(part: AttachmentPart) {
  render(
    <I18nProvider i18n={i18n}>
      <PendingImageStrip
        testIdPrefix="presentation"
        images={[part]}
        uploads={[]}
        onRemove={() => {}}
      />
    </I18nProvider>,
  );
  const remove = screen.getByRole('button', { name: `Remove ${part.name}` });
  const tile = remove.parentElement;
  if (tile === null) throw new Error('No attachment tile');
  return tile;
}

test('browser text attachments retain their extension label and compact width', () => {
  const tile = mount({
    kind: 'blob',
    name: 'notes.txt',
    mimeType: 'text/plain',
    data: 'notes',
    textPayload: true,
    sizeBytes: 5,
  });
  expect(tile.textContent).toBe('txt');
  expect(tile.innerText).toBe('TXT');
  expect(tile.getBoundingClientRect().width).toBe(56);
});

test('Desktop path-only images without a thumbnail display the full filename', () => {
  window.okDesktop = { platform: 'darwin' } as unknown as OkDesktopBridge;
  const tile = mount({
    kind: 'path',
    name: 'diagram.heic',
    path: '/Downloads/diagram.heic',
    attachmentKind: 'image',
    sizeBytes: 8,
  });
  expect(tile.innerText).toBe('diagram.heic');
  expect(screen.getByText('diagram.heic').checkVisibility()).toBe(true);
  expect(tile.getBoundingClientRect().width).toBe(224);
});
