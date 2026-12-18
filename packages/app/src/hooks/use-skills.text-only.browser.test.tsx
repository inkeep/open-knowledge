import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import * as api from '@/lib/skills-api';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { useCreateBlankSkill } from './use-create-blank-skill';
import { useOpenSkill } from './use-open-skill';
import { useReconcileSkillTabs } from './use-reconcile-skill-tabs';
import { useSkills } from './use-skills';

const brain = vi.hoisted(() => ({ callBrainSkills: vi.fn() }));

vi.mock('@/lib/brain-api-fetch', () => ({
  callBrainSkills: brain.callBrainSkills,
}));

const openTarget = vi.fn();
const closeDocument = vi.fn();
let openTabs: string[] = [];
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    openTarget,
    closeDocument,
    openTabs,
    activePath: null,
    collabUrl: null,
  }),
}));

interface Entry {
  name: string;
  scope: 'project';
  path: string;
  installed: true;
  hosts: string[];
  hubOffered: true;
}

const entry = (name: string, hosts: string[] = ['claude']): Entry => ({
  name,
  scope: 'project',
  path: `.claude/skills/${name}/SKILL.md`,
  installed: true,
  hosts,
  hubOffered: true,
});

let listed: Entry[] = [];
let listStatus = 200;
interface BrainRequest {
  operation: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

const requests: BrainRequest[] = [];

function brainServer() {
  brain.callBrainSkills.mockImplementation(
    async (operation: string, { query, body }: Omit<BrainRequest, 'operation'> = {}) => {
      requests.push({ operation, query, body });
      if (operation === 'list') {
        if (listStatus !== 200)
          return Response.json(
            { type: 'about:blank', title: 'Feature disabled', status: listStatus },
            { status: listStatus },
          );
        return Response.json({ skills: listed, truncated: false });
      }
      if (operation === 'replace' && body !== undefined) {
        listed = [...listed, entry(String(body.name))];
        return Response.json({
          warnings: [],
          path: `.claude/skills/${body.name}/SKILL.md`,
        });
      }
      if (operation === 'moveToAgents' && body !== undefined) {
        listed = listed.map((e) =>
          e.name === body.name ? { ...e, hosts: body.targets as string[] } : e,
        );
        return Response.json({ hosts: body.targets, scripts: false, warnings: [] });
      }
      if (operation === 'delete') {
        const name = query?.name;
        listed = listed.filter((e) => e.name !== name);
        return Response.json({ existed: true, path: `.claude/skills/${name}`, warnings: [] });
      }
      if (operation === 'import' && body !== undefined) {
        listed = [...listed, entry(String(body.skill))];
        return Response.json({
          name: body.skill,
          scope: 'project',
          path: `.claude/skills/${body.skill}/SKILL.md`,
          hosts: ['claude'],
          warnings: [],
        });
      }
      return new Response(null, { status: 404 });
    },
  );
}

function Probe() {
  const state = useSkills();
  return (
    <div data-testid="skills">
      {state.status === 'ready'
        ? `ready:${state.data.map((s) => `${s.name}@${s.hosts.join('+')}`).join(',')}`
        : state.status === 'error'
          ? `error:${state.message}`
          : state.status}
    </div>
  );
}

const shown = () => screen.getByTestId('skills').textContent;

describe('Skills Studio data on the text-only runtime', () => {
  beforeEach(() => {
    switchBrainScope(getBrainScope());
    setBrainRuntime(true);
    listed = [entry('pdf')];
    listStatus = 200;
    requests.length = 0;
    openTarget.mockClear();
    closeDocument.mockClear();
    openTabs = [];
    brainServer();
  });

  afterEach(() => {
    cleanup();
    setBrainRuntime(false);
    switchBrainScope(getBrainScope());
    brain.callBrainSkills.mockReset();
  });

  test('the skills list loads from the project server instead of staying switched off', async () => {
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));
    expect(requests.filter((r) => r.operation === 'list')).toHaveLength(1);
  });

  test('a server without skill routes (501) reads as no skills, not as a broken response', async () => {
    listStatus = 501;
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()).toBe('ready:'));
  });

  test('a server error other than 501 still surfaces as an error', async () => {
    listStatus = 500;
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()?.startsWith('error:')).toBe(true));
  });

  test('New skill updates the project, opens its SKILL.md as a project document, and the list refreshes', async () => {
    let create: ReturnType<typeof useCreateBlankSkill>['createBlank'] | undefined;
    function Creator() {
      create = useCreateBlankSkill().createBlank;
      return null;
    }
    renderWithI18n(
      <>
        <Probe />
        <Creator />
      </>,
    );
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));
    await act(async () => {
      await create?.('project', { name: 'notes', description: 'Take notes.' });
    });
    expect(requests.find((r) => r.operation === 'replace')).toEqual({
      operation: 'replace',
      body: {
        scope: 'project',
        name: 'notes',
        createOnly: true,
        frontmatter: { name: 'notes', description: 'Take notes.' },
        body: '',
      },
    });
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude,notes@claude'));
    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'doc',
        target: '.claude/skills/notes/SKILL.md',
        documentPath: '.claude/skills/notes/SKILL.md',
        view: 'studio',
      },
      { disposition: 'permanent' },
    );
  });

  test('opening a listed skill opens its SKILL.md as an ordinary project document, where version history lives', async () => {
    let open: ReturnType<typeof useOpenSkill> | undefined;
    function Opener() {
      open = useOpenSkill();
      return null;
    }
    renderWithI18n(
      <>
        <Probe />
        <Opener />
      </>,
    );
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));
    act(() => open?.('project', 'pdf', { path: '.claude/skills/pdf/SKILL.md' }));
    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'doc',
        target: '.claude/skills/pdf/SKILL.md',
        documentPath: '.claude/skills/pdf/SKILL.md',
        view: 'studio',
      },
      { disposition: 'permanent' },
    );
  });

  test('an open tab for a skill deleted elsewhere is closed once the list no longer has it', async () => {
    openTabs = ['.claude/skills/pdf/SKILL.md', '.claude/skills/gone/SKILL.md'];
    function Reconciler() {
      useReconcileSkillTabs();
      return null;
    }
    renderWithI18n(<Reconciler />);
    await waitFor(() => expect(closeDocument).toHaveBeenCalledWith('.claude/skills/gone/SKILL.md'));
    expect(closeDocument).not.toHaveBeenCalledWith('.claude/skills/pdf/SKILL.md');
  });

  test('install as copy, import and delete call the project-server routes and the list follows each write', async () => {
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));

    await act(async () => {
      expect(
        (
          await api.installSkill({
            scope: 'project',
            name: 'pdf',
            targets: ['claude', 'cursor', 'agents'],
          })
        ).ok,
      ).toBe(true);
    });
    expect(requests.find((request) => request.operation === 'moveToAgents')).toMatchObject({
      operation: 'moveToAgents',
      body: { scope: 'project', name: 'pdf', targets: ['claude', 'cursor', 'agents'] },
    });
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude+cursor+agents'));

    await act(async () => {
      expect(
        (await api.importSkill({ source: 'acme/skills', skill: 'lint', scope: 'project' })).ok,
      ).toBe(true);
    });
    expect(requests.find((r) => r.operation === 'import')).toMatchObject({
      body: { source: 'acme/skills', skill: 'lint', scope: 'project' },
    });
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude+cursor+agents,lint@claude'));

    await act(async () => {
      expect((await api.deleteSkill('project', 'pdf', {})).ok).toBe(true);
    });
    expect(requests.find((r) => r.operation === 'delete')?.query).toEqual({
      name: 'pdf',
      scope: 'project',
    });
    await waitFor(() => expect(shown()).toBe('ready:lint@claude'));
  });
});
