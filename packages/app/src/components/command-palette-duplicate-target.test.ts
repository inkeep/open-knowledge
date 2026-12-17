import { ALL_FILE_OPS_CAPABILITIES, type FileOpsCapabilities } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  brainContextualTargetKind,
  PALETTE_COMMANDS,
  type PaletteCommand,
  type PaletteCommandContext,
} from './command-palette-commands';
import type { ResolvedNavigationTarget } from './navigation-targets';

const ASSET_RECORD: ResolvedNavigationTarget = {
  kind: 'asset',
  target: 'img/john.png',
  assetPath: 'img/john.png',
  mediaKind: 'image',
};

const SKILL_FILE: ResolvedNavigationTarget = {
  kind: 'skill-file',
  target: 'skills/demo/scripts/run.py',
  scope: 'project',
  name: 'demo',
  path: 'scripts/run.py',
};

const LARGE_FILE: ResolvedNavigationTarget = {
  kind: 'large-file',
  target: 'notes/huge',
  documentPath: 'notes/huge',
  size: 20_000_000,
  limit: 10_000_000,
};

function paletteContext(
  target: ResolvedNavigationTarget,
  fileOps: FileOpsCapabilities = ALL_FILE_OPS_CAPABILITIES,
): PaletteCommandContext {
  return {
    bridge: {
      config: {
        projectPath: '/Users/test/repo',
        projectKind: 'local',
        ptyAvailable: false,
        capabilities: { localFs: true },
      },
      terminal: null,
    },
    singleFile: false,
    storeOwnsDocIdentity: false,
    fileOpsWaitForSetup: false,
    fileOps,
    activePath: null,
    contextualTargetKind: brainContextualTargetKind(target),
    viewMenuState: {},
  } as unknown as PaletteCommandContext;
}

function paletteCommand(id: string): PaletteCommand {
  const command = PALETTE_COMMANDS.find((candidate) => candidate.id === id);
  if (!command) throw new Error(`no palette command ${id}`);
  return command;
}

describe('palette Duplicate across asset-like targets', () => {
  const duplicate = paletteCommand('duplicate');

  test('a real asset record offers Duplicate gated on asset Duplicate', () => {
    const granted = paletteContext(ASSET_RECORD);
    expect(duplicate.available(granted)).toBe(true);
    expect(duplicate.enabled(granted)).toBe(true);
    expect(duplicate.disabledReason(granted)).toBeNull();

    const withheld = paletteContext(ASSET_RECORD, {
      ...ALL_FILE_OPS_CAPABILITIES,
      assetDuplicate: false,
    });
    expect(duplicate.available(withheld)).toBe(true);
    expect(duplicate.enabled(withheld)).toBe(false);
    expect(duplicate.disabledReason(withheld)?.ariaLabel).toBe(
      'Duplicate is unavailable on this server',
    );

    const assetOnly = paletteContext(ASSET_RECORD, {
      ...ALL_FILE_OPS_CAPABILITIES,
      duplicate: false,
    });
    expect(duplicate.enabled(assetOnly)).toBe(true);
    expect(duplicate.disabledReason(assetOnly)).toBeNull();
  });

  test.each([
    ['skill file', SKILL_FILE],
    ['oversized document', LARGE_FILE],
  ])('a %s keeps Duplicate unavailable and its other file rows', (_label, target) => {
    const context = paletteContext(target);
    expect(duplicate.available(context)).toBe(false);
    for (const id of ['rename', 'move-to-trash', 'reveal-in-finder', 'copy-full-path']) {
      expect({ id, available: paletteCommand(id).available(context) }).toEqual({
        id,
        available: true,
      });
    }
  });
});
