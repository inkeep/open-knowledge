import { UNREADABLE_WARNINGS_TEXT } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { isNoticeActive, toast, toastId } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { serveDeviceSkills } from './device-skills.test-helper';
import { subscribeToSkillsChanged } from './documents-events';
import { setBrainRuntime } from './runtime-profile';
import { setServerSkillMoves } from './server-skill-moves';
import {
  deleteSkill,
  installSkill,
  listDetectedSkills,
  moveSkillScope,
  skillMoveRetainedBatchToast,
  skillMoveRetainedCopyToast,
} from './skills-api';

vi.mock('@/lib/toast', { spy: true });

const originalFetch = globalThis.fetch;

const REFUSALS = {
  400: { code: 'BAD_REQUEST', status: 400 },
  409: { code: 'DOCUMENT_ALREADY_EXISTS', status: 409 },
  500: { code: 'STORAGE_ERROR', status: 503 },
} as const;

function moveRefusal(
  kind: keyof typeof REFUSALS,
  message: string,
  data: Record<string, unknown>,
): Response {
  const { code, status } = REFUSALS[kind];
  return new Response(JSON.stringify({ code, message, data: { droppedLocations: [], ...data } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function countSkillsChanged(): { count: () => number; stop: () => void } {
  let seen = 0;
  const stop = subscribeToSkillsChanged(() => {
    seen += 1;
  });
  return { count: () => seen, stop };
}

function onFolderHostThatServesMoves(): ReturnType<typeof serveDeviceSkills> {
  setBrainRuntime(true);
  setServerSkillMoves(true);
  return serveDeviceSkills();
}

function offFolderHost(): void {
  setServerSkillMoves(false);
  setBrainRuntime(false);
}

describe('moveSkillScope transport', () => {
  beforeEach(onFolderHostThatServesMoves);

  afterEach(() => {
    globalThis.fetch = originalFetch;
    offFolderHost();
  });

  test('carries droppedLocations from a successful move back to the caller', async () => {
    const send = vi.fn<typeof fetch>();
    globalThis.fetch = send;
    send.mockResolvedValue(
      new Response(
        JSON.stringify({
          path: '.openknowledge/skills/example',
          droppedLocations: ['agents', '.team/skills'],
          warnings: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const changed = countSkillsChanged();

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });
    changed.stop();

    expect(result).toEqual({
      ok: true,
      scope: 'global',
      path: '.openknowledge/skills/example',
      droppedLocations: ['agents', '.team/skills'],
    });
    expect(changed.count()).toBe(1);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe('/v1/local/skills/move-scope');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'example',
      fromScope: 'brain',
      toScope: 'global',
    });
  });

  test("carries the move's warnings back to the caller, marks a list it cannot read, and leaves them out when there are none", async () => {
    const send = vi.fn<typeof fetch>();
    globalThis.fetch = send;
    send.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          path: null,
          droppedLocations: [],
          warnings: [
            {
              code: 'incomplete',
              detail: 'cursor already holds a different "example" skill; it was left alone.',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    send.mockResolvedValueOnce(
      new Response(JSON.stringify({ path: null, droppedLocations: [], warnings: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const warned = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });
    const quiet = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });

    expect(warned).toEqual({
      ok: true,
      scope: 'global',
      droppedLocations: [],
      warnings: ['cursor already holds a different "example" skill; it was left alone.'],
    });
    expect(quiet).toEqual({ ok: true, scope: 'global', droppedLocations: [] });

    send.mockResolvedValueOnce(
      new Response(JSON.stringify({ path: null, droppedLocations: [], warnings: 'disk full' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    expect(
      await moveSkillScope({ name: 'example', fromScope: 'project', toScope: 'global' }),
    ).toEqual({
      ok: true,
      scope: 'global',
      droppedLocations: [],
      warnings: [UNREADABLE_WARNINGS_TEXT],
    });
  });

  test('a store-backed host that serves the move sends it to the server in one request', async () => {
    const send = vi.fn<typeof fetch>();
    globalThis.fetch = send;
    send.mockResolvedValue(
      new Response(
        JSON.stringify({ path: '.agents/skills/example', droppedLocations: [], warnings: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    setBrainRuntime(true);
    setServerSkillMoves(true);
    try {
      const result = await moveSkillScope({
        name: 'example',
        fromScope: 'global',
        toScope: 'project',
      });

      expect(result).toEqual({
        ok: true,
        scope: 'project',
        path: '.agents/skills/example',
        droppedLocations: [],
      });
      expect(send).toHaveBeenCalledTimes(1);
      const [url, init] = send.mock.calls[0] ?? [];
      expect(new URL(String(url)).pathname).toBe('/v1/local/skills/move-scope');
      expect(JSON.parse(String(init?.body))).toEqual({
        name: 'example',
        fromScope: 'global',
        toScope: 'brain',
      });
    } finally {
      setServerSkillMoves(false);
      setBrainRuntime(false);
    }
  });

  test('a failed move shows the refusal detail beside its title', async () => {
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        moveRefusal(
          400,
          'Failed to move skill across scopes. Move it under its current name, then rename it.',
          { moveState: 'nothing_written' },
        ),
      );
    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'global',
      toScope: 'project',
    });
    expect(result).toMatchObject({
      ok: false,
      error: 'Failed to move skill across scopes. Move it under its current name, then rename it.',
      outcome: { kind: 'coherent', moveState: 'nothing_written' },
    });
  });

  test('a failed move whose detail is a code shows its title alone', async () => {
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(
      moveRefusal(400, 'The source and destination resolve to the same skill directory.', {
        moveState: 'nothing_written',
        detail: 'SAME_STORAGE',
      }),
    );
    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });
    expect(result).toMatchObject({
      ok: false,
      error: 'The source and destination resolve to the same skill directory.',
      outcome: { kind: 'coherent', moveState: 'nothing_written' },
    });
  });

  test('defaults droppedLocations to an empty list when the body omits or malforms it', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ path: null, droppedLocations: ['agents', 7, null] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });

    expect(result).toEqual({ ok: true, scope: 'global', droppedLocations: ['agents'] });
  });

  test('carries moveState alongside the message when the move fails', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      moveRefusal(500, 'The destination copy could not be read back.', {
        moveState: 'destination_unreadable',
      }),
    );
    const changed = countSkillsChanged();

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });
    changed.stop();

    expect(result).toEqual({
      ok: false,
      error: 'The destination copy could not be read back.',
      outcome: { kind: 'coherent', moveState: 'destination_unreadable' },
      droppedLocations: [],
    });
    expect(changed.count()).toBe(1);
  });

  test('omits moveState when the failure body carries a code outside the advertised set', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(moveRefusal(500, 'Move failed.', { moveState: 'some-future-state' }));

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });

    expect(result).toEqual({
      ok: false,
      error: 'Move failed.',
      outcome: { kind: 'unverified' },
      droppedLocations: [],
    });
    expect(result).not.toHaveProperty('outcome.moveState');
  });

  test('carries sourceState alongside moveState when the server reports the source verdict', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      moveRefusal(500, 'Failed to move skill (source removal failed).', {
        moveState: 'destination_retained',
        sourceState: 'intact',
      }),
    );

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });

    expect(result).toEqual({
      ok: false,
      error: 'Failed to move skill (source removal failed).',
      outcome: { kind: 'coherent', moveState: 'destination_retained', sourceState: 'intact' },
      droppedLocations: [],
    });
  });

  test('carries retentionLedger alongside moveState when the destination occupant is unverifiable', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      moveRefusal(409, 'A brain skill named "example" already exists.', {
        moveState: 'nothing_written',
        retentionLedger: 'occupant_unverifiable',
      }),
    );

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'global',
      toScope: 'project',
    });

    expect(result).toEqual({
      ok: false,
      error: 'A brain skill named "example" already exists.',
      outcome: {
        kind: 'coherent',
        moveState: 'nothing_written',
        retentionLedger: 'occupant_unverifiable',
      },
      droppedLocations: [],
    });
  });

  test('omits retentionLedger when the failure body carries a code outside the advertised set', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      moveRefusal(409, 'Move failed.', {
        moveState: 'nothing_written',
        retentionLedger: 'occupant-probably-fine',
      }),
    );

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'global',
      toScope: 'project',
    });

    expect(result).not.toHaveProperty('outcome.retentionLedger');
  });

  test('omits sourceState when the failure body carries a verdict outside the advertised set', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      moveRefusal(500, 'Move failed.', {
        moveState: 'destination_retained',
        sourceState: 'probably-fine',
      }),
    );

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });

    expect(result).not.toHaveProperty('outcome.sourceState');
  });

  test('carries droppedLocations from a failed move back to the caller', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      moveRefusal(500, 'The source could not be removed.', {
        moveState: 'destination_retained',
        droppedLocations: ['lm-studio', 9],
      }),
    );

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });

    expect(result).toEqual({
      ok: false,
      error: 'The source could not be removed.',
      outcome: { kind: 'unverified', moveState: 'destination_retained' },
      droppedLocations: ['lm-studio'],
    });
  });

  test('refreshes the skills list when the response is lost in transport', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network down'));
    const changed = countSkillsChanged();

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'project',
      toScope: 'global',
    });
    changed.stop();

    expect(result).toEqual({
      ok: false,
      error: 'network down',
      outcome: { kind: 'coherent' },
      droppedLocations: [],
    });
    expect(changed.count()).toBe(1);
  });

  test('does not refresh when the source and destination scopes match and no request is sent', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    const changed = countSkillsChanged();

    const result = await moveSkillScope({
      name: 'example',
      fromScope: 'global',
      toScope: 'global',
    });
    changed.stop();

    expect(result).toEqual({ ok: true, scope: 'global', droppedLocations: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(changed.count()).toBe(0);
  });
});

describe('listDetectedSkills on a folder brain', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    offFolderHost();
  });

  test("lists the brain's detected skills from the local route ahead of the machine's", async () => {
    const machine = {
      name: 'handy',
      description: '',
      files: { skillMd: '/home/.claude/skills/handy/SKILL.md', scripts: [], references: [] },
      sourceHarness: 'claude',
      sourceHarnesses: ['claude'],
      home: '/home/.claude/skills/handy',
      provenance: { scope: 'user' },
      inert: { commands: false, hooks: false, mcp: false },
    };
    const endpoint = onFolderHostThatServesMoves();
    endpoint.answerLocal('device.skills.detected.list', () => ({
      items: [
        {
          name: 'handy',
          description: null,
          path: '/home/.claude/skills/handy',
          hosts: ['claude'],
          filePaths: ['SKILL.md'],
          plugin: null,
          outsideBrain: true,
        },
      ],
      nextCursor: null,
    }));
    setServerSkillMoves(false);
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        location.href,
      );
      requested.push(pathname);
      return Response.json({
        items: [
          {
            name: 'frontend-design',
            description: null,
            path: '/plugins/acme/skills/frontend-design',
            hosts: ['claude', 'codex'],
            filePaths: ['SKILL.md'],
            plugin: {
              name: 'acme',
              marketplace: 'acme-market',
              provider: 'claude',
              url: null,
            },
            outsideBrain: true,
          },
        ],
      });
    }) as typeof fetch;

    expect(await listDetectedSkills()).toEqual({
      ok: true,
      packs: [],
      skills: [
        {
          name: 'frontend-design',
          description: '',
          files: {
            skillMd: '/plugins/acme/skills/frontend-design/SKILL.md',
            scripts: [],
            references: [],
          },
          sourceHarness: 'claude',
          sourceHarnesses: ['claude', 'codex'],
          home: '/plugins/acme/skills/frontend-design',
          provenance: {
            scope: 'project',
            plugin: 'acme',
            marketplace: 'acme-market',
            pluginProvider: 'claude',
          },
          inert: { commands: false, hooks: false, mcp: false },
          outsideProject: true,
        },
        machine,
      ],
    });
    expect(requested).toEqual(['/v1/local/skills/detected']);
    expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      'GET /v1/local/device/skills/detected',
    ]);
  });
});

describe('skillMoveRetainedCopyToast', () => {
  const base = { name: 'example', toScope: 'project' as const };

  test.for(['unreadable', 'occupant_unverifiable'] as const)(
    'warns to compare before deleting when the server reports retentionLedger %s',
    (retentionLedger) => {
      const options = skillMoveRetainedCopyToast({
        outcome: { kind: 'coherent', moveState: 'nothing_written', retentionLedger },
        ...base,
      });

      expect({ ...options, description: renderedMessageText(options?.description) }).toEqual({
        description:
          "Something named example is already in Brain, and the server couldn't confirm what it is. An earlier failed move may have kept it there on purpose: compare it with the original before you delete or replace it.",
        id: toastId('skill-move-retained:project:example'),
        lifetime: { kind: 'until-closed' },
      });
    },
  );

  test('stays silent for a nothing-written move the server could fully account for', () => {
    expect(
      skillMoveRetainedCopyToast({
        outcome: { kind: 'coherent', moveState: 'nothing_written' },
        ...base,
      }),
    ).toBeUndefined();
  });

  test('offers removal only when the server verified the source intact', () => {
    expect(
      renderedMessageText(
        skillMoveRetainedCopyToast({
          outcome: { kind: 'coherent', moveState: 'destination_retained', sourceState: 'intact' },
          ...base,
        })?.description,
      ),
    ).toContain('redundant duplicate');
  });

  test('an unverified report never offers removal, even when it claims an intact source', () => {
    const description = skillMoveRetainedCopyToast({
      outcome: { kind: 'unverified', moveState: 'destination_retained', sourceState: 'intact' },
      ...base,
    })?.description;

    expect(renderedMessageText(description)).toContain("Don't delete anything");
    expect(renderedMessageText(description)).not.toContain('redundant duplicate');
  });

  test('a retained destination with no source verdict stays cautionary', () => {
    const description = skillMoveRetainedCopyToast({
      outcome: { kind: 'unverified', moveState: 'destination_retained_blocking' },
      ...base,
    })?.description;

    expect(renderedMessageText(description)).toContain("Don't delete anything");
    expect(renderedMessageText(description)).not.toContain('redundant duplicate');
  });

  test('a completely unknown peer outcome remains cautionary', () => {
    const options = skillMoveRetainedCopyToast({ outcome: { kind: 'unverified' }, ...base });

    expect(renderedMessageText(options?.description)).toContain('A copy may remain');
    expect(renderedMessageText(options?.description)).toContain("Don't delete anything");
    expect(options?.lifetime).toEqual({ kind: 'until-closed' });
    expect(renderedMessageText(options?.description)).not.toContain(
      'original was verified unchanged',
    );
  });

  test('gives each skill in a bulk move its own toast id so warnings do not collapse', () => {
    const ids = ['alpha', 'beta', 'gamma', 'delta'].map(
      (name) =>
        skillMoveRetainedCopyToast({
          outcome: {
            kind: 'coherent',
            moveState: 'nothing_written',
            retentionLedger: 'occupant_unverifiable',
          },
          ...base,
          name,
        })?.id,
    );

    expect(ids).toEqual([
      toastId('skill-move-retained:project:alpha'),
      toastId('skill-move-retained:project:beta'),
      toastId('skill-move-retained:project:gamma'),
      toastId('skill-move-retained:project:delta'),
    ]);
  });
});

describe('skillMoveRetainedBatchToast', () => {
  const base = { toScope: 'project' as const };
  const retainedIntact = {
    kind: 'coherent',
    moveState: 'destination_retained',
    sourceState: 'intact',
  } as const;
  const retainedLossy = {
    kind: 'coherent',
    moveState: 'destination_retained',
    sourceState: 'lossy',
  } as const;
  const ordinary = { kind: 'coherent', moveState: 'destination_removed' } as const;

  test('one summary names every retained skill in a batch that also had a success', () => {
    const summary = skillMoveRetainedBatchToast({
      failures: [
        { name: 'alpha', outcome: retainedIntact },
        { name: 'beta', outcome: retainedLossy },
        { name: 'gamma', outcome: ordinary },
      ],
      moved: 1,
      total: 4,
      ...base,
    });

    expect(renderedMessageText(summary?.description)).toContain('alpha');
    expect(renderedMessageText(summary?.description)).toContain('beta');
    expect(renderedMessageText(summary?.description)).not.toContain('gamma');
    expect(renderedMessageText(summary?.description)).toContain('Brain');
    expect(renderedMessageText(summary?.title)).toBe('Moved 1 of 4 skills to Brain');
    expect(summary?.lifetime).toEqual({ kind: 'until-closed' });
    expect(summary?.id).toBe(toastId('skill-move-retained-batch:project'));
  });

  test('a batch holding one uncertain member never advises removing any copy', () => {
    const summary = skillMoveRetainedBatchToast({
      failures: [
        { name: 'alpha', outcome: retainedIntact },
        { name: 'beta', outcome: retainedLossy },
      ],
      moved: 0,
      total: 2,
      ...base,
    });

    expect(renderedMessageText(summary?.description)).toContain("Don't delete anything there");
    expect(renderedMessageText(summary?.description)).not.toContain('remove those copies');
  });

  test('a batch whose retained copies are all redundant says they can be removed', () => {
    const summary = skillMoveRetainedBatchToast({
      failures: [{ name: 'alpha', outcome: retainedIntact }],
      moved: 2,
      total: 3,
      ...base,
    });

    expect(renderedMessageText(summary?.description)).toContain('remove those copies');
  });

  test('stays silent when nothing was retained, so the batch keeps its plain success', () => {
    expect(
      skillMoveRetainedBatchToast({
        failures: [{ name: 'gamma', outcome: ordinary }],
        moved: 2,
        total: 3,
        ...base,
      }),
    ).toBeUndefined();
  });

  test('caps the names so a large multi-select cannot grow the summary without bound', () => {
    const summary = skillMoveRetainedBatchToast({
      failures: ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((name) => ({
        name,
        outcome: retainedIntact,
      })),
      moved: 0,
      total: 5,
      ...base,
    });

    expect(renderedMessageText(summary?.description)).toContain('alpha, beta, gamma and 2 more');
    expect(renderedMessageText(summary?.description)).not.toContain('delta');
    expect(renderedMessageText(summary?.description)).not.toContain('epsilon');
  });
});

describe('the retained batch summary drains through the per-skill success chokepoints', () => {
  const retainedIntact = {
    kind: 'coherent',
    moveState: 'destination_retained',
    sourceState: 'intact',
  } as const;

  beforeEach(onFolderHostThatServesMoves);

  afterEach(() => {
    cleanup();
    toast.clearAll();
    globalThis.fetch = originalFetch;
    offFolderHost();
  });

  const folderLookup = (url: unknown) =>
    String(url).includes('/folders/lookup')
      ? Response.json({ kind: 'folder', id: 'fld_alpha', path: '.agents/skills/alpha' })
      : undefined;

  function respondOk(body: object): void {
    globalThis.fetch = vi.fn(
      async (url: unknown) =>
        folderLookup(url) ??
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
  }

  function summarize(toScope: 'project' | 'global', names: readonly string[]): void {
    const summary = skillMoveRetainedBatchToast({
      failures: names.map((name) => ({ name, outcome: retainedIntact })),
      moved: 0,
      total: names.length,
      toScope,
    });
    if (!summary) throw new Error('Expected a retained warning');
    toast.show(summary);
  }

  function dismissed(): string[] {
    return vi.mocked(toast.clear).mock.calls.map((call) => String(call[0]));
  }

  test('a retry that succeeds one at a time holds the summary until the last name resolves', async () => {
    renderWithI18n(createElement(BaseToaster));
    summarize('global', ['alpha', 'beta']);
    const warning = page.getByRole('dialog', { name: 'Moved 0 of 2 skills to Global' });
    await expect.element(warning).toHaveAccessibleDescription(/for: alpha, beta\./);
    respondOk({ path: null, droppedLocations: [], warnings: [] });
    vi.mocked(toast.clear).mockClear();

    await moveSkillScope({ name: 'alpha', fromScope: 'project', toScope: 'global' });

    expect(dismissed()).toEqual([toastId('skill-move-retained:global:alpha')]);
    await expect.element(warning).toHaveAccessibleDescription(/for: beta\. Each original/);

    await moveSkillScope({ name: 'beta', fromScope: 'project', toScope: 'global' });

    expect(dismissed()).toContain(toastId('skill-move-retained-batch:global'));
    await expect.element(warning).not.toBeInTheDocument();
  });

  test('deleting the retained copy resolves that name for the summary as well', async () => {
    renderWithI18n(createElement(BaseToaster));
    const summary = skillMoveRetainedBatchToast({
      failures: [
        { name: 'alpha', outcome: { ...retainedIntact, sourceState: 'lossy' } },
        { name: 'alpha', outcome: retainedIntact },
        { name: 'beta', outcome: retainedIntact },
      ],
      moved: 0,
      total: 3,
      toScope: 'project',
    });
    if (!summary) throw new Error('Expected a retained warning');
    toast.show(summary);
    const warning = page.getByRole('dialog', { name: 'Moved 0 of 3 skills to Brain' });
    await expect.element(warning).toBeVisible();
    expect(warning.element()).toHaveAccessibleDescription(/for: alpha, beta\. Don't delete/);
    respondOk({ existed: true, warnings: [] });
    vi.mocked(toast.clear).mockClear();

    await deleteSkill('project', 'alpha', { path: '.agents/skills/alpha/SKILL.md' });

    expect(dismissed()).not.toContain(toastId('skill-move-retained-batch:project'));
    await expect.element(warning).toHaveAccessibleDescription(/for: beta\. Each original/);

    await deleteSkill('project', 'beta', { path: '.agents/skills/beta/SKILL.md' });

    expect(dismissed()).toContain(toastId('skill-move-retained-batch:project'));
  });

  test('resolving one destination after the warning was closed leaves it closed', async () => {
    renderWithI18n(createElement(BaseToaster));
    summarize('global', ['alpha', 'beta']);
    const warning = page.getByRole('dialog', { name: 'Moved 0 of 2 skills to Global' });
    await warning.getByRole('button', { name: 'Close toast' }).click();
    await expect.element(warning).not.toBeInTheDocument();
    respondOk({ path: null, droppedLocations: [], warnings: [] });

    await moveSkillScope({ name: 'alpha', fromScope: 'project', toScope: 'global' });

    expect(isNoticeActive(toastId('skill-move-retained-batch:global'))).toBe(false);
  });

  test('a host-qualified delete resolves nothing, so the summary stays up', async () => {
    summarize('project', ['alpha']);
    globalThis.fetch = vi.fn(
      async (url: unknown, init?: RequestInit) =>
        folderLookup(url) ??
        Response.json(
          init?.method === 'DELETE'
            ? { existed: true, warnings: [] }
            : { path: '.claude/skills/alpha/SKILL.md', forks: [] },
        ),
    );
    vi.mocked(toast.clear).mockClear();

    expect(await deleteSkill('project', 'alpha', { host: 'claude' })).toMatchObject({ ok: true });

    expect(dismissed()).toEqual([]);
  });

  test('a name outside the summary never drains it', async () => {
    summarize('global', ['alpha']);
    respondOk({ path: null, droppedLocations: [], warnings: [] });
    vi.mocked(toast.clear).mockClear();

    await moveSkillScope({ name: 'unrelated', fromScope: 'project', toScope: 'global' });

    expect(dismissed()).toEqual([toastId('skill-move-retained:global:unrelated')]);
  });
});

describe('a brain skill move refused for a link', () => {
  beforeEach(onFolderHostThatServesMoves);

  afterEach(() => {
    globalThis.fetch = originalFetch;
    offFolderHost();
  });

  test.each([
    ['symlink-loop', 'That link would loop back on itself.'],
    ['path-escape', 'A link can only point to something inside this brain.'],
  ])('a %s refusal says what is wrong with the link', async (name, error) => {
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          code: name === 'path-escape' ? 'PATH_ESCAPE' : 'BAD_REQUEST',
          message: '.claude/skills/alpha could not become a link.',
          data: name === 'path-escape' ? undefined : { type: `urn:openknowledge:error:${name}` },
        },
        { status: 400 },
      ),
    );

    expect(await installSkill({ scope: 'project', name: 'alpha', source: 'agents' })).toMatchObject(
      {
        ok: false,
        error,
      },
    );
  });

  test('a move refused because the name is taken keeps the server message about where the other copy is', async () => {
    const message =
      '.agents/skills/alpha already holds something else named alpha, so the skill was not moved.';
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ code: 'DOCUMENT_ALREADY_EXISTS', message, data: {} }, { status: 409 }),
      );

    expect(await installSkill({ scope: 'project', name: 'alpha', source: 'agents' })).toMatchObject(
      { ok: false, error: message, reason: 'name-taken' },
    );
  });
});
