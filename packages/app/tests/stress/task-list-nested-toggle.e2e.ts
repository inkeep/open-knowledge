import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { type ApiHelpers, expect, test, waitForActiveProviderSynced } from './_helpers';

const UNCHECKED = `- [ ] Deep linking
  - [ ] within the app
    - [ ] links to another brain
      - [ ] assigned to Alex
  - from Slack
    - [ ] app already installed
- [ ] Offline
`;

const INITIALLY_CHECKED = ['links to another brain'];
const WITHIN_THE_APP_BRANCH = ['within the app', 'links to another brain', 'assigned to Alex'];
const DEEP_LINKING_BRANCH = ['Deep linking', ...WITHIN_THE_APP_BRANCH, 'app already installed'];
const TASK_COUNT = 6;

function markdownWithChecked(tasks: string[]): string {
  return tasks.reduce(
    (markdown, task) => markdown.replace(`[ ] ${task}`, `[x] ${task}`),
    UNCHECKED,
  );
}

async function openTaskList(
  page: Page,
  api: ApiHelpers,
  checked = INITIALLY_CHECKED,
): Promise<Locator> {
  const name = `task-list-nested-toggle-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name, markdown: markdownWithChecked(checked) }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expectChecked(editor, checked);
  return editor;
}

function checkboxOf(editor: Locator, task: string): Locator {
  return editor.getByText(task, { exact: true }).locator('xpath=ancestor::li[1]/label/input');
}

async function expectChecked(editor: Locator, tasks: string[]) {
  await expect
    .poll(() =>
      editor
        .page()
        .evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? ''),
    )
    .toBe(markdownWithChecked(tasks));
  await expect(editor.locator('li:has(> label > input:checked) > div > p')).toHaveText(tasks);
  await expect(editor.getByRole('checkbox')).toHaveCount(TASK_COUNT);
}

test('a task item passes its new state to every task item nested under it', async ({
  page,
  api,
}) => {
  const editor = await openTaskList(page, api);
  const parent = checkboxOf(editor, 'Deep linking');

  await parent.click();
  await expectChecked(editor, DEEP_LINKING_BRANCH);

  await parent.click();
  await expectChecked(editor, []);
});

test('a nested task item passes its new state down its own branch only', async ({ page, api }) => {
  const sibling = 'app already installed';
  const editor = await openTaskList(page, api, [...INITIALLY_CHECKED, sibling]);
  const secondLevel = checkboxOf(editor, 'within the app');
  const thirdLevel = checkboxOf(editor, 'links to another brain');

  await secondLevel.click();
  await expectChecked(editor, [...WITHIN_THE_APP_BRANCH, sibling]);

  await thirdLevel.click();
  await expectChecked(editor, ['within the app', sibling]);

  await secondLevel.click();
  await expectChecked(editor, [sibling]);

  await thirdLevel.click();
  await expectChecked(editor, ['links to another brain', 'assigned to Alex', sibling]);
});

test('each click is its own undo step', async ({ page, api }) => {
  await page.clock.install();
  const editor = await openTaskList(page, api);
  const parent = checkboxOf(editor, 'Deep linking');

  await parent.click();
  await expectChecked(editor, DEEP_LINKING_BRANCH);

  await page.keyboard.press('ControlOrMeta+z');
  await expectChecked(editor, INITIALLY_CHECKED);

  await page.clock.setFixedTime(new Date());
  await parent.click();
  await checkboxOf(editor, 'within the app').click();
  await page.clock.setSystemTime(new Date());
  await expectChecked(editor, ['Deep linking', 'app already installed']);

  await page.keyboard.press('ControlOrMeta+z');
  await expectChecked(editor, DEEP_LINKING_BRANCH);

  await page.keyboard.press('ControlOrMeta+z');
  await expectChecked(editor, INITIALLY_CHECKED);
});
