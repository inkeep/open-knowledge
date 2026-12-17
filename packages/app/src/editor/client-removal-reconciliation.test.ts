import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { locateServedSkillPath } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { assert, describe, expect, test, vi } from 'vitest';
import { computeSkillTabReconcile } from '@/hooks/use-reconcile-skill-tabs';
import {
  beginSkillRelocation,
  beginSkillWrite,
  endSkillRelocation,
  endSkillWrite,
  isSkillRelocating,
  isSkillWritePending,
} from '@/lib/documents-events';
import { moveSkillToAgents } from '@/lib/skill-move-to-agents';
import { installSkill } from '@/lib/skills-api';
import {
  type ClientRemovalReconciliationPorts,
  createClientRemovalReconciler,
} from './client-removal-reconciliation';

const pendingListWaits = vi.hoisted(
  () => [] as Array<{ matches: (skills: readonly unknown[]) => boolean; resolve: () => void }>,
);

vi.mock('@/hooks/use-skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-skills')>()),
  whenSkillsListShows: (matches: (skills: readonly unknown[]) => boolean) =>
    new Promise<void>((resolve) => pendingListWaits.push({ matches, resolve })),
}));
vi.mock('@/lib/skills-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skills-api')>()),
  installSkill: vi.fn(),
}));
vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  takeBrainRequestScope: () => ({ signal: new AbortController().signal }),
}));
vi.stubGlobal('window', new EventTarget());

function showSkillsList(skills: readonly SkillsListEntry[]) {
  for (const wait of pendingListWaits.splice(0))
    if (wait.matches(skills)) wait.resolve();
    else pendingListWaits.push(wait);
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createPorts(
  options: {
    activePoolPath?: string | null;
    pooledPaths?: readonly string[];
    deferredClears?: boolean;
    remapActiveTarget?: boolean;
    clearRejects?: boolean;
    deletedStateHandled?: boolean;
    pendingSkillWrite?: string;
    skillMarks?: 'module';
    currentTabMountKeys?: Readonly<Record<string, string>>;
  } = {},
) {
  const log: string[] = [];
  const clearReasons: string[] = [];
  let activePoolPath = options.activePoolPath ?? null;
  const clearDeferred = new Map<string, PromiseWithResolvers<void>>();
  const focusOperations: string[] = [];
  let nextFocusGeneration = 0;
  const ports: ClientRemovalReconciliationPorts = {
    beginAuthRenameFocus: (from, to) => {
      focusOperations.push(`begin:${from}>${to}`);
      return ++nextFocusGeneration;
    },
    cancelRenameFocus: (generation) =>
      focusOperations.push(generation === undefined ? 'cancel' : `cancel:${generation}`),
    captureRenameSnapshots: (renamed) =>
      log.push(`capture:${renamed.map((entry) => `${entry.fromPath}>${entry.toPath}`).join(',')}`),
    getActivePoolPath: () => activePoolPath,
    hasPooledDocument: (documentPath) => (options.pooledPaths ?? []).includes(documentPath),
    closeAndClear: (documentPath, reason) => {
      log.push(`clear:start:${documentPath}`);
      if (reason !== undefined) clearReasons.push(`${documentPath}:${reason}`);
      if (options.clearRejects) return Promise.reject(new Error('clear failed'));
      if (!options.deferredClears) {
        if (activePoolPath === documentPath) activePoolPath = null;
        log.push(`clear:end:${documentPath}`);
        return Promise.resolve();
      }
      const pending = Promise.withResolvers<void>();
      clearDeferred.set(documentPath, pending);
      pending.promise.then(() => {
        if (activePoolPath === documentPath) activePoolPath = null;
        log.push(`clear:end:${documentPath}`);
      });
      return pending.promise;
    },
    renamePendingDraft: async (fromDocumentPath, toDocumentPath, retarget) => {
      log.push(`draft-copy:${fromDocumentPath}>${toDocumentPath}`);
      retarget();
      log.push(`draft-clear:${fromDocumentPath}`);
    },
    discardPendingDraft: async (documentPath) => {
      log.push(`draft-discard:${documentPath}`);
    },
    openAndActivate: (documentPath) => {
      activePoolPath = documentPath;
      log.push(`open:${documentPath}`);
    },
    remapTabs: ({ renamed }) =>
      log.push(`remap:${renamed.map((entry) => `${entry.fromPath}>${entry.toPath}`).join(',')}`),
    closeTabs: (tabIds) => log.push(`close-tabs:${tabIds.join(',')}`),
    currentTabMountKey: (tabId) => options.currentTabMountKeys?.[tabId],
    removeDocumentTab: (documentPath) => log.push(`remove-tab:${documentPath}`),
    isSkillRelocating:
      options.skillMarks === 'module'
        ? isSkillRelocating
        : (scope, name) => `${scope}/${name}` === options.pendingSkillWrite,
    remapActiveTargetForRename: (fromDocumentPath, toDocumentPath) => {
      log.push(`remap-target:${fromDocumentPath}>${toDocumentPath}`);
      return options.remapActiveTarget ?? false;
    },
    clearActiveTargetForRemoval: (documentPath) => log.push(`clear-target:${documentPath}`),
    navigateToDocument: (documentPath) => log.push(`navigate:${documentPath}`),
    announceFollowedRename: (fromDocumentPath, toDocumentPath) =>
      log.push(`announce:${fromDocumentPath}>${toDocumentPath}`),
    navigateHome: () => log.push('navigate:home'),
    ...(options.deletedStateHandled === undefined
      ? {}
      : {
          showDocumentDeletedState: (documentPath: string) => {
            log.push(`deleted-state:${documentPath}`);
            return options.deletedStateHandled === true;
          },
        }),
  };
  return {
    clearDeferred,
    clearReasons,
    focusOperations,
    log,
    reconciler: createClientRemovalReconciler(ports),
  };
}

describe('ClientRemovalReconciler', () => {
  test('a focused draft deleted in another tab loses its tab and leaves its address', () => {
    const { focusOperations, log, reconciler } = createPorts();

    reconciler.reconcileDraftChangedElsewhere({
      fromDocumentPath: 'untitled',
      toDocumentPath: null,
      wasActive: true,
    });

    expect(focusOperations).toEqual(['cancel']);
    expect(log).toEqual(['remove-tab:untitled', 'clear-target:untitled', 'navigate:home']);
  });

  test('a focused draft renamed in another tab opens and is shown under its new name', () => {
    const { log, reconciler } = createPorts();

    reconciler.reconcileDraftChangedElsewhere({
      fromDocumentPath: 'untitled',
      toDocumentPath: 'ideas',
      wasActive: true,
    });

    expect(log).toEqual([
      'open:ideas',
      'remap:untitled>ideas',
      'remap-target:untitled>ideas',
      'navigate:ideas',
    ]);
  });

  test('a draft kept on this device is renamed through the pool, which is handed the tab remap as its retarget step', async () => {
    const { log, reconciler } = createPorts();

    await reconciler.reconcileLocalDraftRename({ fromPath: 'untitled', toPath: 'ideas' });

    expect(log).toEqual([
      'capture:untitled>ideas',
      'draft-copy:untitled>ideas',
      'remap:untitled>ideas',
      'draft-clear:untitled',
    ]);
  });

  test('a deleted draft kept on this device has its tabs closed before the pool is asked to discard it', async () => {
    const { log, reconciler } = createPorts();

    await reconciler.reconcileLocalDraftDiscard({
      tabIdsToClose: ['doc:untitled'],
      documentPathsToClear: ['untitled'],
    });

    expect(log).toEqual(['close-tabs:doc:untitled', 'draft-discard:untitled']);
  });

  test('captures auth focus ownership before clearing and cancels it on removal', async () => {
    const { focusOperations, reconciler } = createPorts();
    await reconciler.reconcileAuthRename({
      fromDocumentPath: 'old',
      toDocumentPath: 'new',
      announce: true,
    });
    expect(focusOperations).toEqual(['begin:old>new']);
    await reconciler.reconcileAuthRemoval({ documentPath: 'new' });
    expect(focusOperations).toEqual(['begin:old>new', 'cancel']);
  });

  test('failed auth cleanup cancels its focus request and preserves the rejection', async () => {
    const { focusOperations, reconciler } = createPorts({ clearRejects: true });
    await expect(
      reconciler.reconcileAuthRename({
        fromDocumentPath: 'old',
        toDocumentPath: 'new',
        announce: true,
      }),
    ).rejects.toThrow('clear failed');
    expect(focusOperations).toEqual(['begin:old>new', 'cancel:1']);
  });

  test('captures local rename before clears and remaps after every clear settles', async () => {
    const { clearDeferred, log, reconciler } = createPorts({
      pooledPaths: ['to'],
      deferredClears: true,
    });
    const reconcile = reconciler.reconcileLocalRename({
      renamed: [{ fromPath: 'from', toPath: 'to' }],
    });
    expect(log).toEqual(['capture:from>to', 'clear:start:from', 'clear:start:to']);
    clearDeferred.get('from')?.resolve();
    await Promise.resolve();
    expect(log).not.toContain('remap:from>to');
    clearDeferred.get('to')?.resolve();
    await reconcile;
    expect(log).toEqual([
      'capture:from>to',
      'clear:start:from',
      'clear:start:to',
      'clear:end:from',
      'clear:end:to',
      'remap:from>to',
    ]);
  });

  test('clears both local rename ends when the destination is pooled', async () => {
    const { log, reconciler } = createPorts({ activePoolPath: 'from', pooledPaths: ['to'] });
    await reconciler.reconcileLocalRename({ renamed: [{ fromPath: 'from', toPath: 'to' }] });
    expect(log).toEqual([
      'capture:from>to',
      'clear:start:from',
      'clear:end:from',
      'clear:start:to',
      'clear:end:to',
      'remap:from>to',
    ]);
  });

  test('clears only the source when auth already reopened the destination', async () => {
    const { log, reconciler } = createPorts({ activePoolPath: 'to', pooledPaths: ['to'] });
    await reconciler.reconcileLocalRename({ renamed: [{ fromPath: 'from', toPath: 'to' }] });
    expect(log).toEqual(['capture:from>to', 'clear:start:from', 'clear:end:from', 'remap:from>to']);
  });

  test('clears only the source when the local destination was never pooled', async () => {
    const { log, reconciler } = createPorts();
    await reconciler.reconcileLocalRename({ renamed: [{ fromPath: 'from', toPath: 'to' }] });
    expect(log).toEqual(['capture:from>to', 'clear:start:from', 'clear:end:from', 'remap:from>to']);
  });

  test('dedupes multiple local mappings and additional removals', async () => {
    const { log, reconciler } = createPorts({ pooledPaths: ['b', 'c'] });
    await reconciler.reconcileLocalRename({
      renamed: [
        { fromPath: 'a', toPath: 'b' },
        { fromPath: 'b', toPath: 'c' },
      ],
      additionalRemovedPaths: ['a', 'c', 'asset-source'],
    });
    expect(log.filter((entry) => entry.startsWith('clear:start:'))).toEqual([
      'clear:start:a',
      'clear:start:b',
      'clear:start:c',
      'clear:start:asset-source',
    ]);
  });

  test('remaps local rename tabs without provider state', async () => {
    const { log, reconciler } = createPorts();
    await reconciler.reconcileLocalRename({
      renamed: [],
      renamedFolders: [{ fromPath: 'a', toPath: 'b' }],
    });
    expect(log).toEqual(['capture:', 'remap:']);
  });

  test('force-closes local removal tabs after deduped persistence clears', async () => {
    const { log, reconciler } = createPorts();
    await reconciler.reconcileLocalRemoval({
      tabIdsToClose: ['from', 'folder:old'],
      documentPathsToClear: ['from', 'from', 'other'],
    });
    expect(log).toEqual([
      'clear:start:from',
      'clear:end:from',
      'clear:start:other',
      'clear:end:other',
      'close-tabs:from,folder:old',
    ]);
  });

  test('local removal leaves a different item opened at a deleted address during the request', async () => {
    const { log, reconciler } = createPorts({
      currentTabMountKeys: { 'notes/a': 'item-b', 'notes/kept': 'mount-kept' },
    });
    await reconciler.reconcileLocalRemoval({
      tabMountKeys: new Map([
        ['notes/a', 'mount-a'],
        ['notes/kept', 'mount-kept'],
      ]),
      itemKeys: new Map([['notes/a', 'item-a']]),
      tabIdsToClose: ['notes/a', 'notes/kept', 'notes/closed'],
      documentPathsToClear: ['notes/a', 'notes/kept', 'notes/closed'],
    });
    expect(log).toEqual([
      'clear:start:notes/kept',
      'clear:end:notes/kept',
      'clear:start:notes/closed',
      'clear:end:notes/closed',
      'close-tabs:notes/kept,notes/closed',
    ]);
  });

  test('local removal closes the deleted item opened during the request, by key or by address when it has none', async () => {
    const { log, reconciler } = createPorts({
      currentTabMountKeys: { 'notes/a': 'item-a', 'folder:old': 'fresh-mount' },
    });
    await reconciler.reconcileLocalRemoval({
      tabMountKeys: new Map(),
      itemKeys: new Map([['notes/a', 'item-a']]),
      tabIdsToClose: ['notes/a', 'folder:old'],
      documentPathsToClear: ['notes/a'],
    });
    expect(log).toEqual([
      'clear:start:notes/a',
      'clear:end:notes/a',
      'close-tabs:notes/a,folder:old',
    ]);
  });

  test('auth rename snapshots, clears, reopens, remaps, and navigates in order', async () => {
    const { clearDeferred, log, reconciler } = createPorts({
      activePoolPath: 'from',
      deferredClears: true,
      remapActiveTarget: true,
    });
    const reconcile = reconciler.reconcileAuthRename({
      fromDocumentPath: 'from',
      toDocumentPath: 'to',
      announce: true,
    });
    expect(log).toEqual(['capture:from>to', 'clear:start:from', 'clear:start:to']);
    clearDeferred.get('from')?.resolve();
    clearDeferred.get('to')?.resolve();
    await reconcile;
    expect(log.slice(-5)).toEqual([
      'open:to',
      'remap:from>to',
      'remap-target:from>to',
      'navigate:to',
      'announce:from>to',
    ]);
  });

  test('auth rename of an inactive source does not reopen or navigate', async () => {
    const { log, reconciler } = createPorts({ activePoolPath: 'other' });
    await reconciler.reconcileAuthRename({
      fromDocumentPath: 'from',
      toDocumentPath: 'to',
      announce: true,
    });
    expect(log).not.toContain('open:to');
    expect(log).not.toContain('navigate:to');
    expect(log).not.toContain('announce:from>to');
  });

  test('auth rename navigates when only the active target is remapped', async () => {
    const { log, reconciler } = createPorts({
      activePoolPath: 'other',
      remapActiveTarget: true,
    });
    await reconciler.reconcileAuthRename({
      fromDocumentPath: 'from',
      toDocumentPath: 'to',
      announce: true,
    });
    expect(log).not.toContain('open:to');
    expect(log).toContain('remap-target:from>to');
    expect(log).toContain('navigate:to');
    expect(log).toContain('announce:from>to');
  });

  test('a redirect that is not to be announced, such as a link open or a rename this person made, is followed without a notice', async () => {
    const { log, reconciler } = createPorts({ activePoolPath: 'from' });
    await reconciler.reconcileAuthRename({
      fromDocumentPath: 'from',
      toDocumentPath: 'to',
      announce: false,
    });
    expect(log).toContain('navigate:to');
    expect(log).not.toContain('announce:from>to');
  });

  test('auth removal navigates home from the pre-teardown active snapshot', async () => {
    const { log, reconciler } = createPorts({ activePoolPath: 'deleted' });
    await reconciler.reconcileAuthRemoval({ documentPath: 'deleted' });
    expect(log).toEqual([
      'clear:start:deleted',
      'clear:end:deleted',
      'remove-tab:deleted',
      'clear-target:deleted',
      'navigate:home',
    ]);
  });

  test.each(['.agents/skills/multi-a/SKILL.md', '.claude/skills/multi-a/references/guide.md'])(
    'auth removal of the skill bundle page %s during a move of its skill leaves its tab for the skill tab reconciler',
    async (documentPath) => {
      const { log, reconciler } = createPorts({
        activePoolPath: documentPath,
        pendingSkillWrite: 'project/multi-a',
      });
      await reconciler.reconcileAuthRemoval({ documentPath });
      expect(log).toEqual([`clear:start:${documentPath}`, `clear:end:${documentPath}`]);
    },
  );

  test('a locally moved skill tab follows the skill after its removal cleanup finishes', async () => {
    const name = 'local-move';
    const documentPath = `.agents/skills/${name}/SKILL.md`;
    const { clearDeferred, log, reconciler } = createPorts({
      activePoolPath: documentPath,
      deferredClears: true,
      skillMarks: 'module',
    });

    beginSkillRelocation('project', name);
    const removal = reconciler.reconcileAuthRemoval({ documentPath });
    const relocatingDuringCleanup = isSkillRelocating('project', name);
    endSkillRelocation('project', name);

    const clear = clearDeferred.get(documentPath);
    assert.isDefined(clear);
    expect(log).toEqual([`clear:start:${documentPath}`]);
    expect(relocatingDuringCleanup).toBe(true);
    expect(isSkillRelocating('project', name)).toBe(false);
    clear.resolve();
    await removal;

    const afterRemoval = [documentPath].filter((tab) => !log.includes(`remove-tab:${tab}`));
    expect(
      computeSkillTabReconcile(afterRemoval, [{ scope: 'global', name, path: documentPath }]),
    ).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: documentPath,
        toDocumentPath: `__skill__/global/${name}`,
      },
    ]);
    expect(log).toEqual([`clear:start:${documentPath}`, `clear:end:${documentPath}`]);
  });

  test('an API move closes the source tab without following the skill', async () => {
    const name = 'api-move';
    const documentPath = `.agents/skills/${name}/SKILL.md`;
    const { log, reconciler } = createPorts({ activePoolPath: documentPath, skillMarks: 'module' });

    await reconciler.reconcileAuthRemoval({ documentPath });
    const afterRemoval = [documentPath].filter((tab) => !log.includes(`remove-tab:${tab}`));
    expect(
      computeSkillTabReconcile(afterRemoval, [{ scope: 'global', name, path: documentPath }]),
    ).toEqual([]);
    expect(log).toEqual([
      `clear:start:${documentPath}`,
      `clear:end:${documentPath}`,
      `remove-tab:${documentPath}`,
      `clear-target:${documentPath}`,
      'navigate:home',
    ]);
  });

  test.each(['.agents/skills/multi-a/references/guide.md', '.claude/skills/multi-a/SKILL.md'])(
    'auth removal of the skill bundle page %s with no move of its skill closes its tab',
    async (documentPath) => {
      const { log, reconciler } = createPorts({
        activePoolPath: documentPath,
        pendingSkillWrite: 'project/other',
      });
      await reconciler.reconcileAuthRemoval({ documentPath });
      expect(log).toEqual([
        `clear:start:${documentPath}`,
        `clear:end:${documentPath}`,
        `remove-tab:${documentPath}`,
        `clear-target:${documentPath}`,
        'navigate:home',
      ]);
    },
  );

  test.each(['.agents/skills/multi-a/references/guide.md', '.claude/skills/multi-a/SKILL.md'])(
    'a server-removed page %s of a skill that stays listed leaves no tab once the skill tab reconciler has run',
    async (documentPath) => {
      const openTabs = ['.agents/skills/multi-a/SKILL.md', documentPath];
      const { log, reconciler } = createPorts({
        activePoolPath: documentPath,
        pendingSkillWrite: 'project/other',
      });
      await reconciler.reconcileAuthRemoval({ documentPath });
      const afterRemoval = openTabs.filter((tab) => !log.includes(`remove-tab:${tab}`));
      const closedBySkillTabs = computeSkillTabReconcile(
        afterRemoval,
        [{ scope: 'project', name: 'multi-a', path: '.agents/skills/multi-a/SKILL.md' }],
        () => false,
      ).flatMap((action) => (action.kind === 'close' ? [action.documentPath] : []));
      expect(afterRemoval.filter((tab) => !closedBySkillTabs.includes(tab))).toEqual([
        '.agents/skills/multi-a/SKILL.md',
      ]);
    },
  );

  test('a reference page the server removes while a bulk update from source holds its skill leaves no tab once the skill tab reconciler has run', async () => {
    const documentPath = '.agents/skills/multi-a/references/guide.md';
    const openTabs = ['.agents/skills/multi-a/SKILL.md', documentPath];
    const { log, reconciler } = createPorts({ activePoolPath: documentPath, skillMarks: 'module' });
    beginSkillWrite('project', 'multi-a');
    try {
      await reconciler.reconcileAuthRemoval({ documentPath });
      const afterRemoval = openTabs.filter((tab) => !log.includes(`remove-tab:${tab}`));
      const closedBySkillTabs = computeSkillTabReconcile(afterRemoval, [
        { scope: 'project', name: 'multi-a', path: '.agents/skills/multi-a/SKILL.md' },
      ]).flatMap((action) => (action.kind === 'close' ? [action.documentPath] : []));
      expect(afterRemoval.filter((tab) => !closedBySkillTabs.includes(tab))).toEqual([
        '.agents/skills/multi-a/SKILL.md',
      ]);
      expect(log).toContain(`clear-target:${documentPath}`);
    } finally {
      endSkillWrite('project', 'multi-a');
    }
  });

  test('a Move to .agents copy page the server removes after the install response follows the skill to .agents', async () => {
    const claudeHost = locateServedSkillPath('.claude/skills/trip-log/SKILL.md')?.host as string;
    const before: SkillsListEntry = {
      scope: 'project',
      name: 'trip-log',
      path: '.claude/skills/trip-log/SKILL.md',
      hosts: [claudeHost],
    } as SkillsListEntry;
    const after: SkillsListEntry = {
      ...before,
      path: '.agents/skills/trip-log/SKILL.md',
      hosts: ['agents', claudeHost],
      symlinkedHosts: [claudeHost],
    } as SkillsListEntry;
    vi.mocked(installSkill).mockResolvedValueOnce({
      ok: true,
      hosts: [claudeHost],
    } as Awaited<ReturnType<typeof installSkill>>);
    const documentPath = '.claude/skills/trip-log/SKILL.md';
    const { log, reconciler } = createPorts({ activePoolPath: documentPath, skillMarks: 'module' });

    await moveSkillToAgents(before);
    await reconciler.reconcileAuthRemoval({ documentPath });
    const afterRemoval = [documentPath].filter((tab) => !log.includes(`remove-tab:${tab}`));
    await showSkillsList([after]);

    expect(afterRemoval).toEqual([documentPath]);
    expect(computeSkillTabReconcile(afterRemoval, [after])).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: documentPath,
        toDocumentPath: '.agents/skills/trip-log/SKILL.md',
      },
    ]);
    expect(isSkillWritePending('project', 'trip-log')).toBe(false);
  });

  test('a removal from the server keeps its unsent edits as deleted elsewhere', async () => {
    const { clearReasons, reconciler } = createPorts();

    await reconciler.reconcileAuthRemoval({ documentPath: 'src/app.ts' });

    expect(clearReasons).toEqual(['src/app.ts:document-deleted']);
  });

  test('a surface that shows its own deleted state suppresses navigate-home', async () => {
    const { log, reconciler } = createPorts({
      activePoolPath: 'deleted',
      deletedStateHandled: true,
    });
    await reconciler.reconcileAuthRemoval({ documentPath: 'deleted' });

    expect(log).toContain('deleted-state:deleted');
    expect(log).not.toContain('navigate:home');
    expect(log).toContain('remove-tab:deleted');
    expect(log).toContain('clear-target:deleted');
  });

  test('a surface that declines still navigates home', async () => {
    const { log, reconciler } = createPorts({
      activePoolPath: 'deleted',
      deletedStateHandled: false,
    });
    await reconciler.reconcileAuthRemoval({ documentPath: 'deleted' });

    expect(log).toContain('deleted-state:deleted');
    expect(log).toContain('navigate:home');
  });

  test('an inactive document never offers the deleted state', async () => {
    const { log, reconciler } = createPorts({
      activePoolPath: 'other',
      deletedStateHandled: true,
    });
    await reconciler.reconcileAuthRemoval({ documentPath: 'deleted' });

    expect(log).not.toContain('deleted-state:deleted');
    expect(log).not.toContain('navigate:home');
  });

  test('auth removal of an inactive document leaves unrelated navigation intact', async () => {
    const { log, reconciler } = createPorts({ activePoolPath: 'other' });
    await reconciler.reconcileAuthRemoval({ documentPath: 'deleted' });
    expect(log).not.toContain('navigate:home');
    expect(log).toContain('remove-tab:deleted');
  });

  test('propagates adapter failures without remapping or navigating afterward', async () => {
    const { log, reconciler } = createPorts({ clearRejects: true });
    await expect(
      reconciler.reconcileAuthRename({
        fromDocumentPath: 'from',
        toDocumentPath: 'to',
        announce: true,
      }),
    ).rejects.toThrow('clear failed');
    expect(log).not.toContain('remap:from>to');
    expect(log).not.toContain('navigate:to');
  });

  test('propagates local rename failures before remapping', async () => {
    const { log, reconciler } = createPorts({
      pooledPaths: ['to'],
      clearRejects: true,
    });
    await expect(
      reconciler.reconcileLocalRename({
        renamed: [{ fromPath: 'from', toPath: 'to' }],
      }),
    ).rejects.toThrow('clear failed');
    expect(log).not.toContain('remap:from>to');
  });

  test('keeps local removal tabs when cleanup fails', async () => {
    const { log, reconciler } = createPorts({ clearRejects: true });
    await expect(
      reconciler.reconcileLocalRemoval({
        tabIdsToClose: ['from'],
        documentPathsToClear: ['from'],
      }),
    ).rejects.toThrow('clear failed');
    expect(log).toEqual(['clear:start:from']);
  });

  test('propagates auth removal failures without navigating', async () => {
    const { log, reconciler } = createPorts({
      activePoolPath: 'deleted',
      clearRejects: true,
    });
    await expect(reconciler.reconcileAuthRemoval({ documentPath: 'deleted' })).rejects.toThrow(
      'clear failed',
    );
    expect(log).not.toContain('navigate:home');
  });
});
