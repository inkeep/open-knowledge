import { describe, expect, test } from 'vitest';
import { MENU_LABELS } from '../constants/menu-labels.ts';
import { ALL_FILE_OPS_CAPABILITIES } from '../schemas/api/_envelope.ts';
import {
  COMMAND_IDENTITIES,
  type CommandContext,
  type CommandEnablementContext,
  type ContextualTargetKind,
  commandAvailabilitySpecById,
  DOCK_MOVE_COMMANDS,
  evaluateCommandAvailability,
  evaluateCommandEnabled,
  requiredFileOp,
} from './command-identity.ts';

function ctx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    hiddenFilesOffered: false,
    host: 'desktop',
    activeTargetKind: 'doc',
    singleFile: false,
    terminalCapable: true,
    terminalLive: false,
    canExpandAll: true,
    canCollapseAll: true,
    hasActiveDoc: true,
    ...overrides,
  };
}

describe('evaluateCommandAvailability', () => {
  test('empty spec is always available', () => {
    expect(evaluateCommandAvailability({}, ctx())).toBe(true);
    expect(evaluateCommandAvailability({}, ctx({ host: 'web', activeTargetKind: 'none' }))).toBe(
      true,
    );
  });

  test('host: desktop hides on web', () => {
    expect(evaluateCommandAvailability({ host: 'desktop' }, ctx({ host: 'web' }))).toBe(false);
    expect(evaluateCommandAvailability({ host: 'desktop' }, ctx({ host: 'desktop' }))).toBe(true);
    expect(evaluateCommandAvailability({ host: 'all' }, ctx({ host: 'web' }))).toBe(true);
  });

  test('requiresTargetKinds gates on the projected kind', () => {
    const spec = { requiresTargetKinds: ['doc', 'folder'] as const };
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'doc' }))).toBe(true);
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'folder' }))).toBe(true);
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'asset' }))).toBe(false);
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'none' }))).toBe(false);
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'project' }))).toBe(false);
  });

  test('reveal/copy spec: project-scope actionable, no-target hidden', () => {
    const spec = { requiresTargetKinds: ['doc', 'folder', 'asset', 'project'] as const };
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'project' }))).toBe(true);
    expect(evaluateCommandAvailability(spec, ctx({ activeTargetKind: 'none' }))).toBe(false);
  });

  test('singleFileHidden, terminalLive, expand/collapse, activeDoc, installSkill gates', () => {
    expect(evaluateCommandAvailability({ singleFileHidden: true }, ctx({ singleFile: true }))).toBe(
      false,
    );
    expect(
      evaluateCommandAvailability({ requiresTerminalLive: true }, ctx({ terminalLive: false })),
    ).toBe(false);
    expect(
      evaluateCommandAvailability({ requiresCanExpandAll: true }, ctx({ canExpandAll: false })),
    ).toBe(false);
    expect(
      evaluateCommandAvailability({ requiresCanCollapseAll: true }, ctx({ canCollapseAll: false })),
    ).toBe(false);
    expect(
      evaluateCommandAvailability({ requiresActiveDoc: true }, ctx({ hasActiveDoc: false })),
    ).toBe(false);
  });

  test('requiresTerminalCapability gates on actual PTY support', () => {
    expect(
      evaluateCommandAvailability(
        { requiresTerminalCapability: true },
        ctx({ terminalCapable: false }),
      ),
    ).toBe(false);
    expect(
      evaluateCommandAvailability(
        { requiresTerminalCapability: true },
        ctx({ terminalCapable: true }),
      ),
    ).toBe(true);
  });

  test('compound gates: host AND target-kind must both pass', () => {
    const spec = { host: 'desktop', requiresTargetKinds: ['doc'] } as const;
    expect(evaluateCommandAvailability(spec, ctx({ host: 'web', activeTargetKind: 'doc' }))).toBe(
      false,
    );
    expect(
      evaluateCommandAvailability(spec, ctx({ host: 'desktop', activeTargetKind: 'asset' })),
    ).toBe(false);
    expect(
      evaluateCommandAvailability(spec, ctx({ host: 'desktop', activeTargetKind: 'doc' })),
    ).toBe(true);
  });
});

function enablement(overrides: Partial<CommandEnablementContext> = {}): CommandEnablementContext {
  return {
    canChangeShowHiddenFiles: false,
    activeTargetKind: 'doc',
    storeOwnsDocIdentity: false,
    fileOps: ALL_FILE_OPS_CAPABILITIES,
    ...overrides,
  };
}

describe('evaluateCommandEnabled', () => {
  test('a command with no enablement gate is always enabled', () => {
    expect(evaluateCommandEnabled({}, enablement())).toBe(true);
  });

  test('requiresFileOp follows the advertised verb', () => {
    const spec = { requiresFileOp: 'duplicate' } as const;
    expect(
      evaluateCommandEnabled(
        spec,
        enablement({
          storeOwnsDocIdentity: true,
          fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: true },
        }),
      ),
    ).toBe(true);
    expect(
      evaluateCommandEnabled(
        spec,
        enablement({ fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: false } }),
      ),
    ).toBe(false);
  });

  test('the enablement gate does not leak into availability', () => {
    const spec = { host: 'desktop', requiresFileOp: 'duplicate' } as const;
    expect(evaluateCommandAvailability(spec, ctx({ host: 'desktop' }))).toBe(true);
    expect(
      evaluateCommandEnabled(
        spec,
        enablement({
          storeOwnsDocIdentity: true,
          fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: false },
        }),
      ),
    ).toBe(false);
  });

  test('a per-target-kind requirement replaces the default verb only for its kind', () => {
    const spec = {
      requiresFileOp: 'duplicate',
      requiresFileOpByTargetKind: { asset: 'assetDuplicate' },
    } as const;
    expect(requiredFileOp(spec, 'asset')).toBe('assetDuplicate');
    expect(requiredFileOp(spec, 'doc')).toBe('duplicate');
    expect(requiredFileOp(spec, 'folder')).toBe('duplicate');
    expect(requiredFileOp({}, 'asset')).toBeUndefined();
  });

  test('file mutations declare their server operation per target kind', () => {
    const kinds: readonly ContextualTargetKind[] = ['doc', 'folder', 'asset', 'other-file'];
    const gated = COMMAND_IDENTITIES.flatMap((cmd) => {
      const verbs = kinds.flatMap((kind) =>
        evaluateCommandAvailability(cmd.availability, ctx({ activeTargetKind: kind }))
          ? [[kind, requiredFileOp(cmd.availability, kind)] as const]
          : [],
      );
      return verbs.some(([, verb]) => verb !== undefined)
        ? [[cmd.id, Object.fromEntries(verbs)]]
        : [];
    });
    expect(gated).toEqual([
      [
        'new-folder',
        {
          doc: 'createFolder',
          folder: 'createFolder',
          asset: 'createFolder',
          'other-file': 'createFolder',
        },
      ],
      ['rename', { doc: 'rename', folder: 'rename', asset: 'assetRename', 'other-file': 'rename' }],
      ['duplicate', { doc: 'duplicate', folder: 'duplicate', asset: 'assetDuplicate' }],
      [
        'move-to-trash',
        { doc: 'delete', folder: 'delete', asset: 'assetDelete', 'other-file': 'delete' },
      ],
    ]);
  });
});

describe('Rename and Move to Trash across target kinds', () => {
  const cases = [
    { id: 'rename', fileOp: 'rename', assetFileOp: 'assetRename' },
    { id: 'move-to-trash', fileOp: 'delete', assetFileOp: 'assetDelete' },
  ] as const;

  for (const { id, fileOp, assetFileOp } of cases) {
    const spec = commandAvailabilitySpecById(id);
    const withoutAssetGrant = { ...ALL_FILE_OPS_CAPABILITIES, [assetFileOp]: false };
    const assetGrantOnly = { ...ALL_FILE_OPS_CAPABILITIES, [fileOp]: false, [assetFileOp]: true };

    test(`${id} on an asset target is enabled only by ${assetFileOp}`, () => {
      expect(
        evaluateCommandEnabled(
          spec,
          enablement({ activeTargetKind: 'asset', fileOps: assetGrantOnly }),
        ),
      ).toBe(true);
      expect(
        evaluateCommandEnabled(
          spec,
          enablement({ activeTargetKind: 'asset', fileOps: withoutAssetGrant }),
        ),
      ).toBe(false);
    });

    test(`${id} on document, folder and other-file targets follows ${fileOp} and ignores ${assetFileOp}`, () => {
      for (const kind of ['doc', 'folder', 'other-file'] as const) {
        expect(
          evaluateCommandEnabled(
            spec,
            enablement({ activeTargetKind: kind, fileOps: withoutAssetGrant }),
          ),
        ).toBe(true);
        expect(
          evaluateCommandEnabled(
            spec,
            enablement({ activeTargetKind: kind, fileOps: assetGrantOnly }),
          ),
        ).toBe(false);
      }
    });
  }
});

describe('Duplicate across target kinds', () => {
  const duplicate = commandAvailabilitySpecById('duplicate');
  const withoutAssetDuplicate = { ...ALL_FILE_OPS_CAPABILITIES, assetDuplicate: false };
  const assetDuplicateOnly = {
    ...ALL_FILE_OPS_CAPABILITIES,
    duplicate: false,
    assetDuplicate: true,
  };

  test('an asset target is enabled only by assetDuplicate', () => {
    expect(evaluateCommandAvailability(duplicate, ctx({ activeTargetKind: 'asset' }))).toBe(true);
    expect(
      evaluateCommandEnabled(
        duplicate,
        enablement({ activeTargetKind: 'asset', fileOps: assetDuplicateOnly }),
      ),
    ).toBe(true);
    expect(
      evaluateCommandEnabled(
        duplicate,
        enablement({ activeTargetKind: 'asset', fileOps: withoutAssetDuplicate }),
      ),
    ).toBe(false);
    const { assetDuplicate: _omitted, ...omitsAssetDuplicate } = ALL_FILE_OPS_CAPABILITIES;
    expect(
      evaluateCommandEnabled(
        duplicate,
        enablement({ activeTargetKind: 'asset', fileOps: omitsAssetDuplicate }),
      ),
    ).toBe(false);
  });

  test('document and folder targets follow duplicate and ignore assetDuplicate', () => {
    for (const kind of ['doc', 'folder'] as const) {
      expect(
        evaluateCommandEnabled(
          duplicate,
          enablement({ activeTargetKind: kind, fileOps: withoutAssetDuplicate }),
        ),
      ).toBe(true);
      expect(
        evaluateCommandEnabled(
          duplicate,
          enablement({ activeTargetKind: kind, fileOps: assetDuplicateOnly }),
        ),
      ).toBe(false);
    }
  });

  test('a file that is neither a document nor an asset record keeps Duplicate unavailable', () => {
    const otherFile = ctx({ activeTargetKind: 'other-file' });
    expect(evaluateCommandAvailability(duplicate, otherFile)).toBe(false);
    for (const id of [
      'rename',
      'move-to-trash',
      'reveal-in-finder',
      'copy-full-path',
      'copy-relative-path',
    ]) {
      expect({
        id,
        available: evaluateCommandAvailability(commandAvailabilitySpecById(id), otherFile),
      }).toEqual({ id, available: true });
    }
  });

  test('project scope and no target keep Duplicate unavailable', () => {
    for (const kind of ['project', 'none'] as const) {
      expect(evaluateCommandAvailability(duplicate, ctx({ activeTargetKind: kind }))).toBe(false);
    }
  });
});

describe('COMMAND_IDENTITIES registry invariants', () => {
  test('every PTY-backed palette command declares the terminal capability gate', () => {
    const gatedIds = COMMAND_IDENTITIES.filter(
      (command) => command.palette && command.availability.requiresTerminalCapability,
    ).map((command) => command.id);

    expect(gatedIds).toEqual([
      'toggle-terminal',
      'new-terminal',
      'move-terminal',
      'kill-terminal',
      'move-terminal-left',
      'move-terminal-right',
      'move-terminal-top',
      'move-terminal-bottom',
    ]);
  });

  test('the menu-only terminal window command declares the terminal capability gate', () => {
    const command = COMMAND_IDENTITIES.find((entry) => entry.id === 'new-terminal-window');
    expect(command?.availability.requiresTerminalCapability).toBe(true);
  });

  test('command ids are unique', () => {
    const ids = COMMAND_IDENTITIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('menuActionIds are unique among commands that declare one', () => {
    const actionIds = COMMAND_IDENTITIES.flatMap((c) => (c.menuActionId ? [c.menuActionId] : []));
    expect(new Set(actionIds).size).toBe(actionIds.length);
  });

  test('every palette command has a labelKey that resolves in MENU_LABELS', () => {
    for (const cmd of COMMAND_IDENTITIES) {
      if (!cmd.palette) continue;
      expect(cmd.labelKey).toBeDefined();
      expect(MENU_LABELS[cmd.labelKey as keyof typeof MENU_LABELS]).toBeDefined();
    }
  });

  test('every menu placement and dynamic label key resolves in MENU_LABELS', () => {
    for (const cmd of COMMAND_IDENTITIES) {
      if (cmd.stateToggle) {
        expect(MENU_LABELS[cmd.stateToggle.showKey]).toBeDefined();
        expect(MENU_LABELS[cmd.stateToggle.hideKey]).toBeDefined();
      }
      if (cmd.placementToggle) {
        expect(MENU_LABELS[cmd.placementToggle.bottomKey]).toBeDefined();
        expect(MENU_LABELS[cmd.placementToggle.rightKey]).toBeDefined();
      }
      for (const placement of cmd.menu ?? []) {
        if (placement.menuLabelKey) expect(MENU_LABELS[placement.menuLabelKey]).toBeDefined();
        const resolvable =
          placement.menuLabelText !== undefined ||
          placement.menuLabelKey !== undefined ||
          cmd.stateToggle !== undefined ||
          cmd.placementToggle !== undefined ||
          cmd.labelKey !== undefined;
        expect({ id: cmd.id, resolvable }).toEqual({ id: cmd.id, resolvable: true });
      }
    }
  });

  test('no command has two menu placements for the same platform', () => {
    for (const cmd of COMMAND_IDENTITIES) {
      const platforms = (cmd.menu ?? []).map((p) => p.platform ?? 'all');
      const macCount = platforms.filter((p) => p === 'all' || p === 'mac').length;
      const otherCount = platforms.filter((p) => p === 'all' || p === 'other').length;
      expect({ id: cmd.id, macCount: macCount <= 1, otherCount: otherCount <= 1 }).toEqual({
        id: cmd.id,
        macCount: true,
        otherCount: true,
      });
    }
  });
});

describe('workspace capability availability', () => {
  test('requiresLocalFs is satisfied when the flag is absent', () => {
    expect(evaluateCommandAvailability({ requiresLocalFs: true }, ctx())).toBe(true);
  });

  test('requiresLocalFs fails only when localFs is explicitly false', () => {
    expect(evaluateCommandAvailability({ requiresLocalFs: true }, ctx({ localFs: true }))).toBe(
      true,
    );
    expect(evaluateCommandAvailability({ requiresLocalFs: true }, ctx({ localFs: false }))).toBe(
      false,
    );
  });

  test('Open graph follows the link graph, not local files', () => {
    const openGraph = commandAvailabilitySpecById('open-graph');
    const contexts: Record<string, CommandContext> = {
      'cloud with a link graph': ctx({ localFs: false, linkGraph: true }),
      'cloud without a link graph': ctx({ localFs: false, linkGraph: false }),
      'local with a link graph': ctx({ localFs: true, linkGraph: true }),
      'host that does not say': ctx({ localFs: false }),
      'no active page': ctx({ linkGraph: true, hasActiveDoc: false }),
    };
    expect(
      Object.fromEntries(
        Object.entries(contexts).map(([label, context]) => [
          label,
          evaluateCommandAvailability(openGraph, context),
        ]),
      ),
    ).toEqual({
      'cloud with a link graph': true,
      'cloud without a link graph': false,
      'local with a link graph': true,
      'host that does not say': true,
      'no active page': false,
    });
  });

  test('Move chat history needs a window that hosts agent chats', () => {
    for (const id of ['move-chat-history-left', 'move-chat-history-right']) {
      const spec = commandAvailabilitySpecById(id);
      expect(evaluateCommandAvailability(spec, ctx({ agentChats: true }))).toBe(true);
      expect(evaluateCommandAvailability(spec, ctx({ agentChats: false }))).toBe(false);
    }
  });

  test('a cloud posture context hides the local-path and git commands', () => {
    const cloud = ctx({ localFs: false, terminalCapable: false });
    const hidden = ['reveal-in-finder', 'copy-full-path', 'send-to-ai'];
    for (const id of hidden) {
      const cmd = COMMAND_IDENTITIES.find((c) => c.id === id);
      expect({ id, found: cmd !== undefined }).toEqual({ id, found: true });
      expect({
        id,
        available: evaluateCommandAvailability(cmd?.availability ?? {}, cloud),
      }).toEqual({ id, available: false });
    }
  });

  test('a cloud window with folder sync on and running offers Reveal and nothing else local', () => {
    const synced = ctx({
      localFs: false,
      terminalCapable: false,
      syncedFolder: true,
    });
    const verdicts = Object.fromEntries(
      ['reveal-in-finder', 'copy-full-path', 'send-to-ai'].map((id) => [
        id,
        evaluateCommandAvailability(commandAvailabilitySpecById(id), synced),
      ]),
    );
    expect(verdicts).toEqual({
      'reveal-in-finder': true,
      'copy-full-path': false,
      'send-to-ai': false,
    });
  });

  test('a cloud window whose folder sync is off or not running keeps Reveal unavailable', () => {
    const spec = commandAvailabilitySpecById('reveal-in-finder');
    expect(evaluateCommandAvailability(spec, ctx({ localFs: false, syncedFolder: false }))).toBe(
      false,
    );
    expect(evaluateCommandAvailability(spec, ctx({ localFs: false }))).toBe(false);
  });

  test('a synced folder does not widen Reveal past its target kinds', () => {
    const spec = commandAvailabilitySpecById('reveal-in-finder');
    expect(
      evaluateCommandAvailability(
        spec,
        ctx({ localFs: false, syncedFolder: true, activeTargetKind: 'none' }),
      ),
    ).toBe(false);
  });

  test('a cloud posture context keeps setting up integrations available', () => {
    const cloud = ctx({ localFs: false, terminalCapable: false });
    const cmd = COMMAND_IDENTITIES.find((c) => c.id === 'set-up-integrations');
    expect(cmd).toBeDefined();
    expect(evaluateCommandAvailability(cmd?.availability ?? {}, cloud)).toBe(true);
  });

  test('a local posture context keeps those commands available', () => {
    const local = ctx({ localFs: true });
    for (const id of ['reveal-in-finder', 'set-up-integrations']) {
      const cmd = COMMAND_IDENTITIES.find((c) => c.id === id);
      expect({
        id,
        available: evaluateCommandAvailability(cmd?.availability ?? {}, local),
      }).toEqual({ id, available: true });
    }
  });
});

describe('dock move commands', () => {
  test('every pane can be moved to every edge, each by one search-only command', () => {
    const moves = DOCK_MOVE_COMMANDS.map((command) => `${command.pane}:${command.side}`);
    expect(moves.toSorted()).toEqual(
      ['editor', 'agents', 'terminal']
        .flatMap((pane) => ['left', 'right', 'top', 'bottom'].map((side) => `${pane}:${side}`))
        .toSorted(),
    );
    for (const command of DOCK_MOVE_COMMANDS) {
      const identity = COMMAND_IDENTITIES.find((entry) => entry.id === command.id);
      expect(identity?.palette?.visibility).toBe('search-only');
    }
  });

  test.each([
    ['move-editor-left', 'Move Editor to the left edge of the window'],
    ['move-editor-right', 'Move Editor to the right edge of the window'],
    ['move-editor-top', 'Move Editor to the top edge of the window'],
    ['move-editor-bottom', 'Move Editor to the bottom edge of the window'],
    ['move-agents-left', 'Move Agents to the left edge of the window'],
    ['move-agents-right', 'Move Agents to the right edge of the window'],
    ['move-agents-top', 'Move Agents to the top edge of the window'],
    ['move-agents-bottom', 'Move Agents to the bottom edge of the window'],
    ['move-terminal-left', 'Move Terminal to the left edge of the window'],
    ['move-terminal-right', 'Move Terminal to the right edge of the window'],
    ['move-terminal-top', 'Move Terminal to the top edge of the window'],
    ['move-terminal-bottom', 'Move Terminal to the bottom edge of the window'],
  ])('%s is labelled "%s"', (id, label) => {
    const identity = COMMAND_IDENTITIES.find((entry) => entry.id === id);
    expect(identity?.labelKey === undefined ? undefined : MENU_LABELS[identity.labelKey]).toBe(
      label,
    );
  });
});
