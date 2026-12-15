import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillPluginBundleDialog } from './SkillPluginBundleDialog';

const bulkImports: Promise<unknown>[] = [];
vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    importSkillsBulk: (...args: Parameters<typeof actual.importSkillsBulk>) => {
      const answered = actual.importSkillsBulk(...args);
      bulkImports.push(answered);
      return answered;
    },
  };
});

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000009';

interface SeenRequest {
  readonly path: string;
  readonly route: string | null;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

let requests: SeenRequest[] = [];

async function readRequest(input: RequestInfo | URL, init?: RequestInit): Promise<SeenRequest> {
  const request = input instanceof Request ? input.clone() : new Request(input, init);
  const text = await request.text();
  return {
    path: new URL(request.url).pathname,
    route: brainApiRoute(input),
    method: request.method,
    body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

const importedSkill = (name: unknown) => ({
  skill: {
    name,
    description: null,
    path: `.agents/skills/${name}/SKILL.md`,
    hosts: ['agents'],
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: null,
    unservableReason: null,
    managed: false,
    origin: null,
    modified: false,
    revertable: false,
    plugin: null,
  },
  outcome: 'created',
  warnings: [],
});
let changeBrainOnImport = false;

function answer(seen: SeenRequest): Response {
  if (seen.route === 'skills' && seen.method === 'GET')
    return Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} });
  if (seen.route === 'skills/import' && seen.method === 'POST')
    return Response.json(importedSkill(seen.body?.skill));
  return Response.json({ message: 'Not in this fixture' }, { status: 404 });
}

beforeEach(() => {
  requests = [];
  bulkImports.length = 0;
  changeBrainOnImport = false;
  setBrowserBrainId(BRAIN_ID);
  setBrainRuntime(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const seen = await readRequest(input, init);
      requests.push(seen);
      if (changeBrainOnImport && seen.route === 'skills/import')
        switchBrainScope({ brainPath: '/projects/another-brain' });
      return answer(seen);
    }),
  );
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  switchBrainScope(getBrainScope());
  setBrowserBrainId(null);
  setBrainRuntime(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderBundle(names: readonly string[] = ['alpha']): (open: boolean) => void {
  const onOpenChange = vi.fn();
  renderWithI18n(
    <TooltipProvider>
      <SkillPluginBundleDialog
        bundle={{ plugin: 'Example', names }}
        source="example/plugin"
        onOpenChange={onOpenChange}
      />
      <BaseToaster />
    </TooltipProvider>,
  );
  return onOpenChange;
}

function addRequests(): SeenRequest[] {
  return requests.filter((r) => r.method === 'POST');
}

describe('what the plugin bundle dialog says it adds', () => {
  test('each skill keeps its own frontmatter while the plugin-level parts stay out', async () => {
    renderBundle();

    expect(await screen.findByRole('dialog')).toHaveAccessibleDescription(
      "Pick the skills to add. Each one lands as an editable skill you own and keeps its frontmatter, such as allowed-tools and hooks, as its author wrote it. The plugin's own hooks, commands, and MCP servers are not added.",
    );
  });
});

describe('adding a plugin bundle', () => {
  test('a brain with no Global skills offers only Add to brain, and the add imports the picked skill into no agent', async () => {
    const onOpenChange = renderBundle(['alpha', 'beta']);
    const dialog = await screen.findByRole('dialog', { name: 'Add skills from Example' });
    const addToBrain = within(dialog).getByRole('button', { name: 'Add to brain' });
    expect(within(dialog).queryByRole('button', { name: 'Add to Global' })).toBeNull();
    expect(addToBrain).toBeDisabled();

    await userEvent.click(within(dialog).getByRole('checkbox', { name: /alpha/ }));
    await userEvent.click(addToBrain);

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(addRequests().map((r) => [r.route, r.body?.skill, r.body?.scope ?? 'project'])).toEqual([
      ['skills/import', 'alpha', 'project'],
    ]);
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Added 1 skill from Example', description: null },
    ]);
  });

  test('on a computer with Global skills, Add to Global imports into the Global skills and into no agent', async () => {
    const endpoint = serveDeviceSkills();
    const imports: unknown[] = [];
    endpoint.answerLocal('device.skills.import', async (request) => {
      const sent = (await request.json()) as { skill: string };
      imports.push(sent);
      return { skill: deviceSkill(sent.skill), outcome: 'created' };
    });
    const onOpenChange = renderBundle(['alpha', 'beta']);
    const dialog = await screen.findByRole('dialog', { name: 'Add skills from Example' });
    expect(within(dialog).getByRole('button', { name: 'Add to brain' })).toBeVisible();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Select all' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add to Global' }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(
      endpoint.requests.filter(({ method }) => method === 'POST').map(({ url }) => url.pathname),
    ).toEqual(['/v1/local/device/skills/import', '/v1/local/device/skills/import']);
    expect(imports).toEqual([
      { source: 'example/plugin', skill: 'alpha' },
      { source: 'example/plugin', skill: 'beta' },
    ]);
    expect(addRequests()).toEqual([]);
  });

  test('a bundle whose import is answered after the window shows another brain says nothing and stays open', async () => {
    changeBrainOnImport = true;
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4242',
      name: 'Atlas',
      folder: '/Users/me/Atlas',
    });
    const shown = vi.spyOn(toast, 'show');
    const onOpenChange = renderBundle();
    await userEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to brain' }));

    await waitFor(() => expect(bulkImports).toHaveLength(1));
    await bulkImports[0];

    expect(addRequests().map((r) => r.route)).toEqual(['skills/import']);
    expect(shown).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
