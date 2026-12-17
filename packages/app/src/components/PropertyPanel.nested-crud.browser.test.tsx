import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

withAppStylesheet();

function renderPanel(documentPath: string, fenced: string) {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  onTestFinished(() => websocketProvider.destroy());
  const provider = new HocuspocusProvider({ websocketProvider, name: documentPath });
  onTestFinished(() => provider.destroy());
  const source = provider.document.getText('source');
  source.insert(0, fenced);

  renderWithI18n(
    <TooltipProvider>
      <PropertyProvider>
        <PropertyPanel provider={provider} />
      </PropertyProvider>
    </TooltipProvider>,
  );

  return { readMap: () => readFmMap(source.toString()), readSource: () => source.toString() };
}

const firstItemRemove = page.getByRole('button', { name: 'Remove item 1', exact: true });

describe('PropertyPanel — nested CRUD (US-007)', () => {
  test('editing a nested scalar leaf commits via binding.patchPath and persists', async () => {
    const { readMap } = renderPanel(
      'nested-edit-leaf-doc',
      '---\nname: skill\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n---\n',
    );
    const version = page.getByRole('textbox', { name: 'version value', exact: true });
    await expect.element(version).toHaveValue('1.0.0');

    await version.fill('2.0.0');
    await expect.element(version).toHaveFocus();
    await userEvent.tab();

    expect(readMap()).toEqual({
      name: 'skill',
      metadata: { version: '2.0.0', author: 'Inkeep' },
    });
  });

  test('deleting a nested key removes ONLY that leaf and preserves siblings', async () => {
    const { readMap } = renderPanel(
      'nested-delete-leaf-doc',
      '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n  license: MIT\n---\n',
    );

    await page.getByRole('button', { name: 'Remove version', exact: true }).click();
    expect(readMap()).toEqual({ metadata: { author: 'Inkeep', license: 'MIT' } });
  });

  test('renaming a nested key uses binding.renamePath (preserves source position)', async () => {
    const { readMap, readSource } = renderPanel(
      'nested-rename-leaf-doc',
      '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n  license: MIT\n---\n',
    );

    await page.getByRole('button', { name: 'author', exact: true }).click();
    const rename = page.getByRole('textbox', { name: 'Rename author', exact: true });
    await rename.fill('maintainer');
    await expect.element(rename).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    expect(readMap()).toEqual({
      metadata: { version: '1.0.0', maintainer: 'Inkeep', license: 'MIT' },
    });
    const fenced = readSource();
    expect(fenced.indexOf('version:')).toBeLessThan(fenced.indexOf('maintainer:'));
    expect(fenced.indexOf('maintainer:')).toBeLessThan(fenced.indexOf('license:'));
  });

  test('editing a deeply nested leaf (depth 2) commits via the path API', async () => {
    const { readMap } = renderPanel(
      'nested-edit-depth2-doc',
      '---\nouter:\n  inner:\n    leaf: "old"\n    other: keep\n---\n',
    );

    await page.getByRole('button', { name: 'Expand inner', exact: true }).click();
    const leaf = page.getByRole('textbox', { name: 'leaf value', exact: true });
    await expect.element(leaf).toHaveValue('old');
    await leaf.fill('new');
    await expect.element(leaf).toHaveFocus();
    await userEvent.tab();

    expect(readMap()).toEqual({ outer: { inner: { leaf: 'new', other: 'keep' } } });
  });

  test('nested rename to an existing sibling shows duplicate-name error and does not mutate', async () => {
    const { readMap } = renderPanel(
      'nested-rename-dup-doc',
      '---\nmetadata:\n  version: "1.0.0"\n  author: Inkeep\n---\n',
    );

    await page.getByRole('button', { name: 'version', exact: true }).click();
    const rename = page.getByRole('textbox', { name: 'Rename version', exact: true });
    await rename.fill('author');
    await expect.element(rename).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect
      .element(page.getByTestId('property-name-rename-error'))
      .toMatchTextContent(/author/);
    expect(readMap()).toEqual({ metadata: { version: '1.0.0', author: 'Inkeep' } });
  });
});

describe('PropertyPanel — array-of-objects CRUD (US-008)', () => {
  test('adding an item appends an empty object at end via binding.patchPath', async () => {
    const { readMap } = renderPanel(
      'aoo-add-doc',
      '---\nauthors:\n  - name: A\n  - name: B\n---\n',
    );

    await page.getByRole('button', { name: 'Add item to authors', exact: true }).click();
    expect(readMap()).toEqual({ authors: [{ name: 'A' }, { name: 'B' }, {}] });
  });

  test('removing an item splices the sequence and renumbers remaining indices', async () => {
    const { readMap } = renderPanel(
      'aoo-remove-doc',
      '---\nauthors:\n  - name: A\n  - name: B\n  - name: C\n---\n',
    );

    await firstItemRemove.click();
    expect(readMap()).toEqual({ authors: [{ name: 'B' }, { name: 'C' }] });
  });

  test('removing the last item drops the property (no bare-[] scalar-list dead-end)', async () => {
    const { readMap } = renderPanel('aoo-last-remove-doc', '---\nauthors:\n  - name: Solo\n---\n');

    await firstItemRemove.click();
    expect(readMap()).toEqual({});
  });

  test('a successful item delete leaves no array-item-error markers', async () => {
    const { readMap } = renderPanel(
      'aoo-error-clear-doc',
      '---\nauthors:\n  - name: A\n  - name: B\n---\n',
    );

    await firstItemRemove.click();
    expect(readMap()).toEqual({ authors: [{ name: 'B' }] });
    await expect.element(page.getByTestId('array-item-error'), { timeout: 0 }).toHaveLength(0);
  });

  test('editing a field within an item commits at item-index path', async () => {
    const { readMap } = renderPanel(
      'aoo-edit-doc',
      '---\nauthors:\n  - name: A\n  - name: B\n---\n',
    );

    const names = page.getByRole('textbox', { name: 'name value', exact: true });
    await expect.element(names).toHaveLength(2);
    const second = names.nth(1);
    await expect.element(second).toHaveValue('B');
    await second.fill('Bee');
    await expect.element(second).toHaveFocus();
    await userEvent.tab();

    expect(readMap()).toEqual({ authors: [{ name: 'A' }, { name: 'Bee' }] });
  });

  test('scalar arrays still render via the chip ListWidget (no regression)', async () => {
    renderPanel('aoo-scalar-regression-doc', '---\ntags:\n  - alpha\n  - beta\n---\n');

    const tags = page.getByTestId('list-widget');
    await expect
      .element(tags.getByRole('button', { name: 'Open documents tagged #alpha', exact: true }))
      .toBeVisible();
    await expect
      .element(tags.getByRole('button', { name: 'Open documents tagged #beta', exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByTestId('array-of-objects-widget'), {
        timeout: 0,
      })
      .not.toBeInTheDocument();
  });
});
