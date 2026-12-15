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
    activePoolDocName?: string | null;
    pooledDocNames?: readonly string[];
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
  let activePoolDocName = options.activePoolDocName ?? null;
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
      log.push(
        `capture:${renamed.map((entry) => `${entry.fromDocName}>${entry.toDocName}`).join(',')}`,
      ),
    getActivePoolDocName: () => activePoolDocName,
    hasPooledDocument: (docName) => (options.pooledDocNames ?? []).includes(docName),
    closeAndClear: (docName, reason) => {
      log.push(`clear:start:${docName}`);
      if (reason !== undefined) clearReasons.push(`${docName}:${reason}`);
      if (options.clearRejects) return Promise.reject(new Error('clear failed'));
      if (!options.deferredClears) {
        if (activePoolDocName === docName) activePoolDocName = null;
        log.push(`clear:end:${docName}`);
        return Promise.resolve();
      }
      const pending = Promise.withResolvers<void>();
      clearDeferred.set(docName, pending);
      pending.promise.then(() => {
        if (activePoolDocName === docName) activePoolDocName = null;
        log.push(`clear:end:${docName}`);
      });
      return pending.promise;
    },
    renamePendingDraft: async (fromDocName, toDocName, retarget) => {
      log.push(`draft-copy:${fromDocName}>${toDocName}`);
      retarget();
      log.push(`draft-clear:${fromDocName}`);
    },
    discardPendingDraft: async (docName) => {
      log.push(`draft-discard:${docName}`);
    },
    openAndActivate: (docName) => {
      activePoolDocName = docName;
      log.push(`open:${docName}`);
    },
    remapTabs: ({ renamed }) =>
      log.push(
        `remap:${renamed.map((entry) => `${entry.fromDocName}>${entry.toDocName}`).join(',')}`,
      ),
    closeTabs: (tabIds) => log.push(`close-tabs:${tabIds.join(',')}`),
    currentTabMountKey: (tabId) => options.currentTabMountKeys?.[tabId],
    removeDocumentTab: (docName) => log.push(`remove-tab:${docName}`),
    isSkillRelocating:
      options.skillMarks === 'module'
        ? isSkillRelocating
        : (scope, name) => `${scope}/${name}` === options.pendingSkillWrite,
    remapActiveTargetForRename: (fromDocName, toDocName) => {
      log.push(`remap-target:${fromDocName}>${toDocName}`);
      return options.remapActiveTarget ?? false;
    },
    clearActiveTargetForRemoval: (docName) => log.push(`clear-target:${docName}`),
    navigateToDocument: (docName) => log.push(`navigate:${docName}`),
    announceFollowedRename: (fromDocName, toDocName) =>
      log.push(`announce:${fromDocName}>${toDocName}`),
    navigateHome: () => log.push('navigate:home'),
    ...(options.deletedStateHandled === undefined
      ? {}
      : {
          showDocumentDeletedState: (docName: string) => {
            log.push(`deleted-state:${docName}`);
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
      fromDocName: 'untitled',
      toDocName: null,
      wasActive: true,
    });

    expect(focusOperations).toEqual(['cancel']);
    expect(log).toEqual(['remove-tab:untitled', 'clear-target:untitled', 'navigate:home']);
  });

  test('a focused draft renamed in another tab opens and is shown under its new name', () => {
    const { log, reconciler } = createPorts();

    reconciler.reconcileDraftChangedElsewhere({
      fromDocName: 'untitled',
      toDocName: 'ideas',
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

    await reconciler.reconcileLocalDraftRename({ fromDocName: 'untitled', toDocName: 'ideas' });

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
      docNamesToClear: ['untitled'],
    });

    expect(log).toEqual(['close-tabs:doc:untitled', 'draft-discard:untitled']);
  });

  test('captures auth focus ownership before clearing and cancels it on removal', async () => {
    const { focusOperations, reconciler } = createPorts();
    await reconciler.reconcileAuthRename({ fromDocName: 'old', toDocName: 'new', announce: true });
    expect(focusOperations).toEqual(['begin:old>new']);
    await reconciler.reconcileAuthRemoval({ docName: 'new' });
    expect(focusOperations).toEqual(['begin:old>new', 'cancel']);
  });

  test('failed auth cleanup cancels its focus request and preserves the rejection', async () => {
    const { focusOperations, reconciler } = createPorts({ clearRejects: true });
    await expect(
      reconciler.reconcileAuthRename({ fromDocName: 'old', toDocName: 'new', announce: true }),
    ).rejects.toThrow('clear failed');
    expect(focusOperations).toEqual(['begin:old>new', 'cancel:1']);
  });

  test('captures local rename before clears and remaps after every clear settles', async () => {
    const { clearDeferred, log, reconciler } = createPorts({
      pooledDocNames: ['to'],
      deferredClears: true,
    });
    const reconcile = reconciler.reconcileLocalRename({
      renamed: [{ fromDocName: 'from', toDocName: 'to' }],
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
    const { log, reconciler } = createPorts({ activePoolDocName: 'from', pooledDocNames: ['to'] });
    await reconciler.reconcileLocalRename({ renamed: [{ fromDocName: 'from', toDocName: 'to' }] });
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
    const { log, reconciler } = createPorts({ activePoolDocName: 'to', pooledDocNames: ['to'] });
    await reconciler.reconcileLocalRename({ renamed: [{ fromDocName: 'from', toDocName: 'to' }] });
    expect(log).toEqual(['capture:from>to', 'clear:start:from', 'clear:end:from', 'remap:from>to']);
  });

  test('clears only the source when the local destination was never pooled', async () => {
    const { log, reconciler } = createPorts();
    await reconciler.reconcileLocalRename({ renamed: [{ fromDocName: 'from', toDocName: 'to' }] });
    expect(log).toEqual(['capture:from>to', 'clear:start:from', 'clear:end:from', 'remap:from>to']);
  });

  test('dedupes multiple local mappings and additional removals', async () => {
    const { log, reconciler } = createPorts({ pooledDocNames: ['b', 'c'] });
    await reconciler.reconcileLocalRename({
      renamed: [
        { fromDocName: 'a', toDocName: 'b' },
        { fromDocName: 'b', toDocName: 'c' },
      ],
      additionalRemovedDocNames: ['a', 'c', 'asset-source'],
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
      docNamesToClear: ['from', 'from', 'other'],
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
      docNamesToClear: ['notes/a', 'notes/kept', 'notes/closed'],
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
      docNamesToClear: ['notes/a'],
    });
    expect(log).toEqual([
      'clear:start:notes/a',
      'clear:end:notes/a',
      'close-tabs:notes/a,folder:old',
    ]);
  });

  test('auth rename snapshots, clears, reopens, remaps, and navigates in order', async () => {
    const { clearDeferred, log, reconciler } = createPorts({
      activePoolDocName: 'from',
      deferredClears: true,
      remapActiveTarget: true,
    });
    const reconcile = reconciler.reconcileAuthRename({
      fromDocName: 'from',
      toDocName: 'to',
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
    const { log, reconciler } = createPorts({ activePoolDocName: 'other' });
    await reconciler.reconcileAuthRename({ fromDocName: 'from', toDocName: 'to', announce: true });
    expect(log).not.toContain('open:to');
    expect(log).not.toContain('navigate:to');
    expect(log).not.toContain('announce:from>to');
  });

  test('auth rename navigates when only the active target is remapped', async () => {
    const { log, reconciler } = createPorts({
      activePoolDocName: 'other',
      remapActiveTarget: true,
    });
    await reconciler.reconcileAuthRename({ fromDocName: 'from', toDocName: 'to', announce: true });
    expect(log).not.toContain('open:to');
    expect(log).toContain('remap-target:from>to');
    expect(log).toContain('navigate:to');
    expect(log).toContain('announce:from>to');
  });

  test('a redirect that is not to be announced, such as a link open or a rename this person made, is followed without a notice', async () => {
    const { log, reconciler } = createPorts({ activePoolDocName: 'from' });
    await reconciler.reconcileAuthRename({ fromDocName: 'from', toDocName: 'to', announce: false });
    expect(log).toContain('navigate:to');
    expect(log).not.toContain('announce:from>to');
  });

  test('auth removal navigates home from the pre-teardown active snapshot', async () => {
    const { log, reconciler } = createPorts({ activePoolDocName: 'deleted' });
    await reconciler.reconcileAuthRemoval({ docName: 'deleted' });
    expect(log).toEqual([
      'clear:start:deleted',
      'clear:end:deleted',
      'remove-tab:deleted',
      'clear-target:deleted',
      'navigate:home',
    ]);
  });

  test.each(['.agents/skills/multi-a/SKILL', '.claude/skills/multi-a/references/guide'])(
    'auth removal of the skill bundle page %s during a move of its skill leaves its tab for the skill tab reconciler',
    async (docName) => {
      const { log, reconciler } = createPorts({
        activePoolDocName: docName,
        pendingSkillWrite: 'project/multi-a',
      });
      await reconciler.reconcileAuthRemoval({ docName });
      expect(log).toEqual([`clear:start:${docName}`, `clear:end:${docName}`]);
    },
  );

  test('a locally moved skill tab follows the skill after its removal cleanup finishes', async () => {
    const name = 'local-move';
    const docName = `.agents/skills/${name}/SKILL`;
    const { clearDeferred, log, reconciler } = createPorts({
      activePoolDocName: docName,
      deferredClears: true,
      skillMarks: 'module',
    });

    beginSkillRelocation('project', name);
    const removal = reconciler.reconcileAuthRemoval({ docName });
    const relocatingDuringCleanup = isSkillRelocating('project', name);
    endSkillRelocation('project', name);

    const clear = clearDeferred.get(docName);
    assert.isDefined(clear);
    expect(log).toEqual([`clear:start:${docName}`]);
    expect(relocatingDuringCleanup).toBe(true);
    expect(isSkillRelocating('project', name)).toBe(false);
    clear.resolve();
    await removal;

    const afterRemoval = [docName].filter((tab) => !log.includes(`remove-tab:${tab}`));
    expect(
      computeSkillTabReconcile(afterRemoval, [{ scope: 'global', name, path: `${docName}.md` }]),
    ).toEqual([{ kind: 'retarget', fromDocName: docName, toDocName: `__skill__/global/${name}` }]);
    expect(log).toEqual([`clear:start:${docName}`, `clear:end:${docName}`]);
  });

  test('an API move closes the source tab without following the skill', async () => {
    const name = 'api-move';
    const docName = `.agents/skills/${name}/SKILL`;
    const { log, reconciler } = createPorts({ activePoolDocName: docName, skillMarks: 'module' });

    await reconciler.reconcileAuthRemoval({ docName });
    const afterRemoval = [docName].filter((tab) => !log.includes(`remove-tab:${tab}`));
    expect(
      computeSkillTabReconcile(afterRemoval, [{ scope: 'global', name, path: `${docName}.md` }]),
    ).toEqual([]);
    expect(log).toEqual([
      `clear:start:${docName}`,
      `clear:end:${docName}`,
      `remove-tab:${docName}`,
      `clear-target:${docName}`,
      'navigate:home',
    ]);
  });

  test.each(['.agents/skills/multi-a/references/guide', '.claude/skills/multi-a/SKILL'])(
    'auth removal of the skill bundle page %s with no move of its skill closes its tab',
    async (docName) => {
      const { log, reconciler } = createPorts({
        activePoolDocName: docName,
        pendingSkillWrite: 'project/other',
      });
      await reconciler.reconcileAuthRemoval({ docName });
      expect(log).toEqual([
        `clear:start:${docName}`,
        `clear:end:${docName}`,
        `remove-tab:${docName}`,
        `clear-target:${docName}`,
        'navigate:home',
      ]);
    },
  );

  test.each(['.agents/skills/multi-a/references/guide', '.claude/skills/multi-a/SKILL'])(
    'a server-removed page %s of a skill that stays listed leaves no tab once the skill tab reconciler has run',
    async (docName) => {
      const openTabs = ['.agents/skills/multi-a/SKILL', docName];
      const { log, reconciler } = createPorts({
        activePoolDocName: docName,
        pendingSkillWrite: 'project/other',
      });
      await reconciler.reconcileAuthRemoval({ docName });
      const afterRemoval = openTabs.filter((tab) => !log.includes(`remove-tab:${tab}`));
      const closedBySkillTabs = computeSkillTabReconcile(
        afterRemoval,
        [{ scope: 'project', name: 'multi-a', path: '.agents/skills/multi-a/SKILL.md' }],
        () => false,
      ).flatMap((action) => (action.kind === 'close' ? [action.docName] : []));
      expect(afterRemoval.filter((tab) => !closedBySkillTabs.includes(tab))).toEqual([
        '.agents/skills/multi-a/SKILL',
      ]);
    },
  );

  test('a reference page the server removes while a bulk update from source holds its skill leaves no tab once the skill tab reconciler has run', async () => {
    const docName = '.agents/skills/multi-a/references/guide';
    const openTabs = ['.agents/skills/multi-a/SKILL', docName];
    const { log, reconciler } = createPorts({ activePoolDocName: docName, skillMarks: 'module' });
    beginSkillWrite('project', 'multi-a');
    try {
      await reconciler.reconcileAuthRemoval({ docName });
      const afterRemoval = openTabs.filter((tab) => !log.includes(`remove-tab:${tab}`));
      const closedBySkillTabs = computeSkillTabReconcile(afterRemoval, [
        { scope: 'project', name: 'multi-a', path: '.agents/skills/multi-a/SKILL.md' },
      ]).flatMap((action) => (action.kind === 'close' ? [action.docName] : []));
      expect(afterRemoval.filter((tab) => !closedBySkillTabs.includes(tab))).toEqual([
        '.agents/skills/multi-a/SKILL',
      ]);
      expect(log).toContain(`clear-target:${docName}`);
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
    const docName = '.claude/skills/trip-log/SKILL';
    const { log, reconciler } = createPorts({ activePoolDocName: docName, skillMarks: 'module' });

    await moveSkillToAgents(before);
    await reconciler.reconcileAuthRemoval({ docName });
    const afterRemoval = [docName].filter((tab) => !log.includes(`remove-tab:${tab}`));
    await showSkillsList([after]);

    expect(afterRemoval).toEqual([docName]);
    expect(computeSkillTabReconcile(afterRemoval, [after])).toEqual([
      { kind: 'retarget', fromDocName: docName, toDocName: '.agents/skills/trip-log/SKILL' },
    ]);
    expect(isSkillWritePending('project', 'trip-log')).toBe(false);
  });

  test('a removal from the server keeps its unsent edits as deleted elsewhere', async () => {
    const { clearReasons, reconciler } = createPorts();

    await reconciler.reconcileAuthRemoval({ docName: 'src/app.ts' });

    expect(clearReasons).toEqual(['src/app.ts:document-deleted']);
  });

  test('a surface that shows its own deleted state suppresses navigate-home', async () => {
    const { log, reconciler } = createPorts({
      activePoolDocName: 'deleted',
      deletedStateHandled: true,
    });
    await reconciler.reconcileAuthRemoval({ docName: 'deleted' });

    expect(log).toContain('deleted-state:deleted');
    expect(log).not.toContain('navigate:home');
    expect(log).toContain('remove-tab:deleted');
    expect(log).toContain('clear-target:deleted');
  });

  test('a surface that declines still navigates home', async () => {
    const { log, reconciler } = createPorts({
      activePoolDocName: 'deleted',
      deletedStateHandled: false,
    });
    await reconciler.reconcileAuthRemoval({ docName: 'deleted' });

    expect(log).toContain('deleted-state:deleted');
    expect(log).toContain('navigate:home');
  });

  test('an inactive document never offers the deleted state', async () => {
    const { log, reconciler } = createPorts({
      activePoolDocName: 'other',
      deletedStateHandled: true,
    });
    await reconciler.reconcileAuthRemoval({ docName: 'deleted' });

    expect(log).not.toContain('deleted-state:deleted');
    expect(log).not.toContain('navigate:home');
  });

  test('auth removal of an inactive document leaves unrelated navigation intact', async () => {
    const { log, reconciler } = createPorts({ activePoolDocName: 'other' });
    await reconciler.reconcileAuthRemoval({ docName: 'deleted' });
    expect(log).not.toContain('navigate:home');
    expect(log).toContain('remove-tab:deleted');
  });

  test('propagates adapter failures without remapping or navigating afterward', async () => {
    const { log, reconciler } = createPorts({ clearRejects: true });
    await expect(
      reconciler.reconcileAuthRename({ fromDocName: 'from', toDocName: 'to', announce: true }),
    ).rejects.toThrow('clear failed');
    expect(log).not.toContain('remap:from>to');
    expect(log).not.toContain('navigate:to');
  });

  test('propagates local rename failures before remapping', async () => {
    const { log, reconciler } = createPorts({
      pooledDocNames: ['to'],
      clearRejects: true,
    });
    await expect(
      reconciler.reconcileLocalRename({
        renamed: [{ fromDocName: 'from', toDocName: 'to' }],
      }),
    ).rejects.toThrow('clear failed');
    expect(log).not.toContain('remap:from>to');
  });

  test('keeps local removal tabs when cleanup fails', async () => {
    const { log, reconciler } = createPorts({ clearRejects: true });
    await expect(
      reconciler.reconcileLocalRemoval({
        tabIdsToClose: ['from'],
        docNamesToClear: ['from'],
      }),
    ).rejects.toThrow('clear failed');
    expect(log).toEqual(['clear:start:from']);
  });

  test('propagates auth removal failures without navigating', async () => {
    const { log, reconciler } = createPorts({
      activePoolDocName: 'deleted',
      clearRejects: true,
    });
    await expect(reconciler.reconcileAuthRemoval({ docName: 'deleted' })).rejects.toThrow(
      'clear failed',
    );
    expect(log).not.toContain('navigate:home');
  });
});
