import { EditorView } from '@codemirror/view';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { enterBrain } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillMarkdownViewer } from './SkillMarkdownViewer';

vi.mock(import('@/lib/brain-listing'), () => ({
  listBrainEntries: async () => ({ entries: [] }),
}));

afterEach(() => {
  cleanup();
});

test('an unknown component in a skill file shows its whole source read-only', async () => {
  renderWithI18n(
    <SkillMarkdownViewer
      fileName="SKILL.md"
      text={'Intro.\n\n<Widget tone="calm">\n\nWidget body.\n\n</Widget>\n'}
    />,
  );
  const content = await waitFor(
    () => {
      const element = document.querySelector<HTMLElement>('.raw-mdx-fallback-cm .cm-content');
      expect(element?.textContent).toContain('<Widget tone="calm">');
      return element as HTMLElement;
    },
    { timeout: 15_000 },
  );
  expect(content.textContent).toContain('Widget body.');
  expect(content.textContent).toContain('</Widget>');
  expect(content.getAttribute('contenteditable')).toBe('false');
});

describe('a file: link in a skill preview in a desktop window showing a brain on this computer', () => {
  const NOTES = 'file:///Users/ana/notes.pdf';

  function desktopBrainWindow() {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { openFileLink: () => 'opened', openExternal: () => undefined },
    });
    enterBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('22222222-2222-4222-8222-222222222222') ??
          expect.unreachable('a brain ID'),
      },
      server: location.origin,
    });
    return desktop;
  }

  test('a click opens nothing, while a web link in the same preview still opens', async () => {
    const desktop = desktopBrainWindow();
    renderWithI18n(
      <SkillMarkdownViewer
        fileName="SKILL.md"
        text={`See [notes](${NOTES}) and [docs](https://example.com/docs).\n`}
      />,
    );
    const fileLink = await screen.findByRole('link', { name: `Link: ${NOTES}` });
    const webLink = screen.getByRole('link', { name: 'Link: https://example.com/docs' });

    await userEvent.click(fileLink);
    await userEvent.click(webLink);

    await waitFor(() =>
      expect(desktop.requests.openExternal).toEqual(['https://example.com/docs']),
    );
    expect(desktop.requests.openFileLink).toEqual([]);
  });

  test('a Cmd/Ctrl-click inside an unknown component opens nothing', async () => {
    const desktop = desktopBrainWindow();
    renderWithI18n(
      <SkillMarkdownViewer
        fileName="SKILL.md"
        text={`<Widget tone="calm">\n\nSee [notes](${NOTES}).\n\n</Widget>\n`}
      />,
    );
    const content = await waitFor(
      () => {
        const element = document.querySelector<HTMLElement>('.raw-mdx-fallback-cm .cm-content');
        expect(element?.textContent).toContain(`[notes](${NOTES})`);
        return element as HTMLElement;
      },
      { timeout: 15_000 },
    );
    const view = EditorView.findFromDOM(content) ?? expect.unreachable('a source view');
    const coords =
      view.coordsAtPos(view.state.doc.toString().indexOf('[notes]') + 2) ??
      expect.unreachable('coordinates inside the link');

    view.contentDOM.dispatchEvent(
      new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        [primaryModifierKey() === 'Meta' ? 'metaKey' : 'ctrlKey']: true,
        clientX: coords.left + 1,
        clientY: (coords.top + coords.bottom) / 2,
      }),
    );

    expect(desktop.requests.openFileLink).toEqual([]);
  });
});
