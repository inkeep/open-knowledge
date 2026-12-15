import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  type NarrowWorkspaceSession,
  readShownNarrowWorkspaceSession,
  useShownNarrowWorkspaceName,
  writeShownNarrowWorkspaceSession,
} from './narrow-workspace-session';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function showLocalBrain(id: string): void {
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(id)) },
    server: 'http://127.0.0.1:4100',
  });
}

function showCloudBrain(): void {
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: issued(parseCloudServer('https://app.openknowledge.com')),
        accountId: 'usr_1',
      },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(CLOUD_BRAIN)),
    },
    name: 'Handbook',
  });
}

const SESSION: NarrowWorkspaceSession = {
  selected: 'agents',
  lastInteracted: 'agents',
  recent: ['agents', 'editor'],
  hidden: ['terminal'],
};

afterEach(() => {
  switchBrainScope({ brainPath: null });
  sessionStorage.clear();
});

describe("the narrow layout's pane choice", () => {
  test("is kept in session storage under the shown brain's name and read back, apart from another brain", () => {
    showLocalBrain(LOCAL_BRAIN);
    writeShownNarrowWorkspaceSession(SESSION);

    expect(
      JSON.parse(
        sessionStorage.getItem(
          'ok@local/11111111-2222-4333-8444-555555555555:narrow-workspace-v1',
        ) ?? 'null',
      ),
    ).toEqual({ version: 1, ...SESSION });
    expect(readShownNarrowWorkspaceSession(true)).toEqual(SESSION);

    showLocalBrain(OTHER_LOCAL_BRAIN);
    expect(readShownNarrowWorkspaceSession(true)).toBeUndefined();
  });

  test("a Cloud brain's choice is kept under the Cloud brain's name", () => {
    showCloudBrain();
    writeShownNarrowWorkspaceSession(SESSION);

    expect(
      sessionStorage.getItem(
        'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:narrow-workspace-v1',
      ),
    ).not.toBeNull();
  });

  test.each([
    { record: 'selects a pane it also hides', selected: 'agents', hidden: ['agents'] },
    { record: 'hides the editor', selected: 'agents', hidden: ['editor'] },
    { record: 'selects nothing', selected: null, hidden: [] },
  ])('rejects a record that $record', ({ selected, hidden }) => {
    showLocalBrain(LOCAL_BRAIN);
    sessionStorage.setItem(
      'ok@local/11111111-2222-4333-8444-555555555555:narrow-workspace-v1',
      JSON.stringify({ version: 1, selected, lastInteracted: selected, recent: [], hidden }),
    );

    expect(readShownNarrowWorkspaceSession(true)).toBeUndefined();
  });

  test('with no brain shown nothing is kept, and the name a layout follows changes with the shown brain', () => {
    const { result } = renderHook(() => useShownNarrowWorkspaceName());
    writeShownNarrowWorkspaceSession(SESSION);
    expect(sessionStorage.length).toBe(0);
    expect(result.current).toBeNull();

    act(() => showLocalBrain(LOCAL_BRAIN));
    const first = result.current;
    act(() => showLocalBrain(OTHER_LOCAL_BRAIN));

    expect(first).not.toBeNull();
    expect(result.current).not.toBeNull();
    expect(result.current).not.toBe(first);
  });
});
