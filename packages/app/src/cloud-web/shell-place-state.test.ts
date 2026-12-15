import { describe, expect, test } from 'vitest';
import {
  deriveShellPlace,
  type ShellPlace,
  type ShellRoute,
  type ShellRouteId,
  settingsViewOf,
  shellPlaceBrainPath,
  shellPlacePagePath,
  shellPlaceSettingsView,
} from './shell-place-state';

const ROUTE: ShellRoute = {
  workspace: null,
  brain: null,
  settingsView: null,
  accountPagePath: null,
  section: null,
};

describe('settingsViewOf', () => {
  const rows: readonly [ShellRouteId, ReturnType<typeof settingsViewOf>][] = [
    ['/', null],
    ['/setup', null],
    ['/~/$', null],
    ['/$workspace/', null],
    ['/$workspace/~/$', null],
    ['/$workspace/$brain', null],
    ['/$workspace/$brain/', null],
    ['/~/workspaces/$workspaceId', null],
    ['/~/workspaces/$workspaceId_/settings/$section', null],
    ['/~/account', 'account'],
    ['/~/account_/profile', 'account'],
    ['/~/account_/agent-connections', 'account'],
    ['/~/account_/workspaces', 'account'],
    ['/$workspace/~/settings/$', 'workspace'],
    ['/$workspace/$brain/~/settings/$', null],
    ['/this-device/$brainId/~/settings/$', null],
  ];
  test.each(rows)('route %s is settings view %s', (routeId, view) => {
    expect(settingsViewOf(['__root__', routeId])).toBe(view);
  });
});

describe('deriveShellPlace', () => {
  const rows: readonly [string, ShellRoute, ShellPlace][] = [
    ['the doorway and setup have no workspace', ROUTE, { kind: 'frameless' }],
    ['a workspace Home', { ...ROUTE, workspace: 'acme' }, { kind: 'home', workspace: 'acme' }],
    [
      'a Brain',
      { ...ROUTE, workspace: 'acme', brain: 'roadmap' },
      { kind: 'project', workspace: 'acme', brainPath: '/acme/roadmap' },
    ],
    [
      'a Brain address whose alias names no Brain stays on the workspace',
      { ...ROUTE, workspace: 'acme', brain: 'Not An Alias' },
      { kind: 'home', workspace: 'acme' },
    ],
    [
      'an account page',
      { ...ROUTE, settingsView: 'account', accountPagePath: '/~/account/profile' },
      { kind: 'account-settings', pagePath: '/~/account/profile' },
    ],
    [
      'workspace settings',
      { ...ROUTE, workspace: 'acme', settingsView: 'workspace', section: 'people' },
      { kind: 'workspace-settings', workspace: 'acme', section: 'people' },
    ],
  ];
  test.each(rows)('%s', (_name, route, place) => {
    expect(deriveShellPlace(route)).toEqual(place);
  });
});

describe('what each place presents', () => {
  const rows: readonly [ShellPlace, string | null, string | null, string | null][] = [
    [{ kind: 'frameless' }, null, null, null],
    [{ kind: 'home', workspace: 'acme' }, '/acme', null, null],
    [
      { kind: 'project', workspace: 'acme', brainPath: '/acme/roadmap' },
      '/acme/roadmap',
      '/acme/roadmap',
      null,
    ],
    [{ kind: 'account-settings', pagePath: '/~/account' }, '/~/account', null, 'account'],
    [
      { kind: 'workspace-settings', workspace: 'acme', section: 'people' },
      '/acme',
      null,
      'workspace',
    ],
  ];
  test.each(rows)('%o shows page %s, Brain %s, settings %s', (place, page, brain, view) => {
    expect({
      page: shellPlacePagePath(place),
      project: shellPlaceBrainPath(place),
      view: shellPlaceSettingsView(place),
    }).toEqual({ page, project: brain, view });
  });
});
