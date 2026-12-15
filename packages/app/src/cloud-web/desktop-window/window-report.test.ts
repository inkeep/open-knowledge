import {
  type CloudAccountRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import type { ShellPlace } from '../shell-place-state';
import { presentsBrainContent, type WindowReportFacts, windowReportOf } from './window-report';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const ACCOUNT: CloudAccountRef = {
  server: issued(parseCloudServer('https://cloud.example.test')),
  accountId: 'acct-1',
};
const WORKSPACE = { host: 'cloud', account: ACCOUNT, workspaceId: 'ws-1' } as const;

function facts(place: ShellPlace, over: Partial<WindowReportFacts> = {}): WindowReportFacts {
  return {
    place,
    account: ACCOUNT,
    workspaceId: { kind: 'known', value: 'ws-1' },
    brain: { kind: 'known', value: { brainId: CLOUD_BRAIN, name: 'Team notes' } },
    localBrainName: null,
    presentsBrain: true,
    waitsForFile: false,
    ...over,
  };
}

describe('the window report', () => {
  test("This Mac's Home reports this computer's Home and shows no workspace's toasts", () => {
    expect(windowReportOf(facts({ kind: 'this-computer-home' }))).toEqual({
      view: { kind: 'home', place: { host: 'device' } },
      toasts: null,
    });
  });

  test('a Cloud brain known only by its identity reports that brain and no toasts, whatever the page shows', () => {
    expect(
      windowReportOf(
        facts(
          {
            kind: 'cloud-brain-by-identity',
            brainId: CLOUD_BRAIN,
            server: 'https://cloud.example.test',
            pagePath: `/cloud_brain/${CLOUD_BRAIN}`,
          },
          { account: null },
        ),
      ),
    ).toEqual({
      view: {
        kind: 'signed-out-cloud-brain',
        brain: {
          host: 'cloud',
          server: ACCOUNT.server,
          brainId: issued(parseCloudBrainId(CLOUD_BRAIN)),
        },
      },
      toasts: null,
    });
  });

  test('a local brain reports its id and the name this computer lists for it', () => {
    expect(
      windowReportOf(
        facts(
          { kind: 'local-brain', brainId: LOCAL_BRAIN, brainPath: `/this-device/${LOCAL_BRAIN}` },
          { localBrainName: 'Field notes' },
        ),
      ),
    ).toEqual({
      view: {
        kind: 'brain',
        brain: { host: 'device', brainId: issued(parseDeviceBrainId(LOCAL_BRAIN)) },
        name: 'Field notes',
      },
      toasts: null,
    });
  });

  test("a workspace's Home reports that workspace and shows its toasts", () => {
    expect(windowReportOf(facts({ kind: 'home', workspace: 'acme' }))).toEqual({
      view: { kind: 'home', place: WORKSPACE },
      toasts: WORKSPACE,
    });
  });

  test("a workspace's settings page reports a settings page in that workspace and shows its toasts", () => {
    expect(
      windowReportOf(facts({ kind: 'workspace-settings', workspace: 'acme', section: 'people' })),
    ).toEqual({
      view: { kind: 'other', place: WORKSPACE, settings: true },
      toasts: WORKSPACE,
    });
  });

  test("a workspace's Home reports the workspace's name once it is known", () => {
    expect(
      windowReportOf(facts({ kind: 'home', workspace: 'acme' }, { workspaceName: 'Acme' })).view,
    ).toEqual({ kind: 'home', place: WORKSPACE, name: 'Acme' });
  });

  test('a Cloud brain reports its workspace, its id and its name, and shows its toasts', () => {
    expect(
      windowReportOf(facts({ kind: 'project', workspace: 'acme', brainPath: '/acme/notes' })),
    ).toEqual({
      view: {
        kind: 'brain',
        brain: { ...WORKSPACE, brainId: issued(parseCloudBrainId(CLOUD_BRAIN)) },
        name: 'Team notes',
        path: '/acme/notes',
      },
      toasts: WORKSPACE,
    });
  });

  test('a Cloud brain opened at a former address also reports its current one', () => {
    expect(
      windowReportOf(
        facts(
          { kind: 'project', workspace: 'acme', brainPath: '/acme/notes' },
          { currentPath: '/acme/team-notes' },
        ),
      )?.view,
    ).toMatchObject({ path: '/acme/notes', currentPath: '/acme/team-notes' });
  });

  test('a Cloud brain opened at its current address reports that address as the current one, and reports none while the directory has not answered', () => {
    const place = { kind: 'project', workspace: 'acme', brainPath: '/acme/notes' } as const;
    expect(windowReportOf(facts(place, { currentPath: '/acme/notes' }))?.view).toMatchObject({
      path: '/acme/notes',
      currentPath: '/acme/notes',
    });
    expect(windowReportOf(facts(place))?.view).not.toHaveProperty('currentPath');
  });

  test('a page whose brain waits for sign-in reports the address of that brain', () => {
    const server = 'https://cloud.example.test';
    expect(
      windowReportOf(
        facts({
          kind: 'cloud-brain-by-identity',
          brainId: null,
          server,
          path: '/acme/notes/~/plan#goals',
          pagePath: '/cloud_page',
        }),
      ),
    ).toEqual({
      view: { kind: 'other', place: null, waitsForBrain: { server, path: '/acme/notes' } },
      toasts: null,
    });
  });

  test('a Cloud brain in a workspace the reader is not a member of, such as one whose file the reader opens as a guest, reports the address of that brain', () => {
    expect(
      windowReportOf(
        facts(
          { kind: 'project', workspace: 'partner', brainPath: '/partner/plans' },
          { workspaceId: { kind: 'known', value: null }, brain: { kind: 'known', value: null } },
        ),
      ).view,
    ).toEqual({
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/partner/plans' },
    });
  });

  test("a guest page whose shared file is still opening reports that it waits at that brain's address", () => {
    expect(
      windowReportOf(
        facts(
          { kind: 'project', workspace: 'partner', brainPath: '/partner/plans' },
          {
            workspaceId: { kind: 'known', value: null },
            brain: { kind: 'known', value: null },
            presentsBrain: false,
            waitsForFile: true,
          },
        ),
      ).view,
    ).toEqual({
      kind: 'other',
      place: null,
      waitsForBrain: { server: ACCOUNT.server, path: '/partner/plans' },
    });
  });

  test("a guest page whose shared file failed reports neither the brain's address nor a wait there", () => {
    expect(
      windowReportOf(
        facts(
          { kind: 'project', workspace: 'partner', brainPath: '/partner/plans' },
          {
            workspaceId: { kind: 'known', value: null },
            brain: { kind: 'known', value: null },
            presentsBrain: false,
          },
        ),
      ).view,
    ).toEqual({ kind: 'other', place: null });
  });

  test('a Cloud brain the workspace does not list, such as one whose file the reader opens as a guest, reports another page in that workspace at the address of that brain', () => {
    expect(
      windowReportOf(
        facts(
          { kind: 'project', workspace: 'acme', brainPath: '/acme/gone' },
          { brain: { kind: 'known', value: null } },
        ),
      ),
    ).toEqual({
      view: {
        kind: 'other',
        place: WORKSPACE,
        showsBrainAt: { server: WORKSPACE.account.server, path: '/acme/gone' },
      },
      toasts: WORKSPACE,
    });
  });

  test.each([
    {
      name: 'in a workspace the reader is not a member of',
      place: { kind: 'project', workspace: 'partner', brainPath: '/partner/plans' },
      over: { workspaceId: { kind: 'known', value: null } },
      view: { kind: 'other', place: null },
    },
    {
      name: 'that the workspace does not list',
      place: { kind: 'project', workspace: 'acme', brainPath: '/acme/gone' },
      over: {},
      view: { kind: 'other', place: WORKSPACE },
    },
  ] as const)(
    'a Cloud brain $name reports no address while the page presents neither the brain nor a file of it, such as when the Cloud refuses it',
    ({ place, over, view }) => {
      expect(
        windowReportOf(
          facts(place, { ...over, brain: { kind: 'known', value: null }, presentsBrain: false }),
        ).view,
      ).toEqual(view);
    },
  );

  test.each([
    ['file', true, true],
    ['file', false, false],
    ['offline', false, true],
    ['none', false, false],
    ['signed-out', false, false],
    ['unavailable', false, false],
  ] as const)(
    'a page whose access is %s, with its file shown %s, presents the brain: %s',
    (kind, fileShown, presents) => {
      expect(
        presentsBrainContent({ kind } as Parameters<typeof presentsBrainContent>[0], fileShown),
      ).toBe(presents);
    },
  );

  test('nothing is reported while the workspace or the brain is still being read', () => {
    expect(
      windowReportOf(
        facts({ kind: 'home', workspace: 'acme' }, { workspaceId: { kind: 'loading' } }),
      ),
    ).toBeNull();
    expect(
      windowReportOf(
        facts(
          { kind: 'project', workspace: 'acme', brainPath: '/acme/notes' },
          { brain: { kind: 'loading' } },
        ),
      ),
    ).toBeNull();
  });

  test('a signed-out window on a workspace address reports another page nowhere', () => {
    expect(windowReportOf(facts({ kind: 'home', workspace: 'acme' }, { account: null }))).toEqual({
      view: { kind: 'other', place: null },
      toasts: null,
    });
  });

  test('account pages report a settings page nowhere', () => {
    expect(
      windowReportOf(facts({ kind: 'account-settings', pagePath: '/~/account/profile' })),
    ).toEqual({ view: { kind: 'other', place: null, settings: true }, toasts: null });
  });
});
