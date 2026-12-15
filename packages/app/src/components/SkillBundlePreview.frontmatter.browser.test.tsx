import { cleanup, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillBundlePreview } from './SkillBundlePreview';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  readSkillRegistry: (read: string) => fetch(`/registry/${read}`),
}));

const SKILL_MD = `---
name: deploy-helper
description: Deploys the current branch to staging.
allowed-tools: Bash
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: ./scripts/check.sh
---

# Deploy helper

Run the deploy script, then report the staging URL.
`;

const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input), window.location.href).pathname === '/registry/content'
        ? Response.json({
            name: 'deploy-helper',
            description: 'Deploys the current branch to staging.',
            skillMd: SKILL_MD,
            files: [],
          })
        : Response.json({ message: 'Not in this fixture' }, { status: 404 }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('previewing a skill before it is imported', () => {
  test("shows the SKILL.md's frontmatter, including allowed-tools and hooks", async () => {
    await page.viewport(960, 720);
    const { container } = renderWithI18n(
      <TooltipProvider>
        <div className="h-[640px] w-[880px] bg-background text-foreground">
          <SkillBundlePreview
            source="acme/agent-skills"
            name="deploy-helper"
            subtitle="acme/agent-skills"
            tintKey="deploy-helper"
            headerActions={null}
            headerLine="This is a preview of deploy-helper. Install it into your agents."
          />
        </div>
      </TooltipProvider>,
    );
    const viewer = await screen.findByRole('article', { name: 'deploy-helper SKILL.md' });
    await within(viewer).findByText('Run the deploy script, then report the staging URL.');

    await page.screenshot({
      element: container,
      path: 'test-results/skill-preview-frontmatter.png',
    });

    const rows = within(viewer).getAllByTestId('readonly-property-row');
    expect(rows.map((row) => row.getAttribute('data-key'))).toEqual([
      'name',
      'description',
      'allowed-tools',
      'hooks',
    ]);
    const allowedTools = rows.find((row) => row.getAttribute('data-key') === 'allowed-tools');
    expect(allowedTools?.textContent).toContain('Bash');
    const hooks = rows.find((row) => row.getAttribute('data-key') === 'hooks');
    expect(hooks?.textContent).toContain('PreToolUse');
  });
});
