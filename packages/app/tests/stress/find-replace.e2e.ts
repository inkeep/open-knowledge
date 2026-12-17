import { randomUUID } from 'node:crypto';
import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import type { Page } from '@playwright/test';
import {
  expect,
  externalLinkCueSnapshot,
  hasExternalCue,
  matchIsWithinReadableScrollport,
  selectText,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

function uniquePath(label: string): string {
  return `test-find-replace-${label}-${randomUUID().slice(0, 8)}`;
}

function replaceShortcut(): string {
  return process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H';
}

async function getYText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const provider = window.__activeProvider;
    return provider?.document?.getText('source')?.toString() ?? '';
  });
}

function visibleScrollContainer(page: Page) {
  return page.locator('[data-testid="editor-scroll-container"]:visible');
}

function highlightedPropText(page: Page, highlight: string): Promise<string[]> {
  return page.evaluate(
    (name) =>
      Array.from(CSS.highlights.get(name) ?? [], (range) => {
        const host = range.startContainer.parentElement;
        const text = range.startContainer.textContent ?? '';
        return `${host?.dataset.findProp}:${text.slice(range.startOffset, range.endOffset)}`;
      }),
    highlight,
  );
}

async function activeElementIsEditor(page: Page): Promise<boolean> {
  return page.evaluate(() => document.activeElement?.classList.contains('ProseMirror') ?? false);
}

test('TipTap find/replace highlights, navigates, replaces current, and replaces all', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('active-doc');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Find Replace\n\nneedle one needle two.\n\nKeep this paragraph unchanged.\n\nneedle three.',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText('needle one');

  await page.keyboard.press(replaceShortcut());
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar).toBeVisible();

  const findInput = bar.getByRole('textbox', { name: 'Find' });
  await expect(findInput).toBeFocused();
  await findInput.fill('needle');

  await expect(bar).toContainText('1 / 3');
  await expect(page.locator('.ok-find-match')).toHaveCount(3);
  await expect(page.locator('.ok-find-match-active')).toHaveCount(1);

  await page.keyboard.press('Enter');
  await expect(bar).toContainText('2 / 3');
  await expect(page.locator('[data-testid="bubble-menu-bar"]:visible')).toHaveCount(0);

  await bar.getByRole('textbox', { name: 'Replace' }).fill('marker');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  await expect.poll(() => getYText(page)).toContain('needle one marker two');
  await expect(bar).toContainText('2 / 2');

  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect.poll(() => getYText(page)).toContain('marker one marker two');
  await expect.poll(() => getYText(page)).toContain('marker three');
  await expect.poll(() => getYText(page)).toContain('Keep this paragraph unchanged.');
  await expect.poll(() => getYText(page)).not.toContain('needle');

  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect.poll(() => activeElementIsEditor(page)).toBe(true);
});

test('a manual selection shows the selection toolbar while a find query is active', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('toolbar-with-query');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Toolbar With Find\n\nneedle one needle two.\n\nKeep this paragraph unchanged.\n\nneedle three.',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expect(editor).toContainText('needle one');

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  const findInput = bar.getByRole('textbox', { name: 'Find', exact: true });
  await expect(findInput).toBeFocused();
  await findInput.fill('needle');
  await expect(bar).toContainText('1 / 3');

  const comment = page.getByTestId('bubble-menu-bar').getByRole('button', { name: 'Comment' });
  const selectedText = () => page.evaluate(() => window.getSelection()?.toString());

  await editor.getByText('Keep this paragraph unchanged.').click({ clickCount: 3 });
  await expect.poll(selectedText).toContain('Keep this paragraph unchanged.');
  await expect(comment).toBeVisible();
  await expect(findInput).toHaveValue('needle');
  await expect(bar).toContainText('1 / 3');

  await page.keyboard.press('ControlOrMeta+g');
  await expect(bar).toContainText('2 / 3');
  await expect.poll(selectedText).toBe('needle');
  await expect(comment).toBeHidden();

  await page.locator('.ok-find-match-active').dblclick();
  await expect.poll(selectedText).toBe('needle');
  await expect(comment).toBeVisible();
  await expect(bar).toContainText('2 / 3');

  await page.locator('.ok-find-match').nth(2).dblclick();
  await expect.poll(selectedText).toBe('needle');
  await expect(comment).toBeVisible();
  await page.keyboard.press('ControlOrMeta+g');
  await expect(bar).toContainText('3 / 3');
  await expect(comment).toBeHidden();
});

test('a collaborator edit keeps the selection toolbar hidden over a find match', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('toolbar-remote-edit');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Q1 launch plan\n\nOwner: Alex.\n\nThe launch date is March 12.\n\nDesign needs final screenshots.',
    },
  ]);

  await page.clock.install();
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expect(editor).toContainText('Design needs final screenshots.');

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  const findInput = bar.getByRole('textbox', { name: 'Find', exact: true });
  await findInput.fill('launch');
  await expect(bar).toContainText('1 / 2');

  await editor.getByText('Design needs final screenshots.').click();
  await page.keyboard.press('ControlOrMeta+g');
  await expect(bar).toContainText('2 / 2');
  const selectedText = () => page.evaluate(() => window.getSelection()?.toString());
  await expect.poll(selectedText).toBe('launch');
  const toolbar = page.getByTestId('bubble-menu-bar');
  await page.clock.runFor(300);
  await expect(toolbar).toBeHidden();

  await api.patchDoc(documentPath, 'Owner: Alex.', 'Owner: Alex and the design team.');
  await expect(editor).toContainText('Owner: Alex and the design team.');
  await page.clock.runFor(300);
  await expect.poll(selectedText).toBe('launch');
  await expect(toolbar).toBeHidden();
});

test('TipTap find and replace shortcuts keep an open bar open and focus the find input', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('refocus');
  await api.seedDocs([
    {
      name: documentPath,
      markdown: '# Find Refocus\n\nneedle one needle two.\n\nKeep this paragraph unchanged.',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expect(editor).toContainText('needle one');
  const sourceBefore = await getYText(page);

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar).toBeVisible();
  const findInput = bar.getByRole('textbox', { name: 'Find' });
  await expect(findInput).toBeFocused();
  await findInput.fill('needle');
  await expect(bar).toContainText('1 / 2');

  async function expectShortcutRefocusesFindInput(shortcut: string, typed: string) {
    await page.keyboard.press(shortcut);
    await expect(bar).toBeVisible();
    await expect(findInput).toBeFocused();
    await page.keyboard.type(typed);
    await expect(findInput).toHaveValue(typed);
  }

  async function focusDocument() {
    await editor.getByText('Keep this paragraph unchanged.').click();
    await expect.poll(() => activeElementIsEditor(page)).toBe(true);
  }

  await expectShortcutRefocusesFindInput('ControlOrMeta+f', 'a');

  await focusDocument();
  await expectShortcutRefocusesFindInput('ControlOrMeta+f', 'b');

  await focusDocument();
  await expectShortcutRefocusesFindInput(replaceShortcut(), 'c');

  const replaceInput = bar.getByRole('textbox', { name: 'Replace' });
  await replaceInput.click();
  await expect(replaceInput).toBeFocused();
  await expectShortcutRefocusesFindInput('ControlOrMeta+f', 'd');
  await expect(replaceInput).toHaveValue('');

  await selectText(page, 'Keep this paragraph unchanged.');
  await expect(editor).toBeFocused();
  await expectShortcutRefocusesFindInput(replaceShortcut(), 'e');

  expect(await getYText(page)).toBe(sourceBefore);

  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect.poll(() => activeElementIsEditor(page)).toBe(true);
});

test('TipTap find navigation scrolls an off-screen active match into view', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('scroll');
  const filler = Array.from(
    { length: 80 },
    (_, index) =>
      `Filler paragraph ${index + 1} with enough plain text to create a real scroll distance.`,
  ).join('\n\n');

  await api.seedDocs([
    {
      name: documentPath,
      markdown: `# Find Scroll\n\nscrollneedle first\n\n${filler}\n\nscrollneedle second`,
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'scrollneedle first',
  );

  const scrollContainer = visibleScrollContainer(page);
  await expect(scrollContainer).toHaveCount(1);
  await scrollContainer.evaluate((element) => {
    if (element instanceof HTMLElement) element.scrollTop = 0;
  });

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar).toBeVisible();

  const findInput = bar.getByRole('textbox', { name: 'Find' });
  await findInput.fill('scrollneedle');
  await expect(bar).toContainText('1 / 2');

  await page.keyboard.press('Enter');
  await expect(bar).toContainText('2 / 2');
  await expect
    .poll(() =>
      scrollContainer.evaluate((element) =>
        element instanceof HTMLElement ? element.scrollTop : 0,
      ),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() => matchIsWithinReadableScrollport(page, '.ok-find-match-active'))
    .toBe(true);
});

test('TipTap find navigation does not show table controls inside table matches', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('table-controls');
  await api.seedDocs([
    {
      name: documentPath,
      markdown: [
        '# Find Table Controls',
        '',
        '| Project | Command |',
        '| --- | --- |',
        '| open-knowledge clean | ok clean |',
        '| open-knowledge stop | ok stop |',
        '| open-knowledge ui | ok ui |',
      ].join('\n'),
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror table')).toHaveCount(1);

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar).toBeVisible();

  const findInput = bar.getByRole('textbox', { name: 'Find' });
  await findInput.fill('open-knowledge');
  await expect(bar).toContainText('1 / 3');

  await page.keyboard.press('Enter');
  await expect(bar).toContainText('2 / 3');
  await expect(page.locator('[data-testid="table-cell-handle"]:visible')).toHaveCount(0);
});

test('TipTap find does not duplicate the external-link cue across split link matches', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('external-link-cue');
  await api.seedDocs([
    {
      name: documentPath,
      markdown: '# External Link\n\n[https://nextra.site](https://nextra.site)\n',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror [data-resolution-state="external"]')).toContainText(
    'https://nextra.site',
  );
  const baseline = await externalLinkCueSnapshot(page);
  expect(baseline).toHaveLength(1);
  expect(hasExternalCue(baseline[0]?.afterContent ?? 'none')).toBe(true);

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar).toBeVisible();
  await bar.getByRole('textbox', { name: 'Find' }).fill('nextra');
  await expect(bar).toContainText('1 / 1');

  const cueSnapshot = await externalLinkCueSnapshot(page);
  expect(cueSnapshot.map((entry) => entry.text)).toEqual(['https://', 'nextra', '.site']);
  expect(cueSnapshot.filter((entry) => hasExternalCue(entry.afterContent))).toHaveLength(1);
  expect(hasExternalCue(cueSnapshot.at(-1)?.afterContent ?? 'none')).toBe(true);
});

test('TipTap find matches a callout title and replace leaves the title alone', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('callout-title');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Callout\n\n<Callout type="note" title="Release needle">\n\nBody text.\n\n</Callout>\n\nA needle after the callout.\n',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const title = page.locator('.ProseMirror .callout-title');
  await expect(title).toHaveText('Release needle');
  const restingBackground = await title.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );

  await page.keyboard.press(replaceShortcut());
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find' }).fill('needle');

  await expect(bar).toContainText('1 / 2');
  await expect(page.locator('.ok-find-prop-match-active')).toHaveCount(1);
  await expect
    .poll(() => highlightedPropText(page, 'ok-find-node-match-active'))
    .toEqual(['title:needle']);
  expect(await title.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
    restingBackground,
  );

  await bar.getByRole('textbox', { name: 'Replace' }).fill('marker');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  await expect(bar).toContainText('2 / 2');
  expect(await getYText(page)).toContain('title="Release needle"');
  expect(await getYText(page)).toContain('A needle after the callout.');

  await bar.getByRole('button', { name: 'Replace all matches' }).click();

  await expect.poll(() => getYText(page)).toContain('A marker after the callout.');
  expect(await getYText(page)).toContain('title="Release needle"');
  await expect(bar).toContainText('1 / 1');
  await expect(title).toHaveText('Release needle');
});

test('TipTap find matches every prop a component shows as text', async ({ page, api }) => {
  const documentPath = uniquePath('accordion-props');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Accordion\n\n<Accordion title="Needle setup" description="Where each needle goes">\n\nBody text.\n\n</Accordion>\n',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror .accordion-description')).toHaveText(
    'Where each needle goes',
  );

  await page.keyboard.press(replaceShortcut());
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find' }).fill('needle');
  await expect(bar).toContainText('1 / 2');

  await expect
    .poll(() => highlightedPropText(page, 'ok-find-node-match-active'))
    .toEqual(['title:Needle']);
  await expect
    .poll(() => highlightedPropText(page, 'ok-find-node-match'))
    .toEqual(['description:needle']);

  await page.locator('.ProseMirror .accordion-title').evaluate((title) => {
    title.replaceChildren(document.createTextNode(title.textContent));
  });
  await expect
    .poll(() => highlightedPropText(page, 'ok-find-node-match-active'))
    .toEqual(['title:Needle']);
});

test('TipTap find on a callout title keeps the callout when typing resumes', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('callout-title-close');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Callout\n\n<Callout type="note" title="Release notes">\n\nBody text.\n\n</Callout>\n',
    },
  ]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror .callout-title')).toHaveText('Release notes');

  await page.keyboard.press(replaceShortcut());
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find' }).fill('Release');
  await expect(bar).toContainText('1 / 1');
  await expect(page.locator('.ok-find-prop-match-active')).toHaveCount(1);
  await expect(bar.getByRole('button', { name: 'Replace current match' })).toBeDisabled();
  await expect(bar.getByRole('button', { name: 'Replace all matches' })).toBeDisabled();

  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect.poll(() => activeElementIsEditor(page)).toBe(true);
  await page.keyboard.type('x');

  await expect.poll(() => getYText(page)).toContain('xBody text.');
  expect(await getYText(page)).toContain('title="Release notes"');
});

test('TipTap find on the title of an empty callout drops an earlier mention selection', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('empty-callout-title');
  const person = {
    userId: `usr_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
    displayName: 'Release Manager',
    email: null,
  };
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `Ask <@${person.userId}> first.\n\n<Callout type="note" title="Release notes">\n</Callout>\n`,
    },
  ]);
  await page.route('**/comments/mention-candidates', (route) =>
    route.fulfill({
      json: {
        candidates: [{ ...person, mentionToken: commentMentionToken(person.userId) }],
        people: [{ userId: person.userId, displayName: person.displayName, removed: false }],
      },
    }),
  );

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const mention = page.locator('.ProseMirror [data-user-mention]');
  await expect(mention).toHaveText('Release Manager');
  await expect(page.locator('.ProseMirror .callout-title')).toHaveText('Release notes');
  await expect(page.locator('.ProseMirror .callout-body')).toHaveText('');

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find' }).fill('Release');
  await expect(bar).toContainText('1 / 2');
  await page.keyboard.press('Enter');
  await expect(bar).toContainText('2 / 2');
  await page.keyboard.press('Enter');
  await expect(bar).toContainText('1 / 2');
  await expect(mention).toHaveClass(/ok-find-atom-match-active/);
  await page.keyboard.press('Enter');
  await expect(bar).toContainText('2 / 2');
  await expect(page.locator('.ok-find-prop-match-active')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect.poll(() => activeElementIsEditor(page)).toBe(true);
  await page.keyboard.type('x');

  await expect.poll(() => getYText(page)).toContain('x');
  expect(await getYText(page)).toContain(`<@${person.userId}>`);
});

test.describe('Wiki-link selection after dismissal', () => {
  const wikiLink = '[[Roadmap 2024]]';
  const editorFor = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)');
  const toolbarFor = (page: Page) => page.locator('[data-ok-prop-panel]');

  test.beforeEach(async ({ page, api }) => {
    const documentPath = uniquePath('wiki-link-selection');
    await api.seedDocs([
      {
        name: documentPath,
        markdown: `# Link editing\n\nOld link: ${wikiLink}\n\nMeeting notes live here.\n\n- [ ] Migrate wiki\n`,
      },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await expect(
      editorFor(page).getByRole('button', { name: 'Wiki link: Roadmap 2024' }),
    ).toBeVisible();
  });

  async function openLinkToolbar(page: Page) {
    await editorFor(page).getByRole('button', { name: 'Wiki link: Roadmap 2024' }).click();
    await expect(
      toolbarFor(page).getByRole('button', { name: 'Create page', exact: true }),
    ).toBeVisible();
  }

  async function findMeetingNotes(page: Page) {
    await page.keyboard.press('ControlOrMeta+f');
    const bar = page.getByTestId('find-replace-bar');
    const query = bar.getByRole('textbox', { name: 'Find', exact: true });
    await expect(query).toBeFocused();
    await query.fill('Meeting notes');
    await expect(bar).toContainText('1 / 1');
    return bar;
  }

  async function typeInEditor(page: Page) {
    await expect(editorFor(page)).toBeFocused();
    await page.keyboard.press('Shift+KeyZ');
    await expect.poll(() => getYText(page)).toContain('Z');
  }

  test('typing after closing Find preserves the wiki link', async ({ page }) => {
    await openLinkToolbar(page);
    const bar = await findMeetingNotes(page);
    await bar.getByRole('button', { name: 'Close find' }).click();
    await expect(bar).toBeHidden();
    await typeInEditor(page);
    expect(await getYText(page)).toContain(`Old link: ${wikiLink}Z`);
  });

  test('typing after dismissing the link toolbar with Escape preserves the wiki link', async ({
    page,
  }) => {
    await openLinkToolbar(page);
    await page.keyboard.press('Escape');
    await expect(toolbarFor(page)).toBeHidden();
    await typeInEditor(page);
    expect(await getYText(page)).toContain(`Old link: ${wikiLink}Z`);
  });

  test('clicking editable text after closing Find moves typing to that paragraph', async ({
    page,
  }) => {
    await openLinkToolbar(page);
    const bar = await findMeetingNotes(page);
    await bar.getByRole('button', { name: 'Close find' }).click();
    await expect(bar).toBeHidden();
    await expect(editorFor(page)).toBeFocused();
    const task = editorFor(page).getByText('Migrate wiki', { exact: true });
    await expect(task).toBeInViewport();
    const taskTextPoint = await task.evaluate((paragraph) => {
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const { right, top, height } = range.getBoundingClientRect();
      return { x: right - 1, y: top + height / 2 };
    });
    await page.mouse.click(taskTextPoint.x, taskTextPoint.y);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const selection = window.__activeEditor?.state.selection;
          return selection?.empty ? selection.$from.parent.textContent : null;
        }),
      )
      .toBe('Migrate wiki');
    await typeInEditor(page);
    const markdown = await getYText(page);
    expect(markdown).toContain(wikiLink);
    expect(markdown).toContain('Migrate wikiZ');
  });

  test('typing after closing Find replaces a visibly selected text match', async ({ page }) => {
    const editor = editorFor(page);
    await editor.getByText('Migrate wiki', { exact: true }).click();
    const bar = await findMeetingNotes(page);
    await bar.getByRole('button', { name: 'Next match' }).click();
    await bar.getByRole('button', { name: 'Close find' }).click();
    await expect(bar).toBeHidden();
    await expect(editor).toBeFocused();
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString()))
      .toBe('Meeting notes');
    await typeInEditor(page);
    expect(await getYText(page)).toContain('Z live here.');
  });
});

test('Wiki-link selection after dismissal preserves the first link after switching toolbars', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('wiki-link-toolbar-switch');
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Link editing\n\nAnother link: [[Project Alpha]]\n\nMeeting notes live here.\n\n## Old links\n\nOld link: [[Roadmap 2024]]\n',
    },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  const toolbar = page.locator('[data-ok-prop-panel]');
  await editor.getByRole('button', { name: 'Wiki link: Roadmap 2024' }).click();
  await expect(toolbar).toHaveAccessibleName(/Roadmap 2024$/);
  await editor.getByRole('button', { name: 'Wiki link: Project Alpha' }).hover();
  await expect(toolbar).toHaveAccessibleName(/Project Alpha$/);
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeHidden();
  await expect(editor).toBeFocused();
  await page.keyboard.press('Shift+KeyZ');

  await expect.poll(() => getYText(page)).toContain('Z');
  expect(await getYText(page)).toContain('Old link: [[Roadmap 2024]]Z');
});

test('TipTap find with an @ prefix matches a mention and not the plain name', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('at-mention');
  const person = {
    userId: `usr_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
    displayName: 'Jane Doe',
    email: null,
  };
  await api.seedDocs([
    { name: documentPath, markdown: `Ask <@${person.userId}> about the plan Jane wrote.\n` },
  ]);
  await page.route('**/comments/mention-candidates', (route) =>
    route.fulfill({
      json: {
        candidates: [{ ...person, mentionToken: commentMentionToken(person.userId) }],
        people: [{ userId: person.userId, displayName: person.displayName, removed: false }],
      },
    }),
  );

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const mention = page.locator('.ProseMirror [data-user-mention]');
  await expect(mention).toHaveText('Jane Doe');

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  const find = bar.getByRole('textbox', { name: 'Find' });
  const activeLetters = () =>
    page.evaluate(() =>
      [...(CSS.highlights.get('ok-find-node-match-active') ?? [])].map((range) =>
        (range.startContainer.textContent ?? '').slice(range.startOffset, range.endOffset),
      ),
    );
  await find.fill('Jane');
  await expect(bar).toContainText('1 / 2');
  await expect.poll(activeLetters).toEqual(['Jane']);
  await find.fill('@Jane');
  await expect(bar).toContainText('1 / 1');
  await expect(mention).toHaveClass(/ok-find-atom-match-active/);
  await expect(page.locator('.ProseMirror .ok-find-match')).toHaveCount(0);
  await expect.poll(activeLetters).toEqual(['Jane']);
  await find.fill('Jane');
  await expect(bar).toContainText('1 / 2');
  await find.fill('\uff20Jane');
  await expect(bar).toContainText('1 / 1');
  await expect.poll(activeLetters).toEqual(['Jane']);
  await find.fill('Jane');
  await expect(bar).toContainText('1 / 2');
  await find.fill('@Doe');
  await expect(bar).toContainText('1 / 1');
  await expect.poll(activeLetters).toEqual(['Doe']);
  await find.fill('Jane');
  await expect(bar).toContainText('1 / 2');
  await find.fill('@');
  await expect(bar).toContainText('1 / 1');
  await expect(mention).toHaveClass(/ok-find-atom-match-active/);
});
