import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, within } from '@testing-library/react';
import { type ReactNode, useEffect, useReducer } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { subscribeToSkillsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  callDeviceSkills: (await importOriginal<typeof import('@/lib/brain-api-fetch')>())
    .callDeviceSkills,
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, { body }: { body?: unknown } = {}) =>
    fetch(`/brain/${operation}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
    }),
  readSkillRegistry: (read: string) => fetch(`/registry/${read}`),
}));

vi.mock('@/components/SkillBundlePreview', () => ({
  SkillBundlePreview: ({
    headerActions,
    headerLine,
  }: {
    headerActions: ReactNode;
    headerLine: ReactNode;
  }) => (
    <section>
      <p data-testid="preview-header-line">{headerLine}</p>
      {headerActions}
    </section>
  ),
}));

let skillsState: { status: 'ready'; data: readonly SkillsListEntry[] } = {
  status: 'ready',
  data: [],
};
vi.mock('@/hooks/use-skills', async () => ({
  ...(await vi.importActual<typeof import('@/hooks/use-skills')>('@/hooks/use-skills')),
  useSkills: () => {
    const [, refresh] = useReducer((n: number) => n + 1, 0);
    useEffect(() => subscribeToSkillsChanged(refresh), []);
    return skillsState;
  },
}));

const openTarget = vi.fn();
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs: [], closeTab: vi.fn(), closeTabs: vi.fn(), openTarget }),
}));

const { SkillPreviewTab } = await import('./SkillPreviewTab');
const { TooltipProvider } = await import('@/components/ui/tooltip');

const SOURCE = 'acme/skills';
const NAME = 'grill-me';

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

let requests: SeenRequest[] = [];
let answerImport: (seen: SeenRequest) => Promise<Response> | Response;
let skillDetail: object | null = null;

function landed(path = `.agents/skills/${NAME}/SKILL.md`, warnings: string[] = []): Response {
  return Response.json(
    { name: NAME, path, created: true, alreadyImported: false, warnings },
    { status: 201 },
  );
}

beforeEach(() => {
  requests = [];
  skillsState = { status: 'ready', data: [] };
  openTarget.mockClear();
  answerImport = () => landed();
  skillDetail = null;
  setBrainRuntime(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://store.test');
      const text = typeof init?.body === 'string' ? init.body : '';
      const seen: SeenRequest = {
        method: init?.method ?? 'GET',
        path: url.pathname,
        body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      };
      requests.push(seen);
      if (seen.method === 'POST' && seen.path === '/brain/import') return answerImport(seen);
      if (seen.path === '/registry/card' && skillDetail !== null) return Response.json(skillDetail);
      return Response.json({ title: 'Not in this fixture' }, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
  vi.unstubAllGlobals();
});

function renderPreview(source = SOURCE, name = NAME) {
  render(
    <TooltipProvider>
      <SkillPreviewTab flavor="explore" source={source} name={name} subtitle={source} />
    </TooltipProvider>,
  );
}

function writes(): SeenRequest[] {
  return requests.filter((r) => r.method !== 'GET');
}

function onTheCloudWebApp() {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
}

describe('adding an Explore skill', () => {
  test('on the Cloud web app the preview offers only Add to brain', async () => {
    onTheCloudWebApp();
    renderPreview();

    expect(await screen.findByRole('button', { name: 'Add to brain' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Add to Global' })).toBeNull();
  });

  test('Add to brain makes one import and no install call, shows Adding, then Added with Open', async () => {
    onTheCloudWebApp();
    const answered = Promise.withResolvers<Response>();
    answerImport = () => answered.promise;
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));
    const pending = await screen.findByRole('button', { name: 'Adding to brain' });
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    expect(pending).toHaveFocus();
    answered.resolve(landed());

    const brain = await screen.findByRole('group', { name: 'Brain' });
    expect(within(brain).getByText('Added')).toBeVisible();
    const open = within(brain).getByRole('button', { name: 'Open' });
    await vi.waitFor(() => expect(open).toHaveFocus());
    expect(open).toHaveAccessibleDescription('Added');
    expect(writes()).toEqual([
      {
        method: 'POST',
        path: '/brain/import',
        body: { source: SOURCE, skill: NAME, scope: 'project' },
      },
    ]);

    await userEvent.click(within(brain).getByRole('button', { name: 'Open' }));
    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: `.agents/skills/${NAME}/SKILL.md`, view: 'studio' }),
      expect.anything(),
    );
  });

  test('choosing Add to brain twice quickly sends one import', async () => {
    renderPreview();

    await userEvent.dblClick(await screen.findByRole('button', { name: 'Add to brain' }));

    await screen.findByRole('group', { name: 'Brain' });
    expect(writes()).toHaveLength(1);
  });

  test('a taken name shows a warning naming the cause and adds nothing', async () => {
    answerImport = () =>
      Response.json(
        {
          type: 'urn:openknowledge:error:document-already-exists',
          title: `A different skill named ${NAME} already exists. Nothing was written.`,
          status: 409,
        },
        { status: 409 },
      );
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      `A different skill named ${NAME} is already in this brain. Nothing was added.`,
    );
    expect(screen.getByRole('button', { name: 'Add to brain' })).toBeEnabled();
    expect(screen.queryByText('Added')).toBeNull();
  });

  test("a source that cannot be fetched shows Couldn't add with the server's cause", async () => {
    answerImport = () =>
      Response.json(
        { title: `Couldn't fetch ${SOURCE} from GitHub.`, status: 502 },
        { status: 502 },
      );
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      `Couldn't add ${NAME}. Couldn't fetch ${SOURCE} from GitHub.`,
    );
    expect(screen.getByRole('button', { name: 'Add to brain' })).toBeEnabled();
  });

  test('an add that refused some files shows Added with those warnings', async () => {
    const refused = 'Skipped bin/tool: binary files are not imported.';
    answerImport = () => landed(undefined, [refused]);
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));

    expect(await screen.findByRole('status')).toHaveTextContent(refused);
    expect(within(screen.getByRole('group', { name: 'Brain' })).getByText('Added')).toBeVisible();
  });
});

describe('adding an Explore skill on a computer with Global skills', () => {
  test('after Add to brain, Add to Global stays available and lands in the Global skills', async () => {
    serveDeviceSkills().answerLocal('device.skills.import', async (request) => {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push({ method: request.method, path: new URL(request.url).pathname, body });
      return { ...deviceSkill(NAME), outcome: 'created' };
    });
    renderPreview();

    await userEvent.click(await screen.findByRole('button', { name: 'Add to brain' }));
    await screen.findByRole('group', { name: 'Brain' });
    await userEvent.click(screen.getByRole('button', { name: 'Add to Global' }));

    await screen.findByRole('group', { name: 'Global' });
    expect(writes()).toEqual([
      {
        method: 'POST',
        path: '/brain/import',
        body: { source: SOURCE, skill: NAME, scope: 'project' },
      },
      {
        method: 'POST',
        path: '/v1/local/device/skills/import',
        body: { source: SOURCE, skill: NAME },
      },
    ]);
  });

  test('a skill already in the Global skills opens as Added there and still offers Add to brain', async () => {
    skillsState = {
      status: 'ready',
      data: [
        {
          name: NAME,
          scope: 'global',
          path: `~/.agents/skills/${NAME}/SKILL.md`,
          installed: true,
          hosts: ['agents'],
          origin: { source: SOURCE },
        } as SkillsListEntry,
      ],
    };
    serveDeviceSkills();
    renderPreview();

    const global = await screen.findByRole('group', { name: 'Global' });
    expect(within(global).getByText('Added')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add to brain' })).toBeEnabled();
  });
});

describe('Explore preview links', () => {
  test('labels a website publisher as a source without inventing a GitHub repository', async () => {
    skillDetail = {
      title: 'lark-attendance',
      description: 'Attendance tools',
      image: null,
      listingUrl: 'https://www.skills.sh/site/open.feishu.cn/lark-attendance',
      sourceKind: 'site',
      sourceUrl: 'https://open.feishu.cn',
    };
    renderPreview('open.feishu.cn', 'lark-attendance');

    expect(await screen.findByRole('link', { name: 'skills.sh' })).toHaveAttribute(
      'href',
      'https://www.skills.sh/site/open.feishu.cn/lark-attendance',
    );
    expect(screen.getByRole('link', { name: 'Source' })).toHaveAttribute(
      'href',
      'https://open.feishu.cn',
    );
    expect(screen.queryByRole('link', { name: 'Repository' })).toBeNull();
  });
});
