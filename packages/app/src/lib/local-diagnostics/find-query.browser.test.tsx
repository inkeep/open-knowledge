import { screen, waitFor } from '@testing-library/react';
import { Editor, Extension, isMacOS } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ProseFindBar } from '@/components/ProseFindBar';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { sharedExtensions } from '@/editor/extensions/shared';
import { FindReplaceController } from '@/editor/find-replace/FindReplaceController';
import { findReplacePluginKey } from '@/editor/find-replace/tiptap-find-replace-extension';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import { chooseRecording } from '@/settings/root/browser-device-settings.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { LocalDiagnosticEntry } from './diagnostic-entry';
import { installLocalDiagnosticRecorder } from './install-recorder';
import { DIAGNOSTIC_PAGE } from './page-lifecycle';
import { localDiagnosticRecording } from './recorder';
import { leaveSignedInCloudPage, showSignedInCloudPage } from './signed-in-cloud-page.test-helper';

const DOC_NAME = 'notes/find-plan';
const QUERY = 'quokka';
const TEXT = `The ${QUERY} crossed. A second ${QUERY} waited. Then a third ${QUERY} left.`;

type MarkEntry = Extract<LocalDiagnosticEntry, { kind: 'mark' }>;

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installLocalDiagnosticRecorder(browserDeviceSettings.follow);
});

afterEach(async () => {
  uninstall();
  await localDiagnosticRecording.clear();
  document.body.replaceChildren();
  leaveSignedInCloudPage();
});

async function findMarks(): Promise<{ text: string; marks: MarkEntry[] }> {
  const text = await (await localDiagnosticRecording.export()).text();
  const parsed: { entries: LocalDiagnosticEntry[] } = JSON.parse(text);
  const marks = parsed.entries.filter(
    (entry): entry is MarkEntry => entry.kind === 'mark' && entry.name === 'ok/find/query',
  );
  return { text, marks };
}

function tabMarker(): string {
  const key = Object.keys(sessionStorage).find((name) =>
    name.includes('ok-diagnostics-page-alive'),
  );
  const value = key === undefined ? null : sessionStorage.getItem(key);
  if (value === null) throw new Error('the page wrote no tab marker');
  return value;
}

function markerDuringScans(): { extension: Extension; seen: unknown[] } {
  const seen: unknown[] = [];
  const extension = Extension.create({
    name: 'markerDuringScans',
    addProseMirrorPlugins: () => [
      new Plugin({
        state: {
          init: () => null,
          apply(tr) {
            const meta: unknown = tr.getMeta(findReplacePluginKey);
            if (
              typeof meta === 'object' &&
              meta !== null &&
              Reflect.get(meta, 'type') === 'setQuery' &&
              Reflect.get(meta, 'query') !== ''
            )
              seen.push(JSON.parse(tabMarker()).lastFind);
            return null;
          },
        },
      }),
    ],
  });
  return { extension, seen };
}

describe('a find query is recorded by its size, never its text', () => {
  test('the editor find records each dispatch of a query with the match count the bar shows', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const scans = markerDuringScans();
    const editor = new Editor({
      element: host,
      extensions: [...sharedExtensions, scans.extension],
      content: `<p>${TEXT}</p>`,
    });
    registerEditor(DOC_NAME, editor);
    const view = renderWithI18n(
      <FindReplaceController activeDocName={DOC_NAME} isSourceMode={false} />,
    );
    try {
      await userEvent.keyboard(isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}');
      const input = await screen.findByRole('textbox', { name: /find/i });
      await userEvent.click(input);
      await userEvent.keyboard('{Enter}');
      await userEvent.fill(input, QUERY);
      const bar = await screen.findByTestId('find-replace-bar');
      await waitFor(() => expect(bar.dataset.findTotal).toBe('3'));

      const { text, marks } = await findMarks();
      expect(marks.map((entry) => entry.props?.queryLength)).toEqual([QUERY.length]);
      expect(marks.at(-1)?.props).toEqual({
        source: 'editor',
        page: DIAGNOSTIC_PAGE,
        queryLength: QUERY.length,
        matches: Number(bar.dataset.findTotal),
        docSize: editor.state.doc.content.size,
        caseSensitive: false,
        wholeWord: false,
      });
      expect(marks.at(-1)?.duration).toEqual(expect.any(Number));
      expect(text).not.toContain(QUERY);
      expect(JSON.parse(tabMarker()).lastFind).toEqual({
        queryLength: QUERY.length,
        docSize: editor.state.doc.content.size,
        startedAt: expect.any(Number),
        finishedAt: expect.any(Number),
        matches: 3,
      });
      expect(tabMarker()).not.toContain(QUERY);
      expect(scans.seen.at(-1)).toEqual({
        queryLength: QUERY.length,
        docSize: editor.state.doc.content.size,
        startedAt: expect.any(Number),
      });
    } finally {
      view.unmount();
      unregisterEditor(DOC_NAME, editor);
      editor.destroy();
    }
  });

  function Viewer({ text }: { text: string }) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    return (
      <div>
        <ProseFindBar containerRef={containerRef} onClose={() => {}} />
        <div ref={containerRef}>
          <p>{text}</p>
        </div>
      </div>
    );
  }

  test('the file viewer find records each search with its match count and text length', async () => {
    const view = renderWithI18n(<Viewer text={TEXT} />);
    try {
      await userEvent.fill(await screen.findByRole('textbox', { name: /find in file/i }), QUERY);
      await screen.findByText('1/3');

      const { text, marks } = await findMarks();
      expect(marks.map((entry) => entry.props)).toEqual([
        {
          source: 'viewer',
          page: DIAGNOSTIC_PAGE,
          queryLength: QUERY.length,
          matches: 3,
          textLength: TEXT.length,
        },
      ]);
      expect(text).not.toContain(QUERY);
    } finally {
      view.unmount();
    }
  });

  test('the file viewer find matches text whose lowercase form is longer than the original', async () => {
    const view = renderWithI18n(<Viewer text="İzmir and Izmir" />);
    try {
      await userEvent.fill(await screen.findByRole('textbox', { name: /find in file/i }), 'MIR');
      await screen.findByText('1/2');

      expect((await findMarks()).marks[0]?.props?.matches).toBe(2);
      expect([...(CSS.highlights.get('ok-find') ?? [])].map(String)).toEqual(['mir', 'mir']);
    } finally {
      view.unmount();
    }
  });

  test('the file viewer find matches a capitalized Greek word ending in sigma as the editor does', async () => {
    const view = renderWithI18n(<Viewer text="ΟΔΟΣ and οδος" />);
    try {
      await userEvent.fill(await screen.findByRole('textbox', { name: /find in file/i }), 'ΟΔΟΣ');
      await screen.findByText('1/2');

      expect((await findMarks()).marks[0]?.props?.matches).toBe(2);
      expect([...(CSS.highlights.get('ok-find') ?? [])].map(String)).toEqual(['ΟΔΟΣ', 'οδος']);
    } finally {
      view.unmount();
    }
  });
});
