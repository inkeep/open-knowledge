import { FolderSymlinkIcon } from 'lucide-react';
import { describe, expect, test } from 'vitest';
import { brainCapabilities } from '@/lib/brain-capabilities';
import {
  accountSettingsPages,
  brainSettingsSectionOrLanding,
  findSettingsSection,
  localBrainSettingsSectionOrLanding,
  settingsGroups,
  settingsSectionAccess,
  workspaceSettingsLanding,
} from './settings-sections';

function sectionsIn(
  view: 'workspace' | 'project',
  access: Parameters<typeof settingsGroups>[1],
  opened: string | null = null,
): string[] {
  return settingsGroups(view, access, brainCapabilities({}), opened)
    .filter((group) => group.layer === view)
    .flatMap((group) => group.sections.map((section) => section.id));
}

function workspaceSections(access: Parameters<typeof settingsGroups>[1]): string[] {
  return sectionsIn('workspace', access);
}

describe('brain settings navigation', () => {
  const workspace = { member: true, canUpdate: false };
  const brainSections = () =>
    settingsGroups('project', workspace, brainCapabilities({}))
      .filter((group) => group.layer === 'project')
      .flatMap((group) => group.sections.map((section) => section.id));

  test('lists General, published pages, preferences, storage and the trash without a separate Danger zone page', () => {
    expect(brainSections()).toEqual(['general', 'published', 'preferences', 'storage', 'trash']);
    expect(findSettingsSection('project', 'danger')).toBeNull();
  });
});

describe('a brain on this computer, with no account or workspace', () => {
  const offered = (keepsTrash: boolean) =>
    settingsGroups(
      'project',
      { host: 'device', keepsTrash, syncsWithGit: false },
      brainCapabilities({}),
    ).flatMap((group) => group.sections.map((section) => `${group.layer}:${section.id}`));

  test('is offered General, Files and links, and Trash only when it keeps deleted files', () => {
    expect(offered(true)).toEqual(['project:general', 'project:preferences', 'project:trash']);
    expect(offered(false)).toEqual(['project:general', 'project:preferences']);
  });

  test('Folder sync is offered last in the desktop app, where its folder can be shown, and in a browser only when its folder is in a Git repository', () => {
    const visible = (capabilities: ReturnType<typeof brainCapabilities>, syncsWithGit: boolean) =>
      settingsGroups(
        'project',
        { host: 'device', keepsTrash: true, syncsWithGit },
        capabilities,
        'folder-sync',
      ).flatMap((group) => group.sections.map((section) => section.id));
    expect(visible(brainCapabilities({ okDesktop: {} }), false)).toEqual([
      'general',
      'preferences',
      'trash',
      'folder-sync',
    ]);
    expect(visible(brainCapabilities({}), true)).toEqual([
      'general',
      'preferences',
      'trash',
      'folder-sync',
    ]);
    expect(visible(brainCapabilities({}), false)).toEqual(['general', 'preferences', 'trash']);
  });

  test('is not offered a page that needs a workspace, even when opened by its address', () => {
    const opened = (id: string) =>
      settingsGroups(
        'project',
        { host: 'device', keepsTrash: true, syncsWithGit: false },
        brainCapabilities({}),
        id,
      ).flatMap((group) => group.sections.map((section) => section.id));
    expect(opened('people')).toEqual(['general', 'preferences', 'trash']);
  });
});

describe('who is offered People and access', () => {
  const brainSections = (kind: 'team' | 'personal' | undefined, brainShares?: boolean) =>
    settingsGroups(
      'project',
      {
        member: true,
        ...(kind === undefined ? {} : { kind }),
        canUpdate: false,
        ...(brainShares === undefined ? {} : { brainShares }),
      },
      brainCapabilities({}),
    )
      .filter((group) => group.layer === 'project')
      .flatMap((group) => group.sections.map((section) => section.id));

  test('every reader of a brain in a Team workspace sees it, after General, and a workspace whose kind is not known yet does not', () => {
    expect(brainSections('team').slice(0, 2)).toEqual(['general', 'people']);
    expect(brainSections('team', false).slice(0, 2)).toEqual(['general', 'people']);
    expect(brainSections(undefined, true)).not.toContain('people');
  });

  test('in a Personal workspace it is offered, after General, only when the listed brain lets its owner share', () => {
    expect(brainSections('personal', true).slice(0, 2)).toEqual(['general', 'people']);
    expect(brainSections('personal', false)).not.toContain('people');
    expect(brainSections('personal')).not.toContain('people');
  });
});

describe('who lands where in workspace settings', () => {
  test('a Member is offered Members and Storage and lands on Members, while an owner lands on General', () => {
    const member = { member: true, kind: 'team', canUpdate: false } as const;
    const owner = { member: true, kind: 'team', canUpdate: true } as const;

    expect(workspaceSections(member)).toEqual(['members', 'storage']);
    expect(workspaceSections(owner)).toEqual(['general', 'members', 'storage', 'billing']);
    expect(workspaceSettingsLanding(member, brainCapabilities({}))).toBe('members');
    expect(workspaceSettingsLanding(owner, brainCapabilities({}))).toBe('general');
  });

  test('a Member of a workspace whose kind is not known yet lands on Storage', () => {
    const member = { member: true, canUpdate: false } as const;

    expect(workspaceSections(member)).toEqual(['storage']);
    expect(workspaceSettingsLanding(member, brainCapabilities({}))).toBe('storage');
  });

  test('someone who is not a member, offered no workspace page, lands on General', () => {
    expect(
      workspaceSettingsLanding({ member: false, canUpdate: false }, brainCapabilities({})),
    ).toBe('general');
  });
});

describe('the brain settings section an address names', () => {
  test('a Cloud brain keeps a section its settings have and opens General for any other', () => {
    expect(brainSettingsSectionOrLanding('people')).toBe('people');
    expect(brainSettingsSectionOrLanding('folder-sync')).toBe('folder-sync');
    expect(brainSettingsSectionOrLanding('projects')).toBe('general');
    expect(brainSettingsSectionOrLanding('members')).toBe('general');
    expect(brainSettingsSectionOrLanding('')).toBe('general');
    expect(brainSettingsSectionOrLanding(undefined)).toBe('general');
  });

  test('a brain on this computer keeps a section it can have and opens Files and links for any other', () => {
    expect(localBrainSettingsSectionOrLanding('general')).toBe('general');
    expect(localBrainSettingsSectionOrLanding('trash')).toBe('trash');
    expect(localBrainSettingsSectionOrLanding('folder-sync')).toBe('folder-sync');
    expect(localBrainSettingsSectionOrLanding('people')).toBe('preferences');
    expect(localBrainSettingsSectionOrLanding(undefined)).toBe('preferences');
  });
});

describe('the account pages a window offers', () => {
  test.each([true, false])('the Cloud web app keeps all pages when signed in is %s', (signedIn) => {
    expect(
      accountSettingsPages({ capabilities: brainCapabilities({}), signedIn }).map(
        (page) => page.id,
      ),
    ).toEqual(['profile', 'preferences', 'agent-connections', 'workspaces', 'diagnostics']);
  });

  test('a signed-in desktop window offers personal pages followed by device pages', () => {
    expect(
      accountSettingsPages({
        capabilities: brainCapabilities({ okDesktop: {} }),
        signedIn: true,
      }).map((page) => page.id),
    ).toEqual([
      'profile',
      'preferences',
      'hotkeys',
      'workspaces',
      'device-agent-connections',
      'background-process',
      'plugins',
      'local-diagnostics',
      'spelling',
      'about',
    ]);
  });

  test('a signed-out desktop window offers the signed-out personal pages followed by device pages', () => {
    expect(
      accountSettingsPages({
        capabilities: brainCapabilities({ okDesktop: {} }),
        signedIn: false,
      }).map((page) => page.id),
    ).toEqual([
      'preferences',
      'hotkeys',
      'device-agent-connections',
      'background-process',
      'plugins',
      'local-diagnostics',
      'spelling',
      'about',
    ]);
  });
});

describe('the account group in workspace settings', () => {
  test('desktop workspace settings list Startup and background in the device group immediately after the personal group', () => {
    const groups = settingsGroups(
      'workspace',
      { member: true, canUpdate: true },
      brainCapabilities({ okDesktop: {} }),
    );
    expect(groups.slice(0, 2).map((group) => group.layer)).toEqual(['account', 'device']);
    expect(groups[1]?.sections.map((section) => section.id)).toContain('background-process');
  });

  test('offers Profile first, then preferences, Agent connections, Workspaces and Diagnostics, at their account addresses', () => {
    const accountPages = settingsGroups(
      'workspace',
      { member: false, canUpdate: false },
      brainCapabilities({}),
    )
      .filter((group) => group.layer === 'account')
      .flatMap((group) =>
        group.sections.map((section) => [
          section.id,
          section.home.kind === 'account' ? section.home.path : null,
        ]),
      );

    expect(accountPages).toEqual([
      ['profile', '/~/account/profile'],
      ['preferences', '/~/account'],
      ['agent-connections', '/~/account/agent-connections'],
      ['workspaces', '/~/account/workspaces'],
      ['diagnostics', '/~/account/diagnostics'],
    ]);
  });
});

describe('who is offered Members', () => {
  test('everyone in a Team workspace sees Members, whatever their role, and so does the owner of a Personal workspace, after General', () => {
    const teamOwner = { member: true, kind: 'team', canUpdate: true } as const;
    const teamMember = { member: true, kind: 'team', canUpdate: false } as const;
    const personalOwner = { member: true, kind: 'personal', canUpdate: true } as const;

    expect(workspaceSections(teamOwner)).toContain('members');
    expect(workspaceSections(teamMember)).toContain('members');
    expect(workspaceSections(personalOwner).slice(0, 2)).toEqual(['general', 'members']);
    expect(workspaceSettingsLanding(personalOwner, brainCapabilities({}))).toBe('general');
  });

  test('a workspace whose kind is not known yet is not offered Members', () => {
    expect(workspaceSections({ member: true, canUpdate: true })).not.toContain('members');
  });
});

describe('who is offered Billing', () => {
  const admin = { member: true, canUpdate: true };

  test('owners and administrators read it, members do not', () => {
    expect(workspaceSections(admin)).toContain('billing');
    expect(workspaceSections({ member: true, canUpdate: false })).not.toContain('billing');
  });

  test('it stays offered until the deployment is known to have no billing', () => {
    expect(workspaceSections({ ...admin, billingConfigured: true })).toContain('billing');
    expect(workspaceSections({ ...admin, billingConfigured: false })).not.toContain('billing');
  });
});

describe('what someone who is not a member of the workspace is offered', () => {
  const guest = { member: false, canUpdate: false };

  test('no workspace or brain page, while the user pages stay', () => {
    expect(sectionsIn('workspace', guest)).toEqual([]);
    expect(sectionsIn('project', guest)).toEqual([]);
    expect(
      settingsGroups('workspace', guest, brainCapabilities({})).some(
        (group) => group.layer === 'account',
      ),
    ).toBe(true);
  });

  test('only the page opened by its address, which then explains the refusal', () => {
    expect(sectionsIn('workspace', guest, 'storage')).toEqual(['storage']);
    expect(sectionsIn('project', guest, 'published')).toEqual(['published']);
  });
});

describe('a page someone may not read, opened by its address', () => {
  const teamMember = { member: true, kind: 'team', canUpdate: false } as const;
  const personalOwner = { member: true, kind: 'personal', canUpdate: true } as const;

  test('stays listed when their role does not allow it', () => {
    expect(sectionsIn('workspace', teamMember, 'general')).toEqual([
      'general',
      'members',
      'storage',
    ]);
    expect(sectionsIn('workspace', teamMember, 'billing')).toContain('billing');
  });

  test('is not listed when it does not exist for this workspace', () => {
    expect(sectionsIn('project', { member: true, canUpdate: true }, 'people')).not.toContain(
      'people',
    );
    expect(
      sectionsIn('workspace', { ...personalOwner, billingConfigured: false }, 'billing'),
    ).not.toContain('billing');
  });
});

describe('a settings sidebar label', () => {
  const everyPage = {
    member: true,
    kind: 'team',
    canUpdate: true,
    billingConfigured: true,
  } as const;
  const tooLong = (label: string) => {
    const words = label.split(' ');
    return words.length > 3 || (words.length === 3 && !words.includes('and'));
  };

  test('is at most two words, or three when one of them is "and"', () => {
    const labels = (['workspace', 'project'] as const).flatMap((view) =>
      settingsGroups(view, everyPage, brainCapabilities({})).flatMap((group) =>
        group.sections.map((section) => section.label.message),
      ),
    );
    const written = labels.filter((label): label is string => label !== undefined);

    expect(written).toHaveLength(labels.length);
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter(tooLong)).toEqual([]);
  });

  test('the length check refuses a longer label and keeps three words joined by "and"', () => {
    expect(
      ['Distribute as a plugin', 'Workspace storage limits', 'People and access', 'Billing'].filter(
        tooLong,
      ),
    ).toEqual(['Distribute as a plugin', 'Workspace storage limits']);
  });
});

describe('a section that needs a host capability', () => {
  const section = {
    id: 'folder-sync',
    layer: 'project',
    label: { message: 'Folder sync' },
    icon: FolderSymlinkIcon,
    home: { kind: 'screen' },
    deviceBrain: 'always',
    capability: 'cloudFolderMirror',
  } as const;

  test.each([
    { member: true, canUpdate: false },
    { host: 'device', keepsTrash: true, syncsWithGit: false } as const,
  ])('is not applicable without the capability for %j', (reader) => {
    const capabilities = { ...brainCapabilities({}), cloudFolderMirror: false };
    expect(settingsSectionAccess(section, reader, capabilities)).toBe('not-applicable');
  });

  test.each([
    { member: true, canUpdate: false },
    { host: 'device', keepsTrash: true, syncsWithGit: false } as const,
  ])('is readable with the capability for %j', (reader) => {
    const capabilities = { ...brainCapabilities({}), cloudFolderMirror: true };
    expect(settingsSectionAccess(section, reader, capabilities)).toBe('readable');
  });

  test.each([
    { member: true, canUpdate: false },
    { host: 'device', keepsTrash: true, syncsWithGit: false } as const,
  ])('keeps a section with no capability readable for %j', (reader) => {
    const { capability: _capability, ...unrestricted } = section;
    const capabilities = { ...brainCapabilities({}), cloudFolderMirror: false };
    expect(settingsSectionAccess(unrestricted, reader, capabilities)).toBe('readable');
  });
});
