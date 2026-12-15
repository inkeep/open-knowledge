import {
  clientVersionTokenFields,
  FRAGMENT_FORMAT_VERSION,
  PROTOCOL_VERSION,
} from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { HocuspocusAuthRejection } from './auth-token-schema.ts';
import { SYSTEM_DOC_NAME } from './cc1-broadcast.ts';
import { runAppVersionFloorGuard, runClientFormatGuard } from './client-format-guard.ts';
import { parseRoomName } from './room-name.ts';

const DOC = parseRoomName('projects/launch-tracker.md');
const SYSTEM = parseRoomName(SYSTEM_DOC_NAME);
const current = clientVersionTokenFields({ connectionType: 'browser', runtimeVersion: '0.90.0' });
const outdated = { clientProtocolVersion: PROTOCOL_VERSION };

function refusal(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HocuspocusAuthRejection);
    return (error as HocuspocusAuthRejection).reason;
  }
  return undefined;
}

test('refuses an editor that does not report the fragment format the host serves', () => {
  expect(refusal(() => runClientFormatGuard(DOC, outdated, FRAGMENT_FORMAT_VERSION))).toBe(
    'client-outdated',
  );
  expect(
    refusal(() =>
      runClientFormatGuard(
        DOC,
        { ...outdated, clientFragmentFormat: FRAGMENT_FORMAT_VERSION - 1 },
        FRAGMENT_FORMAT_VERSION,
      ),
    ),
  ).toBe('client-outdated');
});

test('admits current and newer editors, and connections that report no client version', () => {
  for (const token of [
    current,
    { ...current, clientFragmentFormat: FRAGMENT_FORMAT_VERSION + 1 },
    {},
    undefined,
  ]) {
    expect(
      refusal(() => runClientFormatGuard(DOC, token, FRAGMENT_FORMAT_VERSION)),
    ).toBeUndefined();
  }
});

test('a host serving the previous fragment format admits an editor of that format and refuses older ones', () => {
  const served = FRAGMENT_FORMAT_VERSION - 1;
  const previous = { ...current, clientFragmentFormat: served };
  expect(refusal(() => runClientFormatGuard(DOC, previous, served))).toBeUndefined();
  expect(refusal(() => runClientFormatGuard(DOC, outdated, served))).toBe('client-outdated');
});

test('admits an outdated editor to the system document', () => {
  expect(
    refusal(() => runClientFormatGuard(SYSTEM, outdated, FRAGMENT_FORMAT_VERSION)),
  ).toBeUndefined();
});

test('refuses an app below the Cloud minimum version on a brain document', () => {
  expect(refusal(() => runAppVersionFloorGuard(DOC, '0.84.1-cloud.1861', '0.85.0'))).toBe(
    'client-outdated',
  );
});

test('admits an app at or above the minimum, an unversioned or development client, and a host with no minimum', () => {
  for (const [appVersion, floor] of [
    ['0.85.0', '0.85.0'],
    ['0.90.0-cloud.14400', '0.85.0'],
    [undefined, '0.85.0'],
    ['0.0.0-unknown', '0.85.0'],
    ['0.84.1', null],
    ['0.84.1', undefined],
  ] as const)
    expect(refusal(() => runAppVersionFloorGuard(DOC, appVersion, floor))).toBeUndefined();
});

test('admits an outdated app to the system document', () => {
  expect(refusal(() => runAppVersionFloorGuard(SYSTEM, '0.84.1', '0.85.0'))).toBeUndefined();
});
