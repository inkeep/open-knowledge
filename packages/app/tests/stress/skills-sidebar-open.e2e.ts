import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { encodeSkillCompanion } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  createSizedPngBuffer,
  createBrainSkill as createSkill,
  deleteBrainSkill,
  expect,
  serveDeviceSkills,
  test,
  writeBrainSkillFile,
} from './_helpers';

test.beforeEach(({ page, workerServer }) => serveDeviceSkills(page, workerServer));

test.afterEach(({ workerServer }) => {
  for (const path of ['.agents', '.openknowledge/config.yml', '.openknowledge/skills-lock.json']) {
    rmSync(join(workerServer.contentDir, path), { recursive: true, force: true });
  }
  for (const path of ['.agents', '.claude', '.openknowledge/global.yml']) {
    rmSync(join(workerServer.contentDir, '..', 'state', path), { recursive: true, force: true });
  }
  const skillsDir = join(workerServer.contentDir, '.claude', 'skills');
  mkdirSync(skillsDir, { recursive: true });
  for (const entry of readdirSync(skillsDir)) {
    rmSync(join(skillsDir, entry), { recursive: true, force: true });
  }
  expect(existsSync(join(workerServer.contentDir, '..', 'state', '.claude'))).toBe(false);
});

function skillRow(page: Page, path: string) {
  return page.locator(`[data-item-path="${path}"]`).first();
}

function selectedSkillRows(page: Page) {
  return page.getByTestId('skills-dock').locator('[data-item-path][data-item-selected="true"]');
}

function shareSkillStorage(workerServer: { contentDir: string }) {
  const home = join(workerServer.contentDir, '..', 'state', '.claude');
  mkdirSync(home, { recursive: true });
  symlinkSync(join(workerServer.contentDir, '.claude', 'skills'), join(home, 'skills'), 'junction');
}

async function expandSkillsDock(page: Page): Promise<void> {
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const trigger = sidebar
    .getByTestId('skills-dock')
    .getByRole('button', { name: 'Skills Studio', exact: true });
  await trigger.waitFor({ timeout: 15_000 });
  const brainGroup = skillRow(page, 'Brain/');
  if (!(await brainGroup.isVisible().catch(() => false))) {
    await trigger.click();
  }
  await brainGroup.waitFor({ timeout: 15_000 });
}

function activeEditor(page: Page) {
  return page.locator('.ProseMirror:not(.composer-prosemirror)');
}

const STORED_IMAGE_FILE = 'LOGO.PNG';
const STORED_IMAGE_WIDTH = 97;
const STORED_IMAGE_HEIGHT = 61;
const STORED_IMAGE_SIZE = `${STORED_IMAGE_WIDTH}x${STORED_IMAGE_HEIGHT}`;

async function createSkillWithStoredImage(
  workerServer: { baseURL: string },
  name: string,
): Promise<void> {
  const png = createSizedPngBuffer(STORED_IMAGE_WIDTH, STORED_IMAGE_HEIGHT);
  const companion = await encodeSkillCompanion(STORED_IMAGE_FILE, Uint8Array.from(png));
  const response = await fetch(`${workerServer.baseURL}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'fixture:skills-sidebar-open',
      skill: name,
      files: [
        {
          path: 'SKILL.md',
          text: `---\nname: ${name}\ndescription: Stored image coverage.\n---\n\n# ${name}\n`,
        },
      ],
      companions: [companion],
    }),
  });
  expect(response.status, await response.text()).toBe(201);
}

function drawnImageSizes(page: Page): Promise<string[]> {
  return page
    .getByRole('main')
    .locator('img')
    .evaluateAll((images: HTMLImageElement[]) =>
      images.map((image) => `${image.naturalWidth}x${image.naturalHeight}`),
    );
}

test('a freshly created skill opens on the first row click amid list churn', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  await page.goto('/');
  await expandSkillsDock(page);

  const name = 'churn-open-skill';
  const marker = `Churn Open ${Date.now()}`;
  await createSkill(workerServer.baseURL, 'churn-sibling', '# Sibling\n');
  await createSkill(workerServer.baseURL, name, `# ${marker}\n`);

  const row = skillRow(page, `Brain/${name}/`);
  await row.waitFor({ timeout: 15_000 });
  await row.click();

  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain(name);
  await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });
});

test('a closed skill tab stays closed until the row is clicked again', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const name = 'close-sticks-skill';
  const otherName = 'close-sticks-other';
  const marker = `Close Sticks ${Date.now()}`;
  const otherMarker = `Close Sticks Other ${Date.now()}`;
  await createSkill(workerServer.baseURL, name, `# ${marker}\n`);
  await createSkill(workerServer.baseURL, otherName, `# ${otherMarker}\n`);

  await page.goto('/');
  await expandSkillsDock(page);
  const row = skillRow(page, `Brain/${name}/`);
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });

  const tab = page.getByRole('main').locator('[data-active-tab="true"]');
  await tab.hover();
  await tab.getByTestId('editor-tab-close-button').click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .not.toContain(name);

  const otherRow = skillRow(page, `Brain/${otherName}/`);
  await otherRow.click();
  await expect(activeEditor(page).filter({ hasText: otherMarker })).toBeVisible({
    timeout: 15_000,
  });
  expect(decodeURIComponent(await page.evaluate(() => window.location.hash))).not.toContain(name);
  await expect(page.getByRole('main').getByRole('button', { name: `${name}.md` })).toHaveCount(0);

  await row.click();
  await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });
});

test('back from a bundle-file tab lands on the skill doc without crashing', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const name = 'back-nav-skill';
  const marker = `Back Nav ${Date.now()}`;
  await withCleanup(async () => {
    await createSkill(workerServer.baseURL, name, `# ${marker}\n`);
    await writeBrainSkillFile(
      workerServer.baseURL,
      name,
      'scripts/back-nav.ts',
      'export const marker = 1;\n',
    );

    await page.goto('/');
    await expandSkillsDock(page);
    const row = skillRow(page, `Brain/${name}/`);
    await row.waitFor({ timeout: 15_000 });
    await row.click();
    await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });

    await skillRow(page, `Brain/${name}/scripts/`).click();
    const fileRow = skillRow(page, `Brain/${name}/scripts/back-nav.ts`);
    await fileRow.waitFor({ timeout: 15_000 });
    await fileRow.click();
    await expect
      .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
        timeout: 15_000,
      })
      .toContain('back-nav.ts');

    await page.goBack();
    await expect(activeEditor(page).filter({ hasText: marker })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
  }, [() => deleteBrainSkill(workerServer.baseURL, name)]);
});

test('shift-click ranges and cmd-click toggles drag the whole selection to the other scope', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  shareSkillStorage(workerServer);
  const names = ['multi-a', 'multi-b', 'multi-c'];
  for (const n of names) {
    await createSkill(workerServer.baseURL, n, `# Multi ${n}\n`);
  }

  await page.goto('/');
  await expandSkillsDock(page);
  const first = skillRow(page, `Brain/${names[0]}/`);
  await first.waitFor({ timeout: 15_000 });

  await first.click();
  await skillRow(page, `Brain/${names[2]}/`).click({ modifiers: ['Shift'] });
  await expect
    .poll(async () =>
      page.evaluate(() => {
        let count = 0;
        const walk = (root: Document | ShadowRoot) => {
          for (const _e of root.querySelectorAll('[data-item-path][data-item-selected="true"]'))
            count += 1;
          for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return count;
      }),
    )
    .toBeGreaterThanOrEqual(3);

  const selectedCount = () =>
    page.evaluate(() => {
      let count = 0;
      const walk = (root: Document | ShadowRoot) => {
        for (const _e of root.querySelectorAll('[data-item-path][data-item-selected="true"]'))
          count += 1;
        for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
      return count;
    });
  const fullRange = await selectedCount();
  await page.keyboard.press('Shift+ArrowUp');
  await expect.poll(selectedCount).toBeLessThan(fullRange);
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(selectedCount).toBe(fullRange);

  await skillRow(page, `Brain/${names[1]}/`).click({ modifiers: ['ControlOrMeta'] });
  await expect(selectedSkillRows(page).and(page.locator('[data-item-type="folder"]'))).toHaveCount(
    2,
  );

  const moveRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/v1/local/skills/move-scope') && req.method() === 'POST') {
      const body = req.postDataJSON() as { name?: string; toScope?: string } | null;
      if (body?.name) moveRequests.push(`${body.name}:${body.toScope}`);
    }
  });

  await page.evaluate(
    ({ src, dst }) => {
      const find = (p: string) => {
        let el: Element | null = null;
        const walk = (root: Document | ShadowRoot) => {
          for (const e of root.querySelectorAll(`[data-item-path="${p}"]`)) el = e;
          for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
        };
        walk(document);
        return el;
      };
      const source = find(src);
      const target = find(dst);
      if (!source || !target) throw new Error('drag rows missing');
      const dt = new DataTransfer();
      const fire = (el: Element, type: string) =>
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            composed: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        );
      fire(source, 'dragstart');
      fire(target, 'dragover');
      fire(target, 'drop');
      fire(source, 'dragend');
    },
    { src: `Brain/${names[0]}/`, dst: 'Global/' },
  );

  await expect
    .poll(() => moveRequests.slice().sort().join(','), { timeout: 30_000 })
    .toBe(`${names[0]}:global,${names[2]}:global`);
  await expect(skillRow(page, `Global/${names[2]}/`)).toBeVisible();
  await expect(skillRow(page, `Brain/${names[1]}/`)).toBeVisible();
  await expect
    .poll(() =>
      selectedSkillRows(page).evaluateAll((rows) =>
        rows.map((row) => row.getAttribute('data-item-path')),
      ),
    )
    .toEqual([`Global/${names[0]}/SKILL.md`]);
});

test('UI wiring against routed failures: a wholly failed bulk move reports one summary naming every skill, cleared by a successful retry', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const names = ['bulk-retained-a', 'bulk-retained-b'];
  for (const n of names) {
    await createSkill(workerServer.baseURL, n, `# Bulk ${n}\n`);
  }

  await page.goto('/');
  await expandSkillsDock(page);
  await skillRow(page, `Brain/${names[0]}/`).waitFor({ timeout: 15_000 });

  let failMoves = true;
  await page.route('**/v1/local/skills/move-scope', async (route) => {
    if (!failMoves) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ path: null, droppedLocations: [], warnings: [] }),
      });
      return;
    }
    const sent = route.request().postDataJSON() as { name?: string } | null;
    const skill = sent?.name ?? '';
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        defined: true,
        code: 'CONFLICT',
        message: `A global skill named "${skill}" already exists.`,
        data: {
          reason: 'already_exists',
          moveState: 'nothing_written',
          retentionLedger: 'occupant_unverifiable',
          detail: `A directory exists at .claude/skills/${skill} and this server could not read it to determine whether it is a skill (EACCES). Verify it against the source before removing it. This call wrote nothing.`,
          droppedLocations: [],
        },
      }),
    });
  });

  const selectedPaths = () =>
    page.evaluate(() => {
      const out: string[] = [];
      const walk = (root: Document | ShadowRoot) => {
        for (const e of root.querySelectorAll('[data-item-path][data-item-selected="true"]'))
          out.push(e.getAttribute('data-item-path') ?? '');
        for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
      return out.sort().join(',');
    });

  const selectBoth = async () => {
    await skillRow(page, `Brain/${names[0]}/`).click();
    await skillRow(page, `Brain/${names[0]}/`).click({ modifiers: ['ControlOrMeta'] });
    await skillRow(page, `Brain/${names[1]}/`).click({ modifiers: ['ControlOrMeta'] });
    await expect.poll(selectedPaths, { timeout: 15_000 }).toContain(`Brain/${names[1]}/`);
  };

  const dragSelectionToGlobal = () =>
    page.evaluate(
      ({ src, dst }) => {
        const find = (p: string) => {
          let el: Element | null = null;
          const walk = (root: Document | ShadowRoot) => {
            for (const e of root.querySelectorAll(`[data-item-path="${p}"]`)) el = e;
            for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
          };
          walk(document);
          return el;
        };
        const source = find(src);
        const target = find(dst);
        if (!source || !target) throw new Error('drag rows missing');
        const dt = new DataTransfer();
        const fire = (el: Element, type: string) =>
          el.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              composed: true,
              cancelable: true,
              dataTransfer: dt,
            }),
          );
        fire(source, 'dragstart');
        fire(target, 'dragover');
        fire(target, 'drop');
        fire(source, 'dragend');
      },
      { src: `Brain/${names[0]}/`, dst: 'Global/' },
    );

  const toasts = page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"]');
  const retainedGuidanceTexts = async () => {
    const texts = await toasts.allInnerTexts();
    return texts.filter((text) => /compare|don't delete|do not delete/i.test(text));
  };
  const retainedGuidanceToasts = async () => (await retainedGuidanceTexts()).length;

  await selectBoth();
  await dragSelectionToGlobal();

  await expect.poll(retainedGuidanceToasts, { timeout: 20_000 }).toBe(1);
  const summary = ((await retainedGuidanceTexts())[0] ?? '').replace(/\s+/g, ' ');
  expect(summary).toContain(names[0]);
  expect(summary).toContain(names[1]);
  expect(summary).not.toMatch(/moved \d+ skills?/i);
  expect((await toasts.allInnerTexts()).join(' | ')).not.toMatch(/moved \d+ skills? to/i);
  await expect(skillRow(page, `Brain/${names[0]}/`)).toHaveCount(1);
  await expect(skillRow(page, `Brain/${names[1]}/`)).toHaveCount(1);

  failMoves = false;
  await selectBoth();
  await dragSelectionToGlobal();

  await expect
    .poll(async () => (await toasts.allInnerTexts()).join(' | '), { timeout: 30_000 })
    .toMatch(/moved 2 skills to global/i);
  await expect.poll(retainedGuidanceToasts, { timeout: 20_000 }).toBe(0);
});

test('shift+arrow walks visible rows through read-only plugin skills; drag moves only movable members', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  shareSkillStorage(workerServer);
  for (const n of ['aa-nav-a', 'aa-nav-b']) {
    await createSkill(workerServer.baseURL, n, `# Nav ${n}\n`);
  }

  const brainDir = realpathSync(workerServer.contentDir);
  const pluginsDir = join(workerServer.contentDir, '..', 'state', '.claude', 'plugins');
  const cacheDir = join(pluginsDir, 'cache', 'zz-plug');
  for (const skill of ['plug-one', 'plug-two']) {
    const dir = join(cacheDir, 'skills', skill);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${skill}\ndescription: fixture plugin skill\n---\n# ${skill}\n`,
      'utf-8',
    );
  }
  writeFileSync(
    join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'zz-plug@mkt': [
          {
            scope: 'project',
            projectPath: brainDir,
            installPath: cacheDir,
            version: '1.0.0',
            lastUpdated: '2026-01-01T00:00:00Z',
          },
        ],
      },
    }),
    'utf-8',
  );

  await page.goto('/');
  await expandSkillsDock(page);
  await skillRow(page, 'Brain/aa-nav-a/').waitFor({ timeout: 15_000 });
  const groupRow = skillRow(page, 'Brain/zz-plug/');
  await groupRow.waitFor({ timeout: 15_000 });

  const selectedPaths = () =>
    page.evaluate(() => {
      const out: string[] = [];
      const walk = (root: Document | ShadowRoot) => {
        for (const e of root.querySelectorAll('[data-item-path][data-item-selected="true"]'))
          out.push(e.getAttribute('data-item-path') ?? '');
        for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
      };
      walk(document);
      return out.sort().join(',');
    });

  await groupRow.click();
  await skillRow(page, 'Brain/zz-plug/plug-one/').waitFor({ timeout: 15_000 });
  await skillRow(page, 'Brain/aa-nav-a/').click();
  await skillRow(page, 'Brain/aa-nav-b/').click({ modifiers: ['Shift'] });
  await expect.poll(selectedPaths).toContain('Brain/aa-nav-b/');
  await expect(selectedSkillRows(page).and(page.locator('[data-item-type="folder"]'))).toHaveCount(
    2,
  );

  const visibleOrder = await page.evaluate(() => {
    const out: string[] = [];
    const walk = (root: Document | ShadowRoot) => {
      for (const e of root.querySelectorAll('[data-item-path]'))
        out.push(e.getAttribute('data-item-path') ?? '');
      for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(document);
    return out;
  });
  const presses =
    visibleOrder.indexOf('Brain/zz-plug/plug-two/') - visibleOrder.indexOf('Brain/aa-nav-b/');
  expect(presses).toBeGreaterThan(0);
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press('Shift+ArrowDown');
  }
  await expect.poll(selectedPaths).toContain('Brain/zz-plug/plug-one/');
  await expect.poll(selectedPaths).toContain('Brain/zz-plug/plug-two/');
  await page.keyboard.press('Shift+ArrowUp');
  await expect.poll(selectedPaths).not.toContain('Brain/zz-plug/plug-two/');

  const moveRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/v1/local/skills/move-scope') && req.method() === 'POST') {
      const body = req.postDataJSON() as { name?: string } | null;
      if (body?.name) moveRequests.push(body.name);
    }
  });
  await page.evaluate(() => {
    const find = (root: Document | ShadowRoot, path: string): HTMLElement | null => {
      const hit = root.querySelector(`[data-item-path="${path}"]`);
      if (hit) return hit as HTMLElement;
      for (const e of root.querySelectorAll('*')) {
        if (e.shadowRoot) {
          const nested = find(e.shadowRoot, path);
          if (nested) return nested;
        }
      }
      return null;
    };
    const from = find(document, 'Brain/aa-nav-a/');
    const to = find(document, 'Global/');
    if (!from || !to) throw new Error('drag rows missing');
    const dt = new DataTransfer();
    for (const [type, target] of [
      ['dragstart', from],
      ['dragover', to],
      ['drop', to],
      ['dragend', from],
    ] as const) {
      target.dispatchEvent(
        new DragEvent(type, { bubbles: true, composed: true, cancelable: true, dataTransfer: dt }),
      );
    }
  });
  await expect
    .poll(() => moveRequests.slice().sort().join(','), { timeout: 30_000 })
    .toContain('aa-nav-a,aa-nav-b');
  expect(moveRequests).not.toContain('plug-one');
  expect(moveRequests).not.toContain('plug-two');
  expect(moveRequests).not.toContain('openknowledge');
  await skillRow(page, 'Global/aa-nav-a/').waitFor({ timeout: 15_000 });
  await skillRow(page, 'Global/aa-nav-b/').waitFor({ timeout: 15_000 });
});

test('renaming a skill from the Properties name field follows the rename everywhere', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  await createSkill(workerServer.baseURL, 'rename-me', '# Rename target\n');

  await page.goto('/');
  await expandSkillsDock(page);
  const row = skillRow(page, 'Brain/rename-me/');
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain('rename-me');

  const nameInput = page.getByTestId('skill-name-input');
  await nameInput.waitFor({ timeout: 15_000 });
  await nameInput.fill('renamed-target');
  await nameInput.press('Enter');

  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 20_000,
    })
    .toContain('renamed-target');
  await skillRow(page, 'Brain/renamed-target/').waitFor({ timeout: 15_000 });
  await expect(skillRow(page, 'Brain/rename-me/')).toHaveCount(0);
  await expect(page.getByTestId('skill-name-input').last()).toHaveValue('renamed-target');
});

test('skill lifecycle in the .agents home: create, edit, menu rename, menu move', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const agentsHome = join(workerServer.contentDir, '.agents');
  mkdirSync(join(agentsHome, 'skills'), { recursive: true });
  symlinkSync(agentsHome, join(workerServer.contentDir, '..', 'state', '.agents'), 'junction');
  await withCleanup(
    () => runLifecycleJourney(page, workerServer),
    [
      ...['lifecycle-skill', 'lifecycle-renamed'].map(
        (name) => () => deleteBrainSkill(workerServer.baseURL, name),
      ),
      async () => rmSync(agentsHome, { recursive: true, force: true }),
    ],
  );
});

async function runLifecycleJourney(
  page: Page,
  workerServer: { baseURL: string; contentDir: string },
): Promise<void> {
  const created = await createSkill(workerServer.baseURL, 'lifecycle-skill', '# Lifecycle\n');
  expect(created.path.startsWith('.agents/skills/')).toBe(true);

  await page.goto('/');
  await expandSkillsDock(page);
  const row = skillRow(page, 'Brain/lifecycle-skill/');
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain('lifecycle-skill');

  const editor = page.locator('.ProseMirror:visible').first();
  await editor.waitFor({ timeout: 15_000 });
  await editor.getByText('Lifecycle').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('Edited body line');
  await expect(editor).toContainText('Edited body line');
  const skillMdPath = join(
    workerServer.contentDir,
    '.agents',
    'skills',
    'lifecycle-skill',
    'SKILL.md',
  );
  await expect
    .poll(
      () => {
        try {
          return readFileSync(skillMdPath, 'utf-8');
        } catch {
          return '';
        }
      },
      { timeout: 40_000 },
    )
    .toContain('Edited body line');

  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('lifecycle-renamed');
  await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
  await skillRow(page, 'Brain/lifecycle-renamed/').waitFor({ timeout: 15_000 });
  await expect(skillRow(page, 'Brain/lifecycle-skill/')).toHaveCount(0);
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 20_000,
    })
    .toContain('lifecycle-renamed');

  const moveRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/v1/local/skills/move-scope') && req.method() === 'POST') {
      const body = req.postDataJSON() as { name?: string; toScope?: string } | null;
      if (body?.name) moveRequests.push(`${body.name}:${body.toScope}`);
    }
  });
  await skillRow(page, 'Brain/lifecycle-renamed/').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Move to/ }).click();
  const moved = page.waitForResponse(
    (response) =>
      response.url().includes('/v1/local/skills/move-scope') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Move', exact: true }).click();
  const move = await moved;
  expect(move.status()).toBe(409);
  expect(await move.text()).toContain('SAME_STORAGE');
  await expect
    .poll(() => moveRequests.join(','), { timeout: 20_000 })
    .toContain('lifecycle-renamed:global');
}

test('New skill from the scope menu auto-opens and STAYS open under a slow skills list', async ({
  page,
  api,
}) => {
  await api.testReset();

  let delayedResponses = 0;
  await page.route(/\/(api|v1\/brains\/[^/]+)\/skills(\?|$)/, async (route) => {
    if (route.request().method() === 'GET') {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      delayedResponses += 1;
    }
    await route.continue();
  });

  await page.goto('/');
  await expandSkillsDock(page);
  const scopeRow = skillRow(page, 'Brain/');
  await scopeRow.waitFor({ timeout: 15_000 });
  await scopeRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New skill' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').first().fill('auto-open-new');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();

  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 20_000,
    })
    .toContain('auto-open-new');

  const seen = delayedResponses;
  await expect.poll(() => delayedResponses, { timeout: 20_000 }).toBeGreaterThan(seen + 1);
  expect(decodeURIComponent(await page.evaluate(() => window.location.hash))).toContain(
    'auto-open-new',
  );
});

test('an imported skill row opens on the FIRST click, under a slow skills list', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const name = 'imported-first-click';
  const sourceDir = join(workerServer.contentDir, '..', `import-source-${Date.now()}`);
  mkdirSync(join(sourceDir, name), { recursive: true });
  writeFileSync(
    join(sourceDir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Imported first-click coverage.\n---\n\n# Imported ${name}\n`,
  );
  mkdirSync(join(workerServer.contentDir, '.claude', 'skills'), { recursive: true });

  await page.route(/\/(api|v1\/brains\/[^/]+)\/skills(\?|$)/, async (route) => {
    if (route.request().method() === 'GET') {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    await route.continue();
  });

  await page.goto('/');
  await expandSkillsDock(page);
  await skillRow(page, 'Brain/').waitFor({ timeout: 20_000 });

  const imp = await fetch(`${workerServer.baseURL}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({ source: sourceDir, skill: name }),
  });
  expect(imp.ok).toBe(true);

  const row = skillRow(page, `Brain/${name}/`);
  await row.waitFor({ timeout: 30_000 });
  await row.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 20_000,
    })
    .toMatch(new RegExp(`skills/${name}/SKILL\\.md$`));
});

test('Delete key removes a multi-selection even when one of the docs is open', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  for (const n of ['bulk-del-a', 'bulk-del-b', 'bulk-del-c']) {
    await createSkill(workerServer.baseURL, n, `# Del ${n}\n`);
  }

  await page.goto('/');
  await expandSkillsDock(page);
  const rowA = skillRow(page, 'Brain/bulk-del-a/');
  await rowA.waitFor({ timeout: 15_000 });
  await rowA.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain('bulk-del-a');

  await rowA.click({ modifiers: ['ControlOrMeta'] });
  await skillRow(page, 'Brain/bulk-del-b/').click({ modifiers: ['ControlOrMeta'] });
  await skillRow(page, 'Brain/bulk-del-c/').click({ modifiers: ['ControlOrMeta'] });

  await page.keyboard.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole('button', { name: /delete/i }).click();

  for (const n of ['bulk-del-a', 'bulk-del-b', 'bulk-del-c']) {
    await expect(skillRow(page, `Brain/${n}/`)).toHaveCount(0, { timeout: 30_000 });
  }
  await expect
    .poll(
      async () => {
        const res = await fetch(`${workerServer.baseURL}/v1/brains/local/skills`, {
          headers: { 'openknowledge-connection-type': 'browser' },
        });
        const body = (await res.json()) as { items?: Array<{ name: string }> };
        return (body.items ?? []).filter((s) => s.name.startsWith('bulk-del-')).length;
      },
      { timeout: 30_000 },
    )
    .toBe(0);
});

test('a skills.sh import surfaces its sidebar row without any other churn', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const name = 'import-row-skill';
  const sourceDir = join(workerServer.contentDir, '..', `import-row-source-${Date.now()}`);
  mkdirSync(join(sourceDir, name), { recursive: true });
  writeFileSync(
    join(sourceDir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Import row coverage.\n---\n\n# Import Row\n`,
  );

  await page.goto('/');
  await expandSkillsDock(page);

  const res = await fetch(`${workerServer.baseURL}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: sourceDir, skill: name }),
  });
  expect(res.status).toBe(201);

  const row = skillRow(page, `Brain/${name}/`);
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain(name);
  rmSync(sourceDir, { recursive: true, force: true });
});

test('a skill-folder image opened from the Skills dock draws as an image', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const name = 'dock-image-skill';
  await createSkillWithStoredImage(workerServer, name);

  await page.goto('/');
  await expandSkillsDock(page);
  const row = skillRow(page, `Brain/${name}/`);
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  const imageRow = skillRow(page, `Brain/${name}/${STORED_IMAGE_FILE}`);
  await imageRow.waitFor({ timeout: 15_000 });
  await imageRow.click();
  await expect
    .poll(async () => decodeURIComponent(await page.evaluate(() => window.location.hash)), {
      timeout: 15_000,
    })
    .toContain(`${name}/${STORED_IMAGE_FILE}`);

  await expect.poll(() => drawnImageSizes(page), { timeout: 15_000 }).toContain(STORED_IMAGE_SIZE);
});

test('a saved skill-file address for a skill-folder image draws the image', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const name = 'saved-image-skill';
  await createSkillWithStoredImage(workerServer, name);
  await expect
    .poll(
      async () => {
        const res = await fetch(
          `${workerServer.baseURL}/v1/brains/local/skills/${name}?includeContent=true`,
          { headers: { 'openknowledge-connection-type': 'browser' } },
        );
        if (res.status !== 200) return `HTTP ${res.status}`;
        const body = (await res.json()) as {
          files?: Array<{ path: string; text: string | null }>;
        };
        const file = body.files?.find((entry) => entry.path === STORED_IMAGE_FILE);
        return file?.text === null ? 'stored' : 'no asset';
      },
      { timeout: 15_000 },
    )
    .toBe('stored');

  await page.goto(`/#/__skill-file__/project/${name}/${STORED_IMAGE_FILE}`);

  await expect.poll(() => drawnImageSizes(page), { timeout: 15_000 }).toContain(STORED_IMAGE_SIZE);
});
