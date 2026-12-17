import { cleanup, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { EditorDocumentActivityProvider } from '@/editor/document-activity-context';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

afterEach(cleanup);

function mountEditor() {
  const host = installDesktopCloudHost({
    bound: true,
    platform: 'darwin',
    cloudServer: location.origin,
  });
  onTestFinished(host.uninstall);
  host.seed([
    {
      kind: 'status',
      relPath: 'docs/photo.png',
      root: 'folder',
      status: { kind: 'held', reason: 'too-large' },
    },
  ]);
  const editor = new Editor({
    extensions: sharedExtensions,
    content: '<p>Before <img src="/docs/photo.png" alt="Photo" /> after</p>',
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <EditorDocumentActivityProvider active documentPath="sample">
      <EditorContent editor={editor} />
      <Button>After the editor</Button>
    </EditorDocumentActivityProvider>,
  );
  return editor;
}

test.for(['pointer', 'keyboard', 'touch'] as const)(
  '%s input activates the intended held file action without activating the editor',
  async (input) => {
    const editor = mountEditor();
    const strip = await screen.findByRole('status', { name: "Couldn't sync photo.png" });
    const cloud = window.okDesktop?.cloud;
    assert(cloud);
    const messages: string[] = [];
    vi.spyOn(cloud, 'removeAsset').mockImplementation(async ({ relPath }) => {
      messages.push(`remove ${relPath}`);
      return { ok: true };
    });
    vi.spyOn(cloud, 'retryAsset').mockImplementation(async ({ relPath }) => {
      messages.push(`retry ${relPath}`);
      return { ok: true };
    });
    vi.spyOn(cloud, 'revealAsset').mockImplementation(async ({ relPath }) => {
      messages.push(`reveal ${relPath}`);
      return { ok: true };
    });
    onTestFinished(() => vi.restoreAllMocks());
    const pressed = vi.fn();
    editor.view.dom.addEventListener('click', pressed);
    editor.view.dom.addEventListener('mousedown', pressed);
    if (input === 'touch') {
      await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
    }
    if (input === 'keyboard') {
      screen.getByRole('button', { name: 'After the editor' }).focus();
      for (const _button of within(strip).getAllByRole('button'))
        await userEvent.tab({ shift: true });
    }
    for (const name of [
      'Remove photo.png',
      'Reveal in Finder: photo.png',
      'Try again: photo.png',
    ]) {
      const button = within(strip).getByRole('button', { name });
      if (input === 'pointer') await userEvent.click(button);
      else if (input === 'keyboard') {
        expect(document.activeElement).toBe(button);
        await userEvent.keyboard('{Enter}');
        await userEvent.tab();
      } else await tapElementCenter(button);
    }
    expect(messages).toEqual([
      'remove docs/photo.png',
      'reveal docs/photo.png',
      'retry docs/photo.png',
    ]);
    expect(pressed).not.toHaveBeenCalled();
  },
);
