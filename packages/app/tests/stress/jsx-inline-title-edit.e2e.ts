import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const CALLOUT = '.jsx-component-wrapper[data-component-type="callout"]';
const GFM_CALLOUT = '.jsx-component-wrapper[data-component-type="gfmcallout"]';
const ACCORDION = '.jsx-component-wrapper[data-component-type="accordion"]';
const TABS = '.jsx-component-wrapper[data-component-type="tabs"]';
const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const TABS_SEED =
  '<Tabs>\n<Tab label="First">\n\nOne.\n\n</Tab>\n\n<Tab label="Second">\n\nTwo.\n\n</Tab>\n</Tabs>\n\nAfter.\n';

interface ApiSeed {
  seedDocs: (docs: Array<{ name: string; markdown: string }>) => Promise<unknown>;
}

function readSource(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

async function openDoc(page: Page, api: ApiSeed, seed: string): Promise<string> {
  const documentPath = `jsx-inline-title-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: seed }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect.poll(() => readSource(page)).toBe(seed);
  return documentPath;
}

async function retype(
  page: Page,
  field: Locator,
  text: string,
  finish: 'Enter' | 'Escape' | 'blur',
  start: 'click' | 'dblclick' = 'click',
) {
  if (start === 'dblclick') await field.dblclick();
  else await field.click();
  await expect(field).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  if (text === '') await page.keyboard.press('Backspace');
  else await page.keyboard.type(text);
  if (finish === 'blur') {
    await page.locator(`${EDITOR} p`, { hasText: 'After.' }).click();
  } else {
    await page.keyboard.press(finish);
  }
  await expect(field).not.toBeFocused();
}

test('typing in a Callout title rewrites only the title attribute', async ({ page, api }) => {
  const seed = '<Callout type="note" title="Old title">\nBody line.\n</Callout>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const title = page.locator(CALLOUT).getByRole('textbox', { name: 'Title' });
  await expect(title).toHaveText('Old title');

  await retype(page, title, 'New title', 'Enter');

  await expect.poll(() => readSource(page)).toBe(seed.replace('Old title', 'New title'));
  await expect(title).toHaveText('New title');
  await expect(page.locator(EDITOR)).toBeFocused();
});

test('Escape in a Callout title keeps the old title', async ({ page, api }) => {
  const seed = '<Callout type="note" title="Old title">\nBody line.\n</Callout>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const title = page.locator(CALLOUT).getByRole('textbox', { name: 'Title' });

  await retype(page, title, 'Discarded', 'Escape');

  await expect(title).toHaveText('Old title');
  await expect(page.locator(EDITOR)).toBeFocused();
  expect(await readSource(page)).toBe(seed);
});

test('a Callout with no title takes one from its header', async ({ page, api }) => {
  const seed = '<Callout type="note">\nBody line.\n</Callout>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const callout = page.locator(CALLOUT);
  await callout.locator('p').first().hover();
  const title = callout.getByRole('textbox', { name: 'Title' });

  await retype(page, title, 'Fresh title', 'blur');

  await expect.poll(() => readSource(page)).toContain('title="Fresh title"');
  await expect(title).toHaveText('Fresh title');
});

test('a cleared optional title leaves the document without the attribute', async ({
  page,
  api,
}) => {
  const seed = '<Callout type="note" title="Old title">\nBody line.\n</Callout>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const title = page.locator(CALLOUT).getByRole('textbox', { name: 'Title' });

  await retype(page, title, '', 'Enter');

  await expect.poll(() => readSource(page)).toBe(seed.replace(' title="Old title"', ''));
  await expect(title).toHaveText('');
});

test('an emptied Accordion title restores the old title on Enter and on blur', async ({
  page,
  api,
}) => {
  const seed = '<Accordion title="Old heading" defaultOpen>\nInside.\n</Accordion>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const title = page.locator(ACCORDION).locator('.accordion-title');

  await retype(page, title, '', 'Enter', 'dblclick');
  await expect(title).toHaveText('Old heading');
  await retype(page, title, '', 'blur', 'dblclick');
  await expect(title).toHaveText('Old heading');

  expect(await readSource(page)).toBe(seed);
});

test('a blur with no typing keeps a title that another writer changed meanwhile', async ({
  page,
  api,
}) => {
  const seed = '<Callout type="note" title="Old title">\nBody line.\n</Callout>\n\nAfter.\n';
  const documentPath = await openDoc(page, api, seed);
  const title = page.locator(CALLOUT).getByRole('textbox', { name: 'Title' });
  await title.click();
  await expect(title).toBeFocused();

  const fromPeer = seed.replace('Old title', 'Peer title');
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => readSource(page)).toBe(fromPeer);
  await expect(title).toBeFocused();
  await expect(title).toHaveText('Old title');
  await page.locator(`${EDITOR} p`, { hasText: 'After.' }).click();
  await expect(title).not.toBeFocused();

  await expect(title).toHaveText('Peer title');
  expect(await readSource(page)).toBe(fromPeer);
});

test('a GFM alert title edit keeps the blockquote syntax', async ({ page, api }) => {
  const seed = '> [!TIP] Old tip\n> Tip body.\n\nAfter.\n';
  await openDoc(page, api, seed);
  const title = page.locator(GFM_CALLOUT).getByRole('textbox', { name: 'Title' });
  await expect(title).toHaveText('Old tip');

  await retype(page, title, 'New tip', 'Enter');

  await expect.poll(() => readSource(page)).toContain('> [!TIP] New tip\n');
  const source = await readSource(page);
  expect(source).toContain('> Tip body.\n\nAfter.\n');
  expect(source).not.toContain('<Callout');
});

test('a double click edits the Accordion title and description and leaves it open', async ({
  page,
  api,
}) => {
  const seed =
    '<Accordion title="Old heading" description="Old note" defaultOpen>\nInside.\n</Accordion>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const accordion = page.locator(ACCORDION);
  const details = accordion.locator('details');
  await expect(details).toHaveAttribute('open', '');

  await retype(page, accordion.locator('.accordion-title'), 'New heading', 'Enter', 'dblclick');
  await expect(details).toHaveAttribute('open', '');
  await retype(page, accordion.locator('.accordion-description'), 'New note', 'Enter', 'dblclick');
  await expect(details).toHaveAttribute('open', '');

  await expect
    .poll(() => readSource(page))
    .toBe(seed.replace('Old heading', 'New heading').replace('Old note', 'New note'));
});

test('a click on an Accordion title opens and closes it without an edit', async ({ page, api }) => {
  const seed = '<Accordion title="Old heading">\nInside.\n</Accordion>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const accordion = page.locator(ACCORDION);
  const details = accordion.locator('details');
  const title = accordion.locator('.accordion-title');
  await expect(details).not.toHaveAttribute('open');

  await title.click();
  await expect(details).toHaveAttribute('open', '');
  await expect(accordion.getByRole('textbox', { name: 'Title' })).toHaveCount(0);
  await title.click();
  await expect(details).not.toHaveAttribute('open');

  expect(await readSource(page)).toBe(seed);
});

test('a double click on an Accordion title selects the whole title', async ({ page, api }) => {
  const seed = '<Accordion title="Old heading">\nInside.\n</Accordion>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const accordion = page.locator(ACCORDION);
  const title = accordion.locator('.accordion-title');

  await title.dblclick();
  const field = accordion.getByRole('textbox', { name: 'Title' });
  await expect(field).toBeFocused();
  await page.keyboard.type('New heading');
  await page.keyboard.press('Enter');

  await expect.poll(() => readSource(page)).toBe(seed.replace('Old heading', 'New heading'));
  await expect(accordion.locator('details')).not.toHaveAttribute('open');
});

test('a double click on a grouped Accordion title keeps the open sibling open', async ({
  page,
  api,
}) => {
  const seed =
    '<Accordion title="First" name="faq">\nOne.\n</Accordion>\n\n<Accordion title="Second" name="faq" defaultOpen>\nTwo.\n</Accordion>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const first = page.locator(ACCORDION).nth(0);
  const second = page.locator(ACCORDION).nth(1);
  await expect(second.locator('details')).toHaveAttribute('open', '');

  await retype(page, first.locator('.accordion-title'), 'Renamed', 'Enter', 'dblclick');

  await expect.poll(() => readSource(page)).toBe(seed.replace('"First"', '"Renamed"'));
  await expect(first.locator('details')).not.toHaveAttribute('open');
  await expect(second.locator('details')).toHaveAttribute('open', '');
});

test('a double click on a grouped Accordion title edits it when the open sibling above closes', async ({
  page,
  api,
}) => {
  const seed =
    '<Accordion title="First" name="faq" defaultOpen>\nOne.\n</Accordion>\n\n<Accordion title="Second" name="faq">\nTwo.\n</Accordion>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const first = page.locator(ACCORDION).nth(0);
  const second = page.locator(ACCORDION).nth(1);
  await expect(first.locator('details')).toHaveAttribute('open', '');
  await first.getByText('One.').click();
  await page.keyboard.press('End');
  const box = await second.locator('.accordion-title').boundingBox();
  if (!box) throw new Error('the second accordion title has no box');

  await page.mouse.dblclick(box.x + 8, box.y + box.height / 2);
  const field = second.getByRole('textbox', { name: 'Title' });
  await expect(field).toBeFocused();
  await page.keyboard.type('Renamed');
  await page.keyboard.press('Enter');

  await expect.poll(() => readSource(page)).toBe(seed.replace('"Second"', '"Renamed"'));
  await expect(first.locator('details')).toHaveAttribute('open', '');
  await expect(second.locator('details')).not.toHaveAttribute('open');

  await page.keyboard.type('Z');
  await expect
    .poll(() => readSource(page))
    .toBe(seed.replace('"Second"', '"Renamed"').replace('After.', 'ZAfter.'));
});

test('a collapsible Callout title toggles on a click and edits on a double click', async ({
  page,
  api,
}) => {
  const seed =
    '<Callout type="note" title="Old title" collapsible>\nBody line.\n</Callout>\n\nAfter.\n';
  await openDoc(page, api, seed);
  const callout = page.locator(CALLOUT);
  const details = callout.locator('details');
  const title = callout.locator('.callout-title');
  await expect(details).toHaveAttribute('open', '');
  await expect(title).toHaveCSS('cursor', 'pointer');

  await title.click();
  await expect(details).not.toHaveAttribute('open');
  await expect(callout.getByRole('textbox', { name: 'Title' })).toHaveCount(0);

  await retype(page, title, 'New title', 'Enter', 'dblclick');

  await expect.poll(() => readSource(page)).toBe(seed.replace('Old title', 'New title'));
  await expect(details).not.toHaveAttribute('open');
});

const CALLOUT_BLOCK = '<Callout type="note" title="Old title">\nBody line.\n</Callout>\n';
const CODE_BLOCK = '```ts title="old.ts"\nconst a = 1;\n```\n';
const NEXT_COMPONENT = '<Accordion title="Next">\nInside.\n</Accordion>\n';

function calloutTitle(page: Page): Locator {
  return page.locator(CALLOUT).getByRole('textbox', { name: 'Title' });
}

function codeBlockTitle(page: Page): Locator {
  return page.getByTestId('ok-codeblock-title').getByRole('textbox', { name: 'Title' });
}

const CARET_AFTER_TITLE_CASES = [
  {
    name: 'a Callout title with a paragraph after it puts the caret at the paragraph start',
    seed: `# Top\n\n${CALLOUT_BLOCK}\nAfter.\n`,
    title: calloutTitle,
    rename: ['Old title', 'New title'],
    typed: (seed: string) => seed.replace('After.', 'ZAfter.'),
  },
  {
    name: 'a Callout title with a component after it puts the caret between the blocks',
    seed: `# Top\n\n${CALLOUT_BLOCK}\n${NEXT_COMPONENT}`,
    title: calloutTitle,
    rename: ['Old title', 'New title'],
    typed: (seed: string) => seed.replace('</Callout>\n\n', '</Callout>\n\nZ\n\n'),
  },
  {
    name: 'a Callout title at the end of the document puts the caret after the block',
    seed: `# Top\n\n${CALLOUT_BLOCK}`,
    title: calloutTitle,
    rename: ['Old title', 'New title'],
    typed: (seed: string) => `${seed}\nZ\n`,
  },
  {
    name: 'a code block title with a paragraph after it puts the caret at the paragraph start',
    seed: `# Top\n\n${CODE_BLOCK}\nAfter.\n`,
    title: codeBlockTitle,
    rename: ['old.ts', 'new.ts'],
    typed: (seed: string) => seed.replace('After.', 'ZAfter.'),
  },
  {
    name: 'a code block title with a component after it keeps the caret in the code block',
    seed: `# Top\n\n${CODE_BLOCK}\n${NEXT_COMPONENT}`,
    title: codeBlockTitle,
    rename: ['old.ts', 'new.ts'],
    typed: (seed: string) => seed.replace('const a = 1;', 'const a = 1;Z'),
  },
  {
    name: 'a code block title at the end of the document keeps the caret in the code block',
    seed: `# Top\n\n${CODE_BLOCK}`,
    title: codeBlockTitle,
    rename: ['old.ts', 'new.ts'],
    typed: (seed: string) => seed.replace('const a = 1;', 'const a = 1;Z'),
  },
  {
    name: 'a Callout title at the end of a list item puts the caret in the next item',
    seed: '# Top\n\n- item\n\n  <Callout type="note" title="Old title">\n    Body line.\n  </Callout>\n\n- next\n',
    title: calloutTitle,
    rename: ['Old title', 'New title'],
    typed: (seed: string) => seed.replace('- next', '- Znext'),
  },
  {
    name: 'a Callout title at the end of a blockquote puts the caret after the quote',
    seed: '# Top\n\n> quote\n>\n> <Callout type="note" title="Old title">\n> Body line.\n> </Callout>\n\nAfter.\n',
    title: calloutTitle,
    rename: ['Old title', 'New title'],
    typed: (seed: string) => seed.replace('After.', 'ZAfter.'),
  },
  {
    name: 'a code block title with a divider after it keeps the caret in the code block',
    seed: `# Top\n\n${CODE_BLOCK}\n---\n`,
    title: codeBlockTitle,
    rename: ['old.ts', 'new.ts'],
    typed: (seed: string) => seed.replace('const a = 1;', 'const a = 1;Z'),
  },
];

for (const { name, seed, title, rename, typed } of CARET_AFTER_TITLE_CASES) {
  test(`Enter in ${name}`, async ({ page, api }) => {
    const [oldTitle, newTitle] = rename;
    await openDoc(page, api, seed);

    await retype(page, title(page), newTitle, 'Enter');
    await page.keyboard.type('Z');

    await expect.poll(() => readSource(page)).toBe(typed(seed.replace(oldTitle, newTitle)));
  });
}

test('Enter in a tab rename puts the caret right after the Tabs block', async ({ page, api }) => {
  await openDoc(page, api, TABS_SEED);
  const tabs = page.locator(TABS);
  await tabs.getByRole('tab', { name: 'Second' }).dblclick();
  await expect(tabs.getByRole('textbox', { name: 'Tab label' })).toBeFocused();
  await page.keyboard.type('Renamed');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Z');

  await expect
    .poll(() => readSource(page))
    .toBe(TABS_SEED.replace('"Second"', '"Renamed"').replace('After.', 'ZAfter.'));
});

test('Enter in the title of a code block in preview leaves no caret in its hidden code', async ({
  page,
  api,
}) => {
  const seed = '# Top\n\n```html title="demo.html" preview\n<p>Hi</p>\n```\n';
  await openDoc(page, api, seed);

  await retype(page, codeBlockTitle(page), 'page.html', 'Enter');

  await expect.poll(() => readSource(page)).toBe(seed.replace('demo.html', 'page.html'));
  await expect(page.locator(EDITOR)).not.toBeFocused();
});

test('a double click on a tab pill renames that tab and a single click does not', async ({
  page,
  api,
}) => {
  await openDoc(page, api, TABS_SEED);
  const tabs = page.locator(TABS);
  const second = tabs.getByRole('tab', { name: 'Second' });
  await second.click();
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await second.click();
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('textbox', { name: 'Tab label' })).toHaveCount(0);
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);

  await second.dblclick();
  const field = tabs.getByRole('textbox', { name: 'Tab label' });
  await expect(field).toBeFocused();
  await page.keyboard.type('Renamed');
  await page.keyboard.press('Enter');

  await expect.poll(() => readSource(page)).toBe(TABS_SEED.replace('"Second"', '"Renamed"'));
  await expect(tabs.getByRole('tab', { name: 'Renamed' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator(EDITOR)).toBeFocused();
});

test('a click on another tab during a rename keeps the new label and changes the tab', async ({
  page,
  api,
}) => {
  await openDoc(page, api, TABS_SEED);
  const tabs = page.locator(TABS);
  await tabs.getByRole('tab', { name: 'First' }).click();
  await tabs.getByRole('tab', { name: 'First' }).dblclick();
  await expect(tabs.getByRole('textbox', { name: 'Tab label' })).toBeFocused();
  await page.keyboard.type('Renamed');

  await tabs.getByRole('tab', { name: 'Second' }).click();

  await expect(tabs.getByRole('textbox', { name: 'Tab label' })).toHaveCount(0);
  await expect.poll(() => readSource(page)).toBe(TABS_SEED.replace('"First"', '"Renamed"'));
  await expect(tabs.getByRole('tab', { name: 'Second' })).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab', { name: 'Renamed' })).toHaveAttribute(
    'aria-selected',
    'false',
  );
});

interface TabSeed {
  label: string;
  body: string;
}

function tabsDoc(tabs: TabSeed[], after = 'After.'): string {
  const blocks = tabs.map(({ label, body }) => `<Tab label="${label}">\n\n${body}\n\n</Tab>`);
  return `<Tabs>\n${blocks.join('\n\n')}\n</Tabs>\n\n${after}\n`;
}

function panelLabels(tabs: Locator): Promise<Array<string | null>> {
  return tabs
    .locator('.tab-panel')
    .evaluateAll((panels) => panels.map((panel) => panel.getAttribute('data-tab-label')));
}

const FIRST = { label: 'First', body: 'One.' };
const SECOND = { label: 'Second', body: 'Two.' };
const THIRD = { label: 'Third', body: 'Three.' };
const ADDED = { label: 'Tab', body: 'Nil.' };
const ALSO_ADDED = { label: 'Tab', body: 'Nought.' };
const SAME_ONE = { label: 'Tab', body: 'One.' };
const SAME_TWO = { label: 'Tab', body: 'Two.' };
const THIRD_REWRITTEN = { label: 'Third', body: 'Rewritten.' };
const SECOND_REWRITTEN = { label: 'Second', body: 'Rewritten.' };
const SECOND_RELABELED = { label: 'Peer label', body: 'Two.' };

for (const { name, before, renamed, after } of [
  {
    name: 'adds a tab ahead of it',
    before: [FIRST, SECOND],
    renamed: SECOND,
    after: [ADDED, FIRST, SECOND],
  },
  {
    name: 'adds a tab ahead of the first tab',
    before: [FIRST, SECOND],
    renamed: FIRST,
    after: [ADDED, FIRST, SECOND],
  },
  {
    name: 'adds a tab ahead of it and every tab has the same label',
    before: [SAME_ONE, SAME_TWO],
    renamed: SAME_TWO,
    after: [ADDED, SAME_ONE, SAME_TWO],
  },
  {
    name: 'adds two tabs ahead of the first tab',
    before: [FIRST, SECOND],
    renamed: FIRST,
    after: [ADDED, ALSO_ADDED, FIRST, SECOND],
  },
  {
    name: 'removes a tab ahead of it',
    before: [FIRST, SECOND, THIRD],
    renamed: THIRD,
    after: [SECOND, THIRD],
  },
]) {
  test(`a tab rename lands on its own tab when a writer ${name}`, async ({ page, api }) => {
    const documentPath = await openDoc(page, api, tabsDoc(before));
    const tabs = page.locator(TABS);
    const pills = tabs.locator('.tabs-strip-pill');
    await expect(pills).toHaveCount(before.length);
    await pills.nth(before.indexOf(renamed)).click();
    await pills.nth(before.indexOf(renamed)).dblclick();
    const field = tabs.getByRole('textbox', { name: 'Tab label' });
    await expect(field).toBeFocused();
    await page.keyboard.type('Renamed');

    const fromPeer = tabsDoc(after);
    await api.replaceDoc(documentPath, fromPeer);
    await expect.poll(() => readSource(page)).toBe(fromPeer);
    await expect.poll(() => panelLabels(tabs)).toEqual(after.map((tab) => tab.label));

    await expect(pills).toHaveCount(after.length);
    await expect(pills.nth(after.indexOf(renamed))).toHaveRole('textbox');
    await expect(field).toBeFocused();
    await expect(field).toHaveText('Renamed');
    await expect(page.getByText('This component changed. Try again.')).toHaveCount(0);
    await page.keyboard.press('Enter');

    const expected = after.map((tab) => (tab === renamed ? { ...tab, label: 'Renamed' } : tab));
    await expect.poll(() => panelLabels(tabs)).toEqual(expected.map((tab) => tab.label));
    await expect.poll(() => readSource(page)).toBe(tabsDoc(expected));
    await expect(pills.nth(after.indexOf(renamed))).toHaveAttribute('aria-selected', 'true');
    await expect(pills.nth(after.indexOf(renamed))).toHaveText('Renamed');
    await expect(page.locator(EDITOR)).toBeFocused();
  });
}

test('a tab rename is refused when a writer removes the tab under rename', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND, THIRD]));
  const tabs = page.locator(TABS);
  const pills = tabs.locator('.tabs-strip-pill');
  await pills.nth(1).click();
  await pills.nth(1).dblclick();
  const field = tabs.getByRole('textbox', { name: 'Tab label' });
  await expect(field).toBeFocused();
  await page.keyboard.type('Renamed');

  const fromPeer = tabsDoc([FIRST, THIRD]);
  await api.replaceDoc(documentPath, fromPeer);

  await expect(page.getByText('This component was removed.')).toBeVisible();
  await expect(field).toHaveCount(0);
  await expect.poll(() => panelLabels(tabs)).toEqual(['First', 'Third']);
  await expect(page.locator(EDITOR)).toBeFocused();
  expect(await readSource(page)).toBe(fromPeer);
});

for (const { name, after } of [
  {
    name: 'removes the tab under rename and rewrites the next tab',
    after: [FIRST, THIRD_REWRITTEN],
  },
  {
    name: 'adds a tab ahead and rewrites the tab under rename',
    after: [ADDED, FIRST, SECOND_REWRITTEN, THIRD],
  },
  { name: 'rewrites the tab under rename', after: [FIRST, SECOND_REWRITTEN, THIRD] },
  {
    name: 'changes only the label of the tab under rename',
    after: [FIRST, SECOND_RELABELED, THIRD],
  },
]) {
  test(`a tab rename is refused when a writer ${name}`, async ({ page, api }) => {
    const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND, THIRD]));
    const tabs = page.locator(TABS);
    const pills = tabs.locator('.tabs-strip-pill');
    await pills.nth(1).click();
    await pills.nth(1).dblclick();
    const field = tabs.getByRole('textbox', { name: 'Tab label' });
    await expect(field).toBeFocused();
    await page.keyboard.type('Renamed');

    const fromPeer = tabsDoc(after);
    await api.replaceDoc(documentPath, fromPeer);

    await expect(page.getByText('This component changed. Try again.')).toBeVisible();
    await expect(field).toHaveCount(0);
    await expect.poll(() => panelLabels(tabs)).toEqual(after.map((tab) => tab.label));
    await expect(page.locator(EDITOR)).toBeFocused();
    expect(await readSource(page)).toBe(fromPeer);
  });
}

test('a tab rename continues when a writer changes other parts of the document', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND]));
  const tabs = page.locator(TABS);
  const pills = tabs.locator('.tabs-strip-pill');
  await pills.nth(1).click();
  await pills.nth(1).dblclick();
  const field = tabs.getByRole('textbox', { name: 'Tab label' });
  await expect(field).toBeFocused();
  await page.keyboard.type('Renamed');

  const fromPeer = tabsDoc([FIRST, SECOND, THIRD], 'Later.');
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => readSource(page)).toBe(fromPeer);
  await expect.poll(() => panelLabels(tabs)).toEqual(['First', 'Second', 'Third']);

  await expect(pills.nth(1)).toHaveRole('textbox');
  await expect(field).toBeFocused();
  await expect(field).toHaveText('Renamed');
  await page.keyboard.press('Enter');

  const renamed = { ...SECOND, label: 'Renamed' };
  await expect.poll(() => readSource(page)).toBe(tabsDoc([FIRST, renamed, THIRD], 'Later.'));
  await expect(page.getByText('This component changed. Try again.')).toHaveCount(0);
});

async function openSecondTabPanel(page: Page): Promise<Locator> {
  const tabs = page.locator(TABS);
  await tabs.getByRole('tab', { name: 'Second' }).click();
  const second = tabs.locator('.jsx-component-wrapper[data-component-type="tab"]').nth(1);
  await second.locator('p').first().hover();
  await second.locator('button[data-jsx-gear]').first().click();
  const panel = page.locator('[data-slot="popover-content"]:has([data-prop-panel])');
  await expect(panel.locator('#prop-label')).toHaveValue('Second');
  return panel;
}

test('a Tab Properties panel closes when a writer removes its tab and rewrites the next tab', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND, THIRD]));
  const panel = await openSecondTabPanel(page);

  const fromPeer = tabsDoc([FIRST, THIRD_REWRITTEN]);
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => panelLabels(page.locator(TABS))).toEqual(['First', 'Third']);

  await expect(panel).toHaveCount(0);
  await expect(page.getByText('This component changed. Try again.')).toBeVisible();
  expect(await readSource(page)).toBe(fromPeer);
});

test('a Tab Properties panel stays open and edits its tab when a writer changes other parts of the document', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND]));
  const panel = await openSecondTabPanel(page);

  const fromPeer = tabsDoc([FIRST, SECOND, THIRD], 'Later.');
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => readSource(page)).toBe(fromPeer);
  await expect.poll(() => panelLabels(page.locator(TABS))).toEqual(['First', 'Second', 'Third']);

  await expect(panel.locator('#prop-label')).toHaveValue('Second');
  await panel.locator('#prop-label').fill('Edited');
  const edited = { ...SECOND, label: 'Edited' };
  await expect.poll(() => readSource(page)).toBe(tabsDoc([FIRST, edited, THIRD], 'Later.'));
  await expect(panel).toBeVisible();
  await expect(page.getByText('This component changed. Try again.')).toHaveCount(0);
});

test('a Tab Properties panel stays open when a writer edits the body of its tab', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND]));
  const panel = await openSecondTabPanel(page);

  const fromPeer = tabsDoc([FIRST, SECOND_REWRITTEN]);
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => readSource(page)).toBe(fromPeer);
  await expect(page.locator(TABS).getByText('Rewritten.')).toBeVisible();

  await expect(panel.locator('#prop-label')).toHaveValue('Second');
  await panel.locator('#prop-label').fill('Edited');
  const edited = { ...SECOND_REWRITTEN, label: 'Edited' };
  await expect.poll(() => readSource(page)).toBe(tabsDoc([FIRST, edited]));
  await expect(panel).toBeVisible();
  await expect(page.getByText('This component changed. Try again.')).toHaveCount(0);
});

test('a Tab Properties panel closes when a writer changes the label of its tab', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND]));
  const panel = await openSecondTabPanel(page);

  const fromPeer = tabsDoc([FIRST, SECOND_RELABELED]);
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => panelLabels(page.locator(TABS))).toEqual(['First', 'Peer label']);

  await expect(panel).toHaveCount(0);
  await expect(page.getByText('This component changed. Try again.')).toBeVisible();
  expect(await readSource(page)).toBe(fromPeer);
});

test('a Tab Properties panel closes when a writer adds a tab ahead of its tab', async ({
  page,
  api,
}) => {
  const documentPath = await openDoc(page, api, tabsDoc([FIRST, SECOND]));
  const tabs = page.locator(TABS);
  const panel = await openSecondTabPanel(page);

  const fromPeer = tabsDoc([ADDED, FIRST, SECOND]);
  await api.replaceDoc(documentPath, fromPeer);
  await expect.poll(() => panelLabels(tabs)).toEqual(['Tab', 'First', 'Second']);

  await expect(panel).toHaveCount(0);
  await expect(page.getByText('This component changed. Try again.')).toBeVisible();
  expect(await readSource(page)).toBe(fromPeer);
});

test('the tab rename field keeps a focus outline in forced-colors mode', async ({ page, api }) => {
  await openDoc(page, api, TABS_SEED);
  await page.emulateMedia({ forcedColors: 'active' });
  const tabs = page.locator(TABS);
  await tabs.getByRole('tab', { name: 'Second' }).dblclick();
  const rename = tabs.getByRole('textbox', { name: 'Tab label' });
  await expect(rename).toBeFocused();

  expect(await rename.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
});

test('a code block title edits in place', async ({ page, api }) => {
  const seed = '```ts title="old.ts"\nconst a = 1;\n```\n\nAfter.\n';
  await openDoc(page, api, seed);
  const title = page.getByTestId('ok-codeblock-title').getByRole('textbox', { name: 'Title' });
  await expect(title).toHaveText('old.ts');

  await retype(page, title, 'new.ts', 'Enter');

  await expect.poll(() => readSource(page)).toBe(seed.replace('old.ts', 'new.ts'));
});
