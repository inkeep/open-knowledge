import { type BrainRole, brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { acceptsNewFiles, homeActionsShown } from './home-actions';

const team = {
  canCreateBrains: true,
  atBrainLimit: false,
  canInviteMembers: true,
  kind: 'team' as const,
};

function listed(role: BrainRole, workspaceReadOnly = false) {
  return {
    capabilities: brainCapabilities({ kind: 'role', role, workspaceReadOnly }).capabilities,
  };
}

const settingUp = { capabilities: brainCapabilities({ kind: 'setting_up' }).capabilities };

describe('homeActionsShown', () => {
  test.each([
    { role: 'owner', workspace: 'full', newFile: true },
    { role: 'editor', workspace: 'full', newFile: true },
    { role: 'viewer', workspace: 'full', newFile: false },
    { role: 'owner', workspace: 'read-only', newFile: false },
    { role: 'editor', workspace: 'read-only', newFile: false },
    { role: 'viewer', workspace: 'read-only', newFile: false },
  ] as const)(
    'offers New file to a listed $role in a $workspace workspace: $newFile',
    ({ role, workspace, newFile }) => {
      expect(homeActionsShown([listed(role, workspace === 'read-only')], team).newFile).toBe(
        newFile,
      );
    },
  );

  test('offers New file when any listed brain takes new files, and lets the picker keep only those', () => {
    const brains = [listed('viewer'), settingUp, listed('editor')];
    expect(homeActionsShown(brains, team).newFile).toBe(true);
    expect(brains.filter(acceptsNewFiles)).toEqual([listed('editor')]);
  });

  test('offers no New file for a brain being set up, a failed creation or a listed brain without capabilities', () => {
    expect(homeActionsShown([settingUp, {}], team).newFile).toBe(false);
    expect(homeActionsShown([], team).newFile).toBe(false);
  });

  test('offers New brain only to someone who can create brains here', () => {
    expect(homeActionsShown([listed('editor')], team).newBrain).toBe(true);
    expect(homeActionsShown([listed('editor')], { ...team, canCreateBrains: false }).newBrain).toBe(
      false,
    );
  });

  test("still offers New brain at the plan's brain limit, so its dialog can say why", () => {
    expect(
      homeActionsShown([], { ...team, canCreateBrains: false, atBrainLimit: true }).newBrain,
    ).toBe(true);
  });

  test('offers Invite people only in a team workspace where you can invite', () => {
    expect(homeActionsShown([listed('editor')], team).invite).toBe(true);
    expect(homeActionsShown([listed('editor')], { ...team, kind: 'personal' }).invite).toBe(false);
    expect(homeActionsShown([listed('editor')], { ...team, canInviteMembers: false }).invite).toBe(
      false,
    );
  });

  test('offers neither New brain nor Invite people before the workspace is known', () => {
    expect(homeActionsShown([listed('editor')], null)).toEqual({
      newFile: true,
      newBrain: false,
      openFolder: false,
      invite: false,
    });
  });

  test.each([
    {
      place: 'a desktop main window',
      desktopMainWindow: true,
      canCreateBrains: true,
      shown: true,
    },
    {
      place: 'a desktop main window',
      desktopMainWindow: true,
      canCreateBrains: false,
      shown: false,
    },
    { place: 'a browser', desktopMainWindow: false, canCreateBrains: true, shown: false },
  ])(
    'offers Open folder in $place to someone who can create brains ($canCreateBrains): $shown',
    ({ desktopMainWindow, canCreateBrains, shown }) => {
      expect(homeActionsShown([], { ...team, canCreateBrains }, desktopMainWindow).openFolder).toBe(
        shown,
      );
    },
  );

  test("offers no Open folder at the plan's brain limit, or before the workspace is known", () => {
    expect(
      homeActionsShown([], { ...team, canCreateBrains: false, atBrainLimit: true }, true)
        .openFolder,
    ).toBe(false);
    expect(homeActionsShown([], null, true).openFolder).toBe(false);
  });
});
