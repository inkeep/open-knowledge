import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import { expect, serveDeviceSkills, test } from './_helpers';
import { trackWorkerContent } from './_helpers/worker-content-guard.ts';

const CLAUDE_ONLY = '.claude/skills/claude-only';

function skillText(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
}

function topLevel(paths: ReadonlySet<string>): Set<string> {
  return new Set([...paths].filter((path) => !path.includes('/')));
}

function entriesOf(folder: string): Set<string> {
  return existsSync(folder) ? new Set(readdirSync(folder)) : new Set();
}

function added(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...after].filter((entry) => !before.has(entry)).sort();
}

function kindOf(path: string): 'missing' | 'directory' | 'symlink' | 'file' {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return 'symlink';
    return stat.isDirectory() ? 'directory' : 'file';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function skillRow(page: Page, path: string) {
  return page.getByTestId('skills-dock').locator(`[data-item-path="${path}"]`).first();
}

async function expandSkillsDock(page: Page): Promise<void> {
  const trigger = page
    .getByTestId('skills-dock')
    .getByRole('button', { name: 'Skills Studio', exact: true });
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
}

async function moveToAgents(page: Page): Promise<void> {
  const moveLabel = 'Move to .agents';
  const toolbar = page.getByTestId('editor-toolbar');
  const inline = toolbar.getByRole('button', { name: moveLabel, exact: true });
  await expect(toolbar.getByText(moveLabel, { exact: true })).toBeAttached({ timeout: 30_000 });
  if (await inline.isVisible()) {
    await inline.click();
    return;
  }
  await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: moveLabel, exact: true }).click({ timeout: 30_000 });
}

test.beforeEach(({ page, workerServer }) => serveDeviceSkills(page, workerServer));

test('New skill, Add to brain, Move to .agents and Duplicate in a brain with .claude and an MCP config create .agents and no other folder', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const content = workerServer.contentDir;
  const agentsDir = join(content, '.agents');
  const home = join(content, '..', 'state');
  const source = join(content, '..', `agents-only-source-${Date.now()}`);
  await withCleanup(async () => {
    rmSync(agentsDir, { recursive: true, force: true });
    writeFileSync(join(content, '.mcp.json'), '{"mcpServers":{}}\n');
    mkdirSync(join(content, CLAUDE_ONLY), { recursive: true });
    writeFileSync(join(content, CLAUDE_ONLY, 'SKILL.md'), skillText('claude-only', 'In .claude.'));
    mkdirSync(join(source, 'added-skill'), { recursive: true });
    writeFileSync(join(source, 'added-skill', 'SKILL.md'), skillText('added-skill', 'Added.'));
    const guard = trackWorkerContent(content);
    const before = topLevel(guard.snapshot());
    const homeBefore = entriesOf(home);
    const claudeBefore = entriesOf(join(content, '.claude/skills'));
    expect([...before]).toEqual(expect.arrayContaining(['.claude', '.mcp.json']));

    await page.goto('/');
    await expandSkillsDock(page);
    await expect(skillRow(page, 'Brain/claude-only/')).toBeVisible();
    expect(existsSync(agentsDir)).toBe(false);

    await skillRow(page, 'Brain/').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'New skill' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('.agents/skills');
    await dialog.getByRole('textbox').first().fill('new-skill');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect
      .poll(() => kindOf(join(content, '.agents/skills/new-skill/SKILL.md')), {
        timeout: 20_000,
      })
      .toBe('file');

    const imported = await fetch(`${workerServer.baseURL}/v1/brains/local/skills/import`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, skill: 'added-skill' }),
    });
    expect(imported.status, await imported.clone().text()).toBe(201);
    expect(kindOf(join(content, '.agents/skills/added-skill/SKILL.md'))).toBe('file');

    await page.goto(`/#/__skills__/${CLAUDE_ONLY}/SKILL.md`);
    await moveToAgents(page);
    await expect
      .poll(() => kindOf(join(content, '.agents/skills/claude-only')), { timeout: 20_000 })
      .toBe('directory');
    await expect
      .poll(() => kindOf(join(content, CLAUDE_ONLY)), { timeout: 20_000 })
      .toBe('symlink');

    await skillRow(page, 'Brain/new-skill/').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Duplicate' }).click();
    await expect
      .poll(
        () =>
          added(
            new Set(['added-skill', 'claude-only', 'new-skill']),
            entriesOf(join(content, '.agents/skills')),
          ),
        { timeout: 20_000 },
      )
      .toHaveLength(1);

    expect(added(before, topLevel(guard.snapshot()))).toEqual(['.agents']);
    expect(added(homeBefore, entriesOf(home))).toEqual([]);
    expect(added(claudeBefore, entriesOf(join(content, '.claude/skills')))).toEqual([]);
  }, [
    async () => {
      await page.close();
      const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, { method: 'POST' });
      expect(settled.ok, await settled.text()).toBe(true);
    },
    async () => rmSync(agentsDir, { recursive: true, force: true }),
    async () => rmSync(join(content, CLAUDE_ONLY), { recursive: true, force: true }),
    async () => rmSync(join(content, '.mcp.json'), { force: true }),
    async () => rmSync(source, { recursive: true, force: true }),
    async () => rmSync(join(content, '.openknowledge/skills-lock.json'), { force: true }),
  ]);
});
