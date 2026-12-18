import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { toast } from '@/lib/toast';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  callDeviceSkills: (await importOriginal<typeof import('@/lib/brain-api-fetch')>())
    .callDeviceSkills,
  brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  callBrainSkills: (operation: string, { body }: { body?: unknown } = {}) =>
    fetch(`brain:${operation}`, { body: JSON.stringify(body) }),
  readSkillRegistry: (read: string) => fetch(`registry:${read}`),
}));

type Decoration = { text?: string; title?: string } | null;
interface CapturedTree {
  paths: readonly string[];
  onSelectionChange: (selected: readonly string[]) => void;
  renderRowDecoration: (context: { item: { path: string } }) => Decoration;
}

let tree: CapturedTree | null = null;
let previewTabsEnabled = true;
const dispositions: (string | undefined)[] = [];
let contextMenuPath = 'Brain/';
const opened: {
  kind: string;
  scope?: string;
  name?: string;
  path?: string;
  flavor?: string;
  target?: string;
}[] = [];

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: Parameters<typeof actual.useFileTree>[0] & CapturedTree) => {
      tree = options;
      return actual.useFileTree(options);
    },
  };
});
vi.doMock('@/components/OkFileTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/OkFileTree')>();
  return {
    ...actual,
    OkFileTree: ({
      renderContextMenu,
    }: {
      renderContextMenu: (
        item: { path: string },
        context: { close: (options: { restoreFocus: boolean }) => void },
      ) => ReactNode;
    }) => <div>{renderContextMenu({ path: contextMenuPath }, { close: () => {} })}</div>,
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      openTarget: (target: (typeof opened)[number], options?: { disposition?: string }) => {
        opened.push(target);
        dispositions.push(options?.disposition);
      },
      activePath: null,
      activeTarget: null,
      openTabs: [],
      activateTab: () => {},
    }),
  };
});
vi.doMock('@/components/skill-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/skill-actions')>();
  return {
    ...actual,
    useSkillActions: () => ({ dialogs: null }),
    SkillContextMenuItems: () => null,
    SkillFileContextMenuItems: () => null,
    SkillManagedContextMenuItems: () => null,
    SkillRevealMenuItem: () => null,
  };
});
vi.doMock('@/components/ExploreSkills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ExploreSkills')>();
  return {
    ...actual,
    ExploreSkills: () => <div data-testid="explore-skills" />,
  };
});

const { switchBrainScope } = await import('@/lib/brain-scope');
const { deviceSkill, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { setServerSkillMoves } = await import('@/lib/server-skill-moves');
const { SkillsSidebarSection } = await import('./SkillsSidebarSection');
const { hashFromStudioPath } = await import('@/lib/doc-hash');

const originalFetch = globalThis.fetch;

const skills: SkillsListEntry[] = [
  {
    name: 'pdf',
    description: 'Read PDFs.',
    scope: 'project',
    path: '.claude/skills/pdf/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
  },
  {
    name: 'odd',
    scope: 'project',
    path: '.claude/skills/odd/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
    unservableReason: 'name_mismatch',
  },
  {
    name: 'later',
    scope: 'project',
    path: '.claude/skills/later/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
    unservableReason: 'a-reason-from-a-newer-server' as never,
  },
  {
    name: 'invalid-meta',
    scope: 'project',
    path: '.claude/skills/invalid-meta/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
    unservableReason: 'metadata_invalid',
  },
];

const requested: string[] = [];
let brainListNumber = 0;
let pdfReference: string;

beforeEach(() => {
  pdfReference = `references/list-${++brainListNumber}.md`;
});

function brainSkillsForCase(): SkillsListEntry[] {
  return skills.map((skill) =>
    skill.name === 'pdf' ? { ...skill, filePaths: [pdfReference] } : skill,
  );
}

async function renderDock() {
  setBrainRuntime(true);
  render(
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
      <SkillsSidebarSection dockExpanded />
    </PersonalSettingsTestProvider>,
  );
  await waitFor(() => expect(tree?.paths).toContain(`Brain/pdf/${pdfReference}`));
  return tree as CapturedTree;
}

describe('Skills dock on the text-only runtime', () => {
  beforeEach(() => {
    tree = null;
    previewTabsEnabled = true;
    dispositions.length = 0;
    contextMenuPath = 'Brain/';
    requested.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      return Response.json({ skills: brainSkillsForCase(), truncated: false });
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    switchBrainScope({ brainPath: null });
    globalThis.fetch = originalFetch;
    setBrainRuntime(false);
  });

  test('lists project skills from the brain list with no Global group and no Detected lookup', async () => {
    const { paths } = await renderDock();
    expect(paths).toContain('Brain/');
    expect(paths.some((p) => p.startsWith('Brain/odd'))).toBe(true);
    expect(paths.filter((p) => p.startsWith('Global'))).toEqual([]);
    expect(requested).toContain('brain:list');
    expect(requested.filter((url) => url.includes('detected'))).toEqual([]);
  });

  test('an empty cloud brain offers visible create and explore actions', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return Response.json({ skills: [], truncated: false });
    }) as typeof fetch;
    setBrainRuntime(true);
    render(
      <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
        <SkillsSidebarSection dockExpanded />
      </PersonalSettingsTestProvider>,
    );

    await waitFor(() => expect(screen.queryByTestId('skills-loading')).toBeNull());
    expect(requested).toContain('brain:list');
    expect(await screen.findByText('No skills yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New skill' }));
    expect(screen.getByRole('dialog', { name: 'New skill' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Explore skills' }));
    expect(await screen.findByRole('dialog', { name: 'Add skill' })).toBeTruthy();
  });

  test('the Brain row menu creates and explores skills but offers no upload', async () => {
    await renderDock();
    expect(screen.queryByRole('menuitem', { name: 'New skill' })).not.toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Explore skills' })).not.toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Upload skill' })).toBeNull();
  });

  test('a New skill the server refuses to save keeps the dialog open with what was typed', async () => {
    const listing = globalThis.fetch;
    const saves: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'brain:replace') {
        saves.push(String(init?.body));
        return Response.json({ error: 'Disk is full' }, { status: 500 });
      }
      return listing(input, init);
    }) as typeof fetch;
    const notices = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      notices.mockRestore();
      toast.clearAll();
    });
    await renderDock();

    fireEvent.click(screen.getByRole('menuitem', { name: 'New skill' }));
    const dialog = screen.getByRole('dialog', { name: 'New skill' });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'drafted' } });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Typed by hand.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() =>
      expect(notices).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' })),
    );
    expect(saves).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'New skill' })).toBe(dialog);
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('drafted');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Description').value).toBe('Typed by hand.');
  });

  test('a New skill the server saves closes the dialog', async () => {
    const listing = globalThis.fetch;
    const saves: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'brain:replace') {
        saves.push(String(init?.body));
        return Response.json({
          warnings: [],
          path: '.agents/skills/drafted/SKILL.md',
        });
      }
      return listing(input, init);
    }) as typeof fetch;
    await renderDock();

    fireEvent.click(screen.getByRole('menuitem', { name: 'New skill' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'drafted' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New skill' })).toBeNull());
    expect(saves).toHaveLength(1);
    expect(opened.at(-1)).toMatchObject({ target: '.agents/skills/drafted/SKILL.md' });
  });

  test('the installed OpenKnowledge skill opens as the read-only built-in preview of the brain copy', async () => {
    const behavior: SkillsListEntry = {
      name: 'openknowledge',
      description: 'How to use OpenKnowledge.',
      scope: 'project',
      path: '.claude/skills/openknowledge/SKILL.md',
      installed: true,
      hosts: ['claude'],
      hubOffered: true,
      managed: true,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return Response.json({ skills: [...brainSkillsForCase(), behavior], truncated: false });
    }) as typeof fetch;
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Brain/openknowledge/SKILL.md'));

    opened.length = 0;
    act(() => tree?.onSelectionChange(['Brain/openknowledge/SKILL.md']));

    expect(opened.at(-1)).toMatchObject({
      kind: 'skill-preview',
      flavor: 'builtin',
      source: '.claude/skills/openknowledge',
      name: 'openknowledge',
      level: 'project',
    });
  });

  test.each([true, false])('opens a skill file with preview tabs set to %s', async (enabled) => {
    previewTabsEnabled = enabled;
    await renderDock();
    act(() => tree?.onSelectionChange(['Brain/pdf/SKILL.md']));
    await waitFor(() => expect(dispositions.at(-1)).toBe(enabled ? 'preview' : 'permanent'));
  });

  test("a skill's SKILL.md opens at its Studio address and its other files at their file address", async () => {
    window.history.replaceState(null, '', window.location.pathname);
    await renderDock();
    opened.length = 0;

    act(() => tree?.onSelectionChange(['Brain/pdf/SKILL.md']));
    await waitFor(() =>
      expect(window.location.hash).toBe(hashFromStudioPath('.claude/skills/pdf/SKILL.md')),
    );
    expect(opened.at(-1)).toMatchObject({
      kind: 'doc',
      documentPath: '.claude/skills/pdf/SKILL.md',
      view: 'studio',
    });

    const reference = `.claude/skills/pdf/${pdfReference}`;
    publishListedDocuments([reference]);
    onTestFinished(() => __resetPageListCacheForTests());
    act(() => tree?.onSelectionChange([`Brain/pdf/${pdfReference}`]));
    await waitFor(() => expect(window.location.hash).toBe(`#/.claude/skills/pdf/${pdfReference}`));
    expect(opened.at(-1)).toEqual({ kind: 'doc', target: reference, documentPath: reference });
    window.history.replaceState(null, '', window.location.pathname);
  });

  test('a skill that will not reach agents over MCP carries a badge naming why; a servable one carries none', async () => {
    const { renderRowDecoration } = await renderDock();
    const badge = renderRowDecoration({ item: { path: 'Brain/odd/' } });
    expect(badge?.text).toBe('Not on MCP');
    expect(badge?.title).toContain('the folder name differs from the name in SKILL.md');
    expect(renderRowDecoration({ item: { path: 'Brain/pdf/' } })).toBeNull();
  });

  test('a reason code this renderer does not know still lists the skill with a generic badge', async () => {
    const { paths, renderRowDecoration } = await renderDock();
    expect(paths.some((p) => p.startsWith('Brain/later'))).toBe(true);
    expect(renderRowDecoration({ item: { path: 'Brain/later/' } })).toEqual({
      text: 'Not on MCP',
      title: "Agents connected over MCP don't get this skill.",
    });
  });

  test('invalid Agent Skills metadata has a specific unservable badge', async () => {
    const { renderRowDecoration } = await renderDock();
    expect(renderRowDecoration({ item: { path: 'Brain/invalid-meta/' } })?.title).toContain(
      'metadata must map text keys to text values',
    );
  });
});

const machineGlobal = deviceSkill('notes', {
  description: 'Take notes.',
  path: '.claude/skills/notes/SKILL.md',
  hosts: ['claude'],
});

const machineDetected = {
  name: 'handy',
  description: 'Handy.',
  path: '/home/u/.codex/skills/handy',
  hosts: ['codex'],
  filePaths: ['SKILL.md', 'references/notes.md'],
  plugin: null,
  outsideBrain: true,
};

type StoreHost = 'sqlite' | 'cloud-in-electron' | 'cloud-in-browser';

function onStoreBrain(host: StoreHost): LocalEndpointStandIn | null {
  setServerSkillMoves(host === 'sqlite');
  if (host === 'cloud-in-browser') return null;
  const endpoint = serveDeviceSkills([machineGlobal]);
  endpoint.answerLocal('device.skills.detected.list', () => ({
    items: [machineDetected],
    nextCursor: null,
  }));
  return endpoint;
}

describe.each(['sqlite', 'cloud-in-electron', 'cloud-in-browser'] as const)(
  'Skills dock on a store brain (%s)',
  (host) => {
    let endpoint: LocalEndpointStandIn | null = null;
    let editableDoc = '__extskill__/handy';
    let editRefusal: string | null = null;

    beforeEach(() => {
      tree = null;
      previewTabsEnabled = true;
      dispositions.length = 0;
      contextMenuPath = 'Global/';
      requested.length = 0;
      editableDoc = '__extskill__/handy';
      editRefusal = null;
      endpoint = onStoreBrain(host);
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.includes('/v1/local/skills/open-external'))
          return editRefusal === null
            ? Response.json(
                editableDoc.startsWith('__extskill__/')
                  ? { path: '/Users/pat/.claude/skills/handy/SKILL.md', id: null }
                  : { path: editableDoc, id: 'doc_01m84fxabffy585zndgfaen1a8' },
              )
            : Response.json({ code: 'EXCLUDED_FROM_BRAIN', message: editRefusal }, { status: 400 });
        if (url.includes('/v1/local/skills/detected'))
          return Response.json({ items: [], nextCursor: null });
        if (url.startsWith('registry:'))
          return Response.json({ title: 'No skill at that source.' }, { status: 404 });
        return Response.json({ skills: brainSkillsForCase(), truncated: false });
      }) as typeof fetch;
    });

    afterEach(() => {
      cleanup();
      switchBrainScope({ brainPath: null });
      globalThis.fetch = originalFetch;
      setServerSkillMoves(false);
      setBrainRuntime(false);
    });

    if (host === 'cloud-in-browser') {
      test('hides the Global group and asks this machine for nothing', async () => {
        await renderDock();
        await waitFor(() => expect(tree?.paths.filter((p) => p.startsWith('Global'))).toEqual([]));
        expect(requested.filter((url) => url.includes('/v1/local/device'))).toEqual([]);
      });
      return;
    }

    test("lists this machine's global and detected skills beside the brain's", async () => {
      await renderDock();
      await waitFor(() => {
        expect(tree?.paths.some((p) => p.startsWith('Global/notes'))).toBe(true);
        expect(tree?.paths.some((p) => p.startsWith('Global/handy'))).toBe(true);
      });
      const asked = endpoint?.requests.map(({ method, url }) => `${method} ${url.pathname}`);
      expect(asked).toContain('GET /v1/local/device/skills');
      expect(asked).toContain('GET /v1/local/device/skills/detected');
    });

    test('New skill keeps the draft when another writer claimed the Global name after listing', async () => {
      const writes: unknown[] = [];
      endpoint?.answerLocal('device.skills.replace', async (request) => {
        writes.push(await request.json());
        const { body, status, headers } = publicApiErrorEnvelope(
          'DOCUMENT_ALREADY_EXISTS',
          'Taken',
        );
        return new Response(body, { status, headers });
      });
      const notices = vi.spyOn(toast, 'show');
      onTestFinished(() => {
        notices.mockRestore();
        toast.clearAll();
      });
      await renderDock();
      await waitFor(() => expect(tree?.paths).toContain('Global/notes/SKILL.md'));
      opened.length = 0;
      fireEvent.click(screen.getByRole('menuitem', { name: 'New skill' }));
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'drafted' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));

      await waitFor(() =>
        expect(notices.mock.calls.map(([notice]) => renderedMessageText(notice.title))).toContain(
          'A skill named drafted already exists here',
        ),
      );
      expect(writes).toEqual([expect.objectContaining({ createOnly: true, body: '' })]);
      expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('drafted');
      expect(opened).toEqual([]);
    });

    test('a global skill opens over HTTP', async () => {
      await renderDock();
      await waitFor(() => expect(tree?.paths).toContain('Global/notes/SKILL.md'));
      opened.length = 0;
      act(() => tree?.onSelectionChange(['Global/notes/SKILL.md']));
      expect(opened.at(-1)).toMatchObject({
        kind: 'skill-file',
        scope: 'global',
        name: 'notes',
        path: 'SKILL.md',
      });
    });

    test('the second copy of a forked global skill opens as a read-only preview of that copy', async () => {
      const fork = '.codex/skills/shared/SKILL.md';
      endpoint?.answerLocal('device.skills.list', () => ({
        items: [
          deviceSkill('shared', { forks: [{ host: 'codex', path: fork, description: null }] }),
        ],
        etag: null,
        hostAliases: {},
        nextCursor: null,
      }));
      await renderDock();
      await waitFor(() =>
        expect(tree?.paths.filter((p) => p.startsWith('Global/shared'))).toEqual([
          'Global/shared (.agents)/SKILL.md',
          'Global/shared (codex)/SKILL.md',
        ]),
      );

      opened.length = 0;
      act(() => tree?.onSelectionChange(['Global/shared (codex)/SKILL.md']));
      expect(opened).toEqual([
        expect.objectContaining({
          kind: 'skill-preview',
          flavor: 'detected',
          source: fork,
          name: 'shared',
          subtitle: 'codex',
          level: 'global',
        }),
      ]);

      opened.length = 0;
      act(() => tree?.onSelectionChange(['Global/shared (.agents)/SKILL.md']));
      expect(opened).toEqual([
        expect.objectContaining({ kind: 'skill-file', scope: 'global', name: 'shared' }),
      ]);
    });

    if (host === 'sqlite') {
      test('a detected skill opens for editing on the folder host that serves this machine', async () => {
        await renderDock();
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
        opened.length = 0;
        act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
        await waitFor(() =>
          expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: '__extskill__/handy' }),
        );
        expect(requested.some((url) => url.includes('/v1/local/skills/open-external'))).toBe(true);
        expect(opened.some((target) => target.kind === 'skill-preview')).toBe(false);
      });

      test("a detected skill inside the brain opens the brain's own documents", async () => {
        editableDoc = 'tools/handy/SKILL.md';
        await renderDock();
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
        opened.length = 0;

        act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
        await waitFor(() =>
          expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: 'tools/handy/SKILL.md' }),
        );
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/references/notes.md'));
        act(() => tree?.onSelectionChange(['Global/handy/references/notes.md']));
        await waitFor(() =>
          expect(opened.at(-1)).toMatchObject({
            kind: 'doc',
            target: 'tools/handy/references/notes.md',
          }),
        );
      });

      test('a detected skill whose SKILL.md is the brain root opens root-level sub-files', async () => {
        editableDoc = 'SKILL.md';
        await renderDock();
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
        opened.length = 0;

        act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
        await waitFor(() =>
          expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: 'SKILL.md' }),
        );
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/references/notes.md'));
        act(() => tree?.onSelectionChange(['Global/handy/references/notes.md']));
        await waitFor(() =>
          expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: 'references/notes.md' }),
        );
      });

      test('a detected skill the brain excludes opens as a preview and says why', async () => {
        editRefusal =
          "This skill is inside the brain, but the brain's ignore rules leave its SKILL.md out.";
        const notices = vi.spyOn(toast, 'show');
        onTestFinished(() => {
          notices.mockRestore();
          toast.clearAll();
        });
        await renderDock();
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
        opened.length = 0;

        act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
        await waitFor(() =>
          expect(opened.at(-1)).toMatchObject({ kind: 'skill-preview', flavor: 'detected' }),
        );
        expect(opened.some((target) => target.kind === 'doc')).toBe(false);
        expect(notices).toHaveBeenCalledWith(
          expect.objectContaining({ tone: 'info', title: editRefusal }),
        );
      });
    } else {
      test('a detected skill opens as a preview', async () => {
        await renderDock();
        await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
        opened.length = 0;
        act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
        expect(opened.at(-1)).toMatchObject({ kind: 'skill-preview', flavor: 'detected' });
        expect(requested.some((url) => url.includes('/v1/local/skills/open-external'))).toBe(false);
      });
    }

    test('the Global row menu offers an upload', async () => {
      await renderDock();
      expect(screen.queryByRole('menuitem', { name: 'Upload skill' })).not.toBeNull();
    });
  },
);
