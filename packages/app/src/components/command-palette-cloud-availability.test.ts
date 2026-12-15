import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { hasLinkGraph, hasLocalFs } from '@/lib/brain-capabilities';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';

const servedFilesMenu = {
  hiddenFilesOffered: true,
  canChangeShowHiddenFiles: true,
  showHiddenFiles: false,
};

function ctx(kind: 'cloud' | 'local', syncedFolderActive = false): PaletteCommandContext {
  return {
    bridge: {
      config: { ptyAvailable: false },
      terminal: null,
    },
    singleFile: false,
    storeOwnsDocIdentity: false,
    fileOpsWaitForSetup: false,
    fileOps:
      kind === 'local'
        ? ALL_FILE_OPS_CAPABILITIES
        : {
            ...ALL_FILE_OPS_CAPABILITIES,
            duplicate: false,
            upload: false,
          },
    activeDocName: 'notes/alpha',
    contextualTargetKind: 'doc',
    viewMenuState: servedFilesMenu,
    syncedFolderActive,
    linkGraphServed: hasLinkGraph(),
    localFsServed: kind === 'local',
    openSettings: () => {},
  } as unknown as PaletteCommandContext;
}

function webCtx(host: 'cloud' | 'local'): PaletteCommandContext {
  return {
    bridge: null,
    singleFile: false,
    storeOwnsDocIdentity: false,
    fileOpsWaitForSetup: false,
    fileOps: ALL_FILE_OPS_CAPABILITIES,
    activeDocName: 'notes/alpha',
    contextualTargetKind: 'doc',
    viewMenuState:
      host === 'cloud'
        ? servedFilesMenu
        : { hiddenFilesOffered: false, canChangeShowHiddenFiles: false, showHiddenFiles: false },
    linkGraphServed: hasLinkGraph(),
    localFsServed: hasLocalFs(),
    openSettings: () => {},
  } as unknown as PaletteCommandContext;
}

function availableIds(kind: 'cloud' | 'local', syncedFolderActive = false): string[] {
  const context = ctx(kind, syncedFolderActive);
  return PALETTE_COMMANDS.filter((cmd) => cmd.available(context)).map((cmd) => cmd.id);
}

function availableWebIds(host: 'cloud' | 'local'): string[] {
  const context = webCtx(host);
  return PALETTE_COMMANDS.filter((cmd) => cmd.available(context)).map((cmd) => cmd.id);
}

const LOCAL_ONLY_IDS = [
  'reveal-in-finder',
  'copy-full-path',
  'new-skill',
  'open-skills',
  'toggle-agent-panel',
];

describe('command palette availability in a cloud desktop window', () => {
  afterEach(() => {
    __resetServerCapabilitiesStoreForTests();
  });

  test.each(LOCAL_ONLY_IDS)('%s is unavailable without a local filesystem or git', (id) => {
    expect(availableIds('cloud')).not.toContain(id);
  });

  test.each(LOCAL_ONLY_IDS)('%s stays available in a local window', (id) => {
    expect(availableIds('local')).toContain(id);
  });

  test.each([
    'toggle-sidebar',
    'toggle-doc-panel',
    'settings',
    'new-file',
    'new-folder',
    'set-up-integrations',
    'toggle-show-hidden-files',
  ])('%s stays available in a cloud window', (id) => {
    expect(availableIds('cloud')).toContain(id);
  });

  test.each(['rename', 'duplicate', 'move-to-trash', 'copy-relative-path'])(
    '%s stays visible when it does not require a local filesystem',
    (id) => {
      expect(availableIds('cloud')).toContain(id);
    },
  );

  test('the server capability disables only unsupported mutations', () => {
    const context = ctx('cloud');
    const enabled = Object.fromEntries(
      PALETTE_COMMANDS.filter((command) =>
        ['rename', 'duplicate', 'move-to-trash'].includes(command.id),
      ).map((command) => [command.id, command.enabled(context)]),
    );
    expect(enabled).toEqual({ rename: true, duplicate: false, 'move-to-trash': true });
  });

  test('an asset target enables Rename and Move to Trash by the asset grants and names the refused verb', () => {
    const assetCtx = (fileOps: PaletteCommandContext['fileOps']): PaletteCommandContext => ({
      ...ctx('cloud'),
      fileOps,
      contextualTargetKind: 'asset',
    });
    const verdicts = (context: PaletteCommandContext) =>
      Object.fromEntries(
        PALETTE_COMMANDS.filter((command) => ['rename', 'move-to-trash'].includes(command.id)).map(
          (command) => [
            command.id,
            {
              enabled: command.enabled(context),
              ariaLabel: command.disabledReason(context)?.ariaLabel ?? null,
            },
          ],
        ),
      );

    expect(
      verdicts(
        assetCtx({
          ...ALL_FILE_OPS_CAPABILITIES,
          rename: false,
          delete: false,
          assetRename: true,
          assetDelete: true,
        }),
      ),
    ).toEqual({
      rename: { enabled: true, ariaLabel: null },
      'move-to-trash': { enabled: true, ariaLabel: null },
    });
    expect(
      verdicts(assetCtx({ ...ALL_FILE_OPS_CAPABILITIES, assetRename: false, assetDelete: false })),
    ).toEqual({
      rename: { enabled: false, ariaLabel: 'Rename is unavailable on this server' },
      'move-to-trash': { enabled: false, ariaLabel: 'Delete is unavailable on this server' },
    });
  });

  test('Reveal appears in a cloud window whose folder sync is on and running', () => {
    expect(availableIds('cloud', true)).toContain('reveal-in-finder');
  });

  test.each(LOCAL_ONLY_IDS.filter((id) => id !== 'reveal-in-finder'))(
    '%s stays unavailable in a cloud window whose folder sync is on and running',
    (id) => {
      expect(availableIds('cloud', true)).not.toContain(id);
    },
  );

  test.each([
    ['cloud', true, true],
    ['cloud', false, false],
    ['local', true, true],
    ['local', false, false],
  ] as const)(
    'Open graph in a %s window follows a server link graph of %s',
    (kind, linkGraph, available) => {
      setAdvertisedServerCapabilities({ linkGraph });
      expect(availableIds(kind).includes('open-graph')).toBe(available);
    },
  );

  test('create-brain stays reachable from a cloud window', () => {
    expect(availableIds('cloud')).toContain('new-project');
  });

  test('terminal commands stay hidden without a pty', () => {
    expect(availableIds('cloud')).not.toContain('new-terminal');
    expect(availableIds('cloud')).not.toContain('toggle-terminal');
  });
});

const WEB_LOCAL_FS_IDS = ['open-skills'];

describe('command palette availability in a browser tab with no desktop bridge', () => {
  afterEach(() => {
    __resetServerCapabilitiesStoreForTests();
  });

  test.each(WEB_LOCAL_FS_IDS)('%s stays available against a server with local files', (id) => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } });
    expect(availableWebIds('local')).toContain(id);
  });

  test.each(WEB_LOCAL_FS_IDS)('%s disappears against a server without local files', (id) => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false, localGit: false } });
    expect(availableWebIds('cloud')).not.toContain(id);
  });

  test.each([
    [true, true],
    [false, false],
  ] as const)(
    'Open graph against a server without local files follows a link graph of %s',
    (linkGraph, available) => {
      setAdvertisedServerCapabilities({
        brainCapabilities: { localFs: false, localGit: false },
        linkGraph,
      });
      expect(availableWebIds('cloud').includes('open-graph')).toBe(available);
    },
  );

  test('the local web editor omits Show hidden files', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } });
    expect(availableWebIds('local')).not.toContain('toggle-show-hidden-files');
  });

  test('the Cloud web app offers Show hidden files', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false, localGit: false } });
    expect(availableWebIds('cloud')).toContain('toggle-show-hidden-files');
  });
});

describe('command palette for a person who can only view the brain', () => {
  const FILE_CHANGING_IDS = [
    'new-file',
    'new-folder',
    'new-skill',
    'rename',
    'duplicate',
    'move-to-trash',
  ];
  const offered = (canEdit: boolean) => {
    const context = { ...ctx('local'), canEdit };
    return PALETTE_COMMANDS.filter((cmd) => cmd.available(context)).map((cmd) => cmd.id);
  };

  test.each(FILE_CHANGING_IDS)('%s is not offered to a Brain Viewer', (id) => {
    expect(offered(false)).not.toContain(id);
  });

  test.each(FILE_CHANGING_IDS)('%s is offered to a Brain Editor', (id) => {
    expect(offered(true)).toContain(id);
  });

  test('reading commands stay offered to a Brain Viewer', () => {
    expect(offered(false)).toEqual(
      expect.arrayContaining(['toggle-sidebar', 'toggle-doc-panel', 'copy-relative-path']),
    );
  });
});

describe('command palette while a Brain is being set up', () => {
  const settingUp = {
    ...webCtx('cloud'),
    fileOpsWaitForSetup: true,
    fileOps: {
      createPage: true,
      createFolder: false,
      rename: true,
      delete: true,
      duplicate: false,
      upload: false,
      assetRename: false,
      assetDelete: false,
      assetDuplicate: false,
    },
  } as PaletteCommandContext;
  const command = (id: string) => {
    const found = PALETTE_COMMANDS.find((cmd) => cmd.id === id);
    if (found === undefined) throw new Error(`no palette command ${id}`);
    return found;
  };

  test.each([
    ['new-folder', 'New folder. Available when setup finishes.'],
    ['duplicate', 'Duplicate. Available when setup finishes.'],
  ])('%s is shown as unavailable until setup finishes', (id, ariaLabel) => {
    expect(command(id).enabled(settingUp)).toBe(false);
    expect(command(id).disabledReason(settingUp)).toEqual({
      hint: 'Available when setup finishes.',
      ariaLabel,
    });
  });

  test.each(['new-file', 'rename', 'move-to-trash'])('%s stays available for drafts', (id) => {
    expect(command(id).enabled(settingUp)).toBe(true);
  });
});
