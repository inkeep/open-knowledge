import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  dismissEarlierBrainsNotice,
  dismissSetAsideBrainNotice,
  getEarlierBrainsNoticeSnapshot,
  getSetAsideBrainNoticeSnapshot,
  resetLocalHostUpgradeNoticesForTests,
  setEarlierBrainDatabases,
  setSetAsideBrainDatabase,
} from './local-host-upgrade-notices';

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const SET_ASIDE = '/state/older/project.sqlite';
const EARLIER = ['/state/one/project.sqlite', '/state/two/project.sqlite'];

function showLocalBrain(id: string): void {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4100',
  });
}

afterEach(() => {
  resetLocalHostUpgradeNoticesForTests();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

test("a dismissed notice is remembered under the shown brain's names, and another brain still shows it", () => {
  showLocalBrain(LOCAL_BRAIN);
  setSetAsideBrainDatabase(SET_ASIDE);
  setEarlierBrainDatabases(EARLIER);

  dismissSetAsideBrainNotice();
  dismissEarlierBrainsNotice();

  expect(
    localStorage.getItem(
      'ok@local/11111111-2222-4333-8444-555555555555:set-aside-brain-notice-dismissed-v1',
    ),
  ).toBe(SET_ASIDE);
  expect(
    localStorage.getItem(
      'ok@local/11111111-2222-4333-8444-555555555555:earlier-brains-notice-dismissed-v1',
    ),
  ).toBe(EARLIER.join('\n'));

  showLocalBrain(OTHER_LOCAL_BRAIN);
  setSetAsideBrainDatabase(SET_ASIDE);
  setEarlierBrainDatabases(EARLIER);
  expect(getSetAsideBrainNoticeSnapshot()).toBe(SET_ASIDE);
  expect(getEarlierBrainsNoticeSnapshot()).toEqual(EARLIER);
});

test('with no brain shown a dismissal stores nothing', () => {
  setSetAsideBrainDatabase(SET_ASIDE);
  setEarlierBrainDatabases(EARLIER);

  dismissSetAsideBrainNotice();
  dismissEarlierBrainsNotice();

  expect(localStorage.length).toBe(0);
});
