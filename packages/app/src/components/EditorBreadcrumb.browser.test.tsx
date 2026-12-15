import { cleanup, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { textMeasurement } from '../../tests/foundation/theme-contrast.test-helper';
import { EditorBreadcrumb } from './EditorBreadcrumb';

const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(() => {
  cleanup();
  applyTheme('light');
});

describe.each([
  {
    name: 'folder',
    props: { docName: 'Guides/Examples/Charlie.md' },
    labels: ['Guides', 'Examples'],
  },
  {
    name: 'filename',
    props: {
      docName: 'Guides/Examples/Charlie.md',
      includeCurrentPage: true,
      emphasizeCurrentPage: false,
      showFolders: false,
    },
    labels: ['Charlie'],
  },
])('EditorBreadcrumb $name contrast', ({ name, props, labels }) => {
  test.each(THEMES)('keeps text readable and secondary in the %s theme', async (theme) => {
    applyTheme(theme);
    const { container } = renderWithI18n(
      <div className="bg-background p-4 text-foreground">
        <h1>Document title</h1>
        <EditorBreadcrumb {...props} />
      </div>,
    );
    const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
    const title = textMeasurement(screen.getByRole('heading'));

    for (const label of labels) {
      const element = within(breadcrumb).getByText(label);
      const measurement = textMeasurement(element);
      const report = await colorContrastOf(element);
      const evidence = JSON.stringify({ theme, name, label, measurement, title, report });

      console.info(evidence);
      expect.soft(measurement.ratio, evidence).toBeGreaterThanOrEqual(4.5);
      expect.soft(measurement.ratio, evidence).toBeLessThan(title.ratio);
      expect.soft(report.checked, evidence).toHaveLength(1);
      expect.soft(report.failing, evidence).toEqual([]);
      expect.soft(report.undetermined, evidence).toEqual([]);
    }

    await page.screenshot({
      element: container,
      path: `test-results/breadcrumb-${name}-${theme}.png`,
    });
  });
});

describe('EditorBreadcrumb collapsed path contrast', () => {
  test.each(THEMES)(
    'keeps the omitted-folders cue at least 3:1 against its background in the %s theme',
    async (theme) => {
      applyTheme(theme);
      const { container } = renderWithI18n(
        <div className="bg-background p-4 text-foreground">
          <EditorBreadcrumb docName="alpha/beta/gamma/delta/epsilon/zeta/long-path" />
        </div>,
      );
      const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
      const cue = within(breadcrumb).getByTitle('beta / gamma / delta').querySelector('svg');
      if (!cue) throw new Error('Collapsed breadcrumb rendered no omission glyph');
      const stroke = getComputedStyle(cue).stroke;
      const measurement = textMeasurement(cue);
      const evidence = JSON.stringify({ theme, stroke, measurement });

      console.info(evidence);
      expect.soft(stroke, evidence).toBe(measurement.foreground);
      expect.soft(measurement.ratio, evidence).toBeGreaterThanOrEqual(3);

      await page.screenshot({
        element: container,
        path: `test-results/breadcrumb-collapsed-${theme}.png`,
      });
    },
  );
});
