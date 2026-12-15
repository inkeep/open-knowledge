import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  loadOmnibarRecents,
  type OmnibarRecentEntry,
  saveOmnibarRecents,
} from './command-palette-recents';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

function showCloudBrainAs(accountId: string, brainId = CLOUD_BRAIN): void {
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://app.openknowledge.com')), accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
}

function showLocalBrain(): void {
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(LOCAL_BRAIN)) },
    server: 'http://127.0.0.1:4100',
  });
}

const PLAN: OmnibarRecentEntry = {
  kind: 'file',
  path: 'plans/q4-plan',
  lastOpenedAt: '2026-10-29T00:00:00Z',
};

afterEach(() => {
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe('recent files on a Cloud brain', () => {
  test("are kept under the Cloud brain's name, which carries its account, apart from an account whose id begins the same", () => {
    showCloudBrainAs('usr_1');
    saveOmnibarRecents([PLAN]);

    expect(
      JSON.parse(
        localStorage.getItem(
          'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:omnibar-recents-v1',
        ) ?? 'null',
      ),
    ).toEqual([PLAN]);

    showCloudBrainAs('usr_12');
    expect(loadOmnibarRecents()).toEqual([]);

    showCloudBrainAs('usr_1');
    expect(loadOmnibarRecents()).toEqual([PLAN]);
  });

  test('one account keeps separate recent files per brain', () => {
    showCloudBrainAs('usr_1');
    saveOmnibarRecents([PLAN]);

    showCloudBrainAs('usr_1', OTHER_CLOUD_BRAIN);
    expect(loadOmnibarRecents()).toEqual([]);
  });
});

describe('recent files on a local brain', () => {
  test("are kept under the local brain's name with no account", () => {
    showLocalBrain();
    saveOmnibarRecents([PLAN]);

    expect(
      JSON.parse(
        localStorage.getItem('ok@local/11111111-2222-4333-8444-555555555555:omnibar-recents-v1') ??
          'null',
      ),
    ).toEqual([PLAN]);
    expect(loadOmnibarRecents()).toEqual([PLAN]);
  });

  test('a stored value that is not a list of recents reads as none', () => {
    showLocalBrain();
    localStorage.setItem(
      'ok@local/11111111-2222-4333-8444-555555555555:omnibar-recents-v1',
      '{"bad":true}',
    );

    expect(loadOmnibarRecents()).toEqual([]);
  });
});

describe('recent files with no brain shown', () => {
  test('are not kept', () => {
    saveOmnibarRecents([PLAN]);

    expect(loadOmnibarRecents()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });
});
