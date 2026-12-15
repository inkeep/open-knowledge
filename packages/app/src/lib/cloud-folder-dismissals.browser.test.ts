import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  DISMISSED_INCIDENTS_KEPT,
  dismissCloudFolderIncident,
  dismissedCloudFolderIncidents,
} from './cloud-folder-dismissals';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const BRAIN_URL = `https://app.openknowledge.com/brains/${CLOUD_BRAIN}`;
const STORED_NAME =
  'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:cloud-folder-dismissed-incidents-v1';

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

afterEach(() => {
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe('cloud folder dismissals', () => {
  test("are stored under the shown Cloud brain's name and belong to that brain and account only", () => {
    showCloudBrainAs('usr_1');
    dismissCloudFolderIncident(BRAIN_URL, 'incident-1');

    expect(localStorage.getItem(STORED_NAME)).toBe('["incident-1"]');
    expect([...dismissedCloudFolderIncidents(BRAIN_URL)]).toEqual(['incident-1']);
    expect(dismissedCloudFolderIncidents(null).size).toBe(0);

    showCloudBrainAs('usr_12');
    expect(dismissedCloudFolderIncidents(BRAIN_URL).size).toBe(0);

    showCloudBrainAs('usr_1', OTHER_CLOUD_BRAIN);
    expect(dismissedCloudFolderIncidents(BRAIN_URL).size).toBe(0);
  });

  test('with no Cloud brain shown nothing is read or written', () => {
    localStorage.setItem(STORED_NAME, '["incident-1"]');
    switchBrainScope({ brainPath: null });
    enterBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(CLOUD_BRAIN)) },
      server: 'http://127.0.0.1:4100',
    });

    dismissCloudFolderIncident(BRAIN_URL, 'incident-2');

    expect(dismissedCloudFolderIncidents(BRAIN_URL).size).toBe(0);
    expect(Object.keys(localStorage)).toEqual([STORED_NAME]);
    expect(localStorage.getItem(STORED_NAME)).toBe('["incident-1"]');
  });

  test('only the newest dismissals are kept', () => {
    showCloudBrainAs('usr_1');
    for (let index = 0; index <= DISMISSED_INCIDENTS_KEPT; index += 1) {
      dismissCloudFolderIncident(BRAIN_URL, `incident-${index}`);
    }

    const kept = dismissedCloudFolderIncidents(BRAIN_URL);
    expect(kept.size).toBe(DISMISSED_INCIDENTS_KEPT);
    expect(kept.has('incident-0')).toBe(false);
    expect(kept.has(`incident-${DISMISSED_INCIDENTS_KEPT}`)).toBe(true);
  });

  test('dismissing the same incident again never pushes another one out', () => {
    showCloudBrainAs('usr_1');
    dismissCloudFolderIncident(BRAIN_URL, 'incident-early');
    for (let index = 0; index <= DISMISSED_INCIDENTS_KEPT; index += 1) {
      dismissCloudFolderIncident(BRAIN_URL, 'incident-again');
    }

    expect([...dismissedCloudFolderIncidents(BRAIN_URL)]).toEqual([
      'incident-early',
      'incident-again',
    ]);
  });

  test.for([
    ['not JSON', '{'],
    ['not a list', '{"incident-1":true}'],
  ])('a stored value that is %s reads as nothing dismissed and is replaced', ([, stored]) => {
    showCloudBrainAs('usr_1');
    localStorage.setItem(STORED_NAME, stored ?? '');
    expect(dismissedCloudFolderIncidents(BRAIN_URL).size).toBe(0);

    dismissCloudFolderIncident(BRAIN_URL, 'incident-2');

    expect([...dismissedCloudFolderIncidents(BRAIN_URL)]).toEqual(['incident-2']);
  });
});
