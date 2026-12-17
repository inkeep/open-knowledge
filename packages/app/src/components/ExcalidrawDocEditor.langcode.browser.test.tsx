import { setupI18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';

const { boardProps } = vi.hoisted(() => ({ boardProps: [] as Record<string, unknown>[] }));

vi.mock('@excalidraw/excalidraw', () => ({
  CaptureUpdateAction: { NEVER: 'never' },
  Excalidraw: (props: Record<string, unknown>) => {
    boardProps.push(props);
    return <div data-testid="excalidraw-stub" />;
  },
  restoreElements: (elements: unknown) => (elements as unknown[] | undefined) ?? [],
  restoreAppState: () => ({}),
  serializeAsJSON: () => '{}',
  getNonDeletedElements: (elements: unknown) => elements,
}));

const { ExcalidrawDocEditor } = await import('./ExcalidrawDocEditor.tsx');

function renderBoard(locale: string) {
  const i18n = setupI18n({ locale, messages: { en: {}, ur: {}, 'zh-Hans': {} } });
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  render(
    <I18nProvider i18n={i18n}>
      <ExcalidrawDocEditor
        provider={
          { document: doc, awareness: null, configuration: { name: 'board.excalidraw' } } as never
        }
        canClaimFocus
        announce={() => {}}
      />
    </I18nProvider>,
  );
  return i18n;
}

function latestLangCode() {
  return boardProps.at(-1)?.langCode;
}

describe('the Excalidraw board editor', () => {
  beforeEach(() => {
    boardProps.length = 0;
  });

  afterEach(cleanup);

  test('hands the board the language the reader is already using', () => {
    renderBoard('zh-Hans');

    expect(latestLangCode()).toBe('zh-CN');
  });

  test('hands the board English when the reader has no board translation', () => {
    renderBoard('ur');

    expect(latestLangCode()).toBe('en');
  });

  test('follows a language switch made while the board is already open', () => {
    const i18n = renderBoard('en');
    expect(latestLangCode()).toBe('en');

    act(() => {
      i18n.activate('zh-Hans');
    });

    expect(latestLangCode()).toBe('zh-CN');
  });
});
