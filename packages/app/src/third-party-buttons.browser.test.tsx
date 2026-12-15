import { gotoLine, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { EditorView, keymap } from '@codemirror/view';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { Popover } from '@visimer/dom';
import { FileIcon } from 'lucide-react';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { EmptyHomeCard } from '@/components/home/EmptyHomeCard';
import { BaseToaster } from '@/components/ui/base-toast';
import { okCmTheme } from '@/editor/extensions/cm-theme';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import { resolvedStyle } from '../tests/foundation/resolved-style.test-helper';
import { applyTheme, THEME_CASES } from '../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../tests/foundation/theme-contrast.test-helper';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.colorTheme;
  document.documentElement.classList.remove('dark');
  for (const editor of document.querySelectorAll('.cm-editor')) {
    EditorView.findFromDOM(editor as HTMLElement)?.destroy();
  }
  for (const testHost of document.querySelectorAll('[data-test-host]')) testHost.remove();
});

function look(element: Element, properties: string[]): Record<string, string> {
  const style = getComputedStyle(element);
  return Object.fromEntries(
    properties.map((property) => [property, style.getPropertyValue(property)]),
  );
}

function host(className = ''): HTMLElement {
  const element = document.createElement('div');
  element.dataset.testHost = '';
  element.className = className;
  document.body.appendChild(element);
  return element;
}

describe.each(THEME_CASES)('$id $kind', (theme) => {
  test('CodeMirror search and go-to-line buttons outside markdown source mode use the theme', () => {
    applyTheme(theme);
    const view = new EditorView({
      doc: 'first line\nsecond line\n',
      extensions: [okCmTheme({ dark: theme.kind === 'dark' }), search(), keymap.of(searchKeymap)],
      parent: host(),
    });
    openSearchPanel(view);
    gotoLine(view);

    const buttons = view.dom.querySelectorAll('.cm-panels .cm-button');
    const dialogButton = view.dom.querySelector('.cm-dialog .cm-button');
    expect(dialogButton, 'go-to-line dialog button').not.toBeNull();
    expect(buttons.length).toBeGreaterThan(1);
    for (const button of buttons) {
      expect(
        look(button, [
          'background-image',
          'background-color',
          'color',
          'border-top-color',
          'border-top-left-radius',
        ]),
        button.textContent ?? '',
      ).toEqual({
        'background-image': 'none',
        'background-color': resolvedStyle('background-color', 'var(--background)'),
        color: resolvedStyle('color', 'var(--foreground)'),
        'border-top-color': resolvedStyle('border-top-color', 'var(--border)'),
        'border-top-left-radius': resolvedStyle('border-top-left-radius', 'var(--radius-md)'),
      });
    }
    const lineField = view.dom.querySelector('.cm-dialog .cm-textfield');
    const findField = view.dom.querySelector('.cm-search .cm-textfield');
    if (!lineField || !findField) throw new Error('panel fields missing');
    expect(document.activeElement).toBe(lineField);
    const field = {
      'background-color': resolvedStyle('background-color', 'var(--background)'),
      color: resolvedStyle('color', 'var(--foreground)'),
    };
    const fieldLook = ['background-color', 'color', 'border-top-color'];
    expect(look(lineField, fieldLook)).toEqual({
      ...field,
      'border-top-color': resolvedStyle('border-top-color', 'var(--ring)'),
    });
    expect(look(findField, fieldLook)).toEqual({
      ...field,
      'border-top-color': resolvedStyle('border-top-color', 'var(--input)'),
    });
  });

  test('Mermaid canvas popover and lifeline buttons use the theme colors', async () => {
    applyTheme(theme);
    const canvas = host('ok-mermaid-svg mw-canvas');
    const overlay = document.createElement('div');
    canvas.appendChild(overlay);
    const plus = document.createElement('button');
    plus.className = 'mw-lifeline-plus';
    plus.textContent = '+';
    overlay.appendChild(plus);
    new Popover(overlay).show(new DOMRect(0, 0, 10, 10), [
      { title: 'Active choice', glyph: 'A', active: true },
      { title: 'Delete', glyph: 'D', danger: true },
    ]);

    const primary = {
      'background-color': resolvedStyle('background-color', 'var(--primary)'),
      color: resolvedStyle('color', 'var(--primary-foreground)'),
    };
    expect(look(plus, ['background-color', 'color'])).toEqual(primary);
    expect(textMeasurement(plus).ratio, 'lifeline plus contrast').toBeGreaterThanOrEqual(4.5);
    const active = canvas.querySelector('.mw-popover-btn.active');
    if (!active) throw new Error('active popover button missing');
    expect(look(active, ['background-color', 'color'])).toEqual(primary);
    expect(textMeasurement(active).ratio, 'active button contrast').toBeGreaterThanOrEqual(4.5);

    const danger = canvas.querySelector<HTMLElement>('.mw-popover-btn.danger');
    if (!danger) throw new Error('danger popover button missing');
    await page.elementLocator(danger).hover();
    expect(getComputedStyle(danger).color).toBe(resolvedStyle('color', 'var(--destructive)'));
  });

  test('empty Home cards keep the theme border', () => {
    applyTheme(theme);
    render(
      <EmptyHomeCard
        icon={FileIcon}
        title="Start writing"
        description="Create a page"
        onClick={() => {}}
      />,
    );
    const card = screen.getByRole('button', { name: /Start writing/ });
    expect(getComputedStyle(card).borderTopColor).toBe(
      resolvedStyle('border-top-color', 'var(--border)'),
    );
  });

  test('a hovered toast close button uses the theme muted surface', async () => {
    applyTheme(theme);
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    act(() => {
      toast.show({ title: 'Saved', lifetime: { kind: 'until-closed' } });
    });
    try {
      const notification = await screen.findByRole('dialog', { name: 'Saved' });
      await expect
        .element(page.elementLocator(notification))
        .not.toHaveAttribute('data-starting-style');
      await Promise.all(notification.getAnimations().map((animation) => animation.finished));

      const close = screen.getByRole('button', { name: 'Close toast' });
      await page.elementLocator(close).hover();
      await expect
        .poll(() => look(close, ['background-color', 'color']))
        .toEqual({
          'background-color': resolvedStyle('background-color', 'var(--muted)'),
          color: resolvedStyle('color', 'var(--popover-foreground)'),
        });
    } finally {
      act(() => {
        toast.clearAll();
      });
    }
  });
});
