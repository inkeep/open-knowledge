import { describe, expect, test } from 'vitest';
import {
  appVersionBelowFloor,
  cloudAppFloor,
  cloudReleaseMismatch,
  compareAppVersions,
  parseCloudRelease,
} from './cloud.ts';
import { cloudCheckedReleaseVersion } from './product.ts';

describe('compareAppVersions', () => {
  test.each([
    ['0.85.1-cloud.1561', '0.85.1-cloud.1595', -1],
    ['0.85.1-cloud.1700', '0.85.1', -1],
    ['0.86.0-beta.9', '0.86.0', -1],
    ['0.86.0', '0.87.0-beta.1', -1],
    ['0.87.0-beta.10', '0.87.0-beta.9', 1],
    ['1.0.0', '0.99.99', 1],
    ['0.85.0+build.7', '0.85.0', 0],
  ])('orders %s against %s', (left, right, sign) => {
    expect(Math.sign(compareAppVersions(left, right) ?? Number.NaN)).toBe(sign);
  });

  test('an unreadable version is not ordered', () => {
    expect(compareAppVersions('latest', '0.85.0')).toBeNull();
  });
});

describe('appVersionBelowFloor', () => {
  test.each([
    ['0.85.1-cloud.1700', '0.86.0', true],
    ['0.86.0-beta.3', '0.86.0', true],
    ['0.87.0-beta.1', '0.86.0', false],
    ['0.86.0', '0.86.0', false],
    [undefined, '0.86.0', false],
    ['latest', '0.86.0', false],
    ['0.1.0', null, false],
  ])('%s against floor %s is %s', (version, floor, below) => {
    expect(appVersionBelowFloor(version, floor)).toBe(below);
  });
});

test('a Cloud release from before the minimum app version has no floor', () => {
  expect(parseCloudRelease({ buildSha: 'abc', apiVersion: 1, minClientApiVersion: 1 })).toEqual({
    buildSha: 'abc',
    minAppVersion: null,
    appMajor: null,
  });
  expect(parseCloudRelease({ buildSha: '', minAppVersion: '0.85.0' })).toEqual({
    buildSha: null,
    minAppVersion: '0.85.0',
    appMajor: null,
  });
});

describe('cloudReleaseMismatch', () => {
  const release = { buildSha: null, minAppVersion: '1.0.1-cloud.100', appMajor: 2 };

  test('an app below the floor must update', () => {
    expect(cloudReleaseMismatch(release, '0.99.0')).toBe('update-desktop');
  });

  test('an app on an older major than the Cloud has diverged tools', () => {
    expect(cloudReleaseMismatch(release, '1.4.0-cloud.300')).toBe('tools-diverged');
  });

  test('an app on the Cloud major, or a development build, matches', () => {
    expect(cloudReleaseMismatch(release, '2.0.1-cloud.400')).toBeNull();
    expect(cloudReleaseMismatch(release, undefined)).toBeNull();
    expect(cloudReleaseMismatch({ ...release, appMajor: null }, '1.4.0')).toBeNull();
  });

  test('the Cloud publishes its app major', () => {
    expect(parseCloudRelease({ buildSha: 'abc', minAppVersion: null, appMajor: 2 })?.appMajor).toBe(
      2,
    );
    expect(parseCloudRelease({ buildSha: 'abc', appMajor: 'two' })?.appMajor).toBeNull();
  });
});

describe('cloudAppFloor', () => {
  const released = (version: string) => ({ version });

  test('before 1.0 the floor is the first release of the newest minor', () => {
    expect(
      cloudAppFloor([
        released('0.89.7-cloud.14310'),
        released('0.89.22-cloud.22841'),
        released('0.90.1-cloud.23000'),
        released('0.90.1-cloud.23100'),
      ]),
    ).toBe('0.90.1-cloud.23000');
    expect(appVersionBelowFloor('0.89.22-cloud.22841', '0.90.1-cloud.23000')).toBe(true);
  });

  test("patch releases within one minor keep the floor at that minor's first release", () => {
    expect(cloudAppFloor([released('0.89.22-cloud.22841'), released('0.89.1-cloud.9000')])).toBe(
      '0.89.1-cloud.9000',
    );
  });

  test('with no readable release there is no floor', () => {
    expect(cloudAppFloor([])).toBeNull();
    expect(cloudAppFloor([released('latest')])).toBeNull();
  });

  test('the first release of a new major is the floor as soon as it is published', () => {
    expect(cloudAppFloor([released('1.0.1-cloud.100'), released('2.0.1-cloud.200')])).toBe(
      '2.0.1-cloud.200',
    );
    expect(cloudAppFloor([released('0.99.1-cloud.90'), released('1.0.1-cloud.100')])).toBe(
      '1.0.1-cloud.100',
    );
    expect(appVersionBelowFloor('1.9.9-cloud.150', '2.0.1-cloud.200')).toBe(true);
    expect(appVersionBelowFloor('2.0.1-cloud.201', '2.0.1-cloud.200')).toBe(false);
  });

  test('from 1.0 a minor never raises the floor', () => {
    expect(cloudAppFloor([released('1.0.1-cloud.100'), released('1.4.1-cloud.140')])).toBe(
      '1.0.1-cloud.100',
    );
  });
});

describe('cloudCheckedReleaseVersion', () => {
  test('the Cloud product hands Cloud its release version to check', () => {
    expect(
      cloudCheckedReleaseVersion({
        OK_RELEASE_VERSION: '0.89.20-cloud.5',
        OPENKNOWLEDGE_CHANNEL: 'cloud',
      }),
    ).toBe('0.89.20-cloud.5');
    expect(cloudCheckedReleaseVersion({ OK_RELEASE_VERSION: '0.89.20-cloud.5' })).toBe(
      '0.89.20-cloud.5',
    );
  });

  test('Stable, Beta and npm keep their release version from Cloud until 1.0', () => {
    expect(cloudCheckedReleaseVersion({ OK_RELEASE_VERSION: '0.89.20' })).toBeUndefined();
    expect(
      cloudCheckedReleaseVersion({
        OK_RELEASE_VERSION: '0.89.20-beta.0',
        OPENKNOWLEDGE_CHANNEL: 'beta',
      }),
    ).toBeUndefined();
  });

  test('an unstamped Cloud build has no version to check', () => {
    expect(cloudCheckedReleaseVersion({ OPENKNOWLEDGE_CHANNEL: 'cloud' })).toBeUndefined();
  });

  test.each([
    ['0.89.21', 'stable'],
    ['0.89.21', 'cloud'],
    ['0.89.21-beta.0', 'beta'],
    ['0.89.21-beta.0', 'cloud'],
    ['0.0.0-readiness.1', 'cloud'],
  ])('a public %s release keeps its version from Cloud in the %s home', (version, home) => {
    expect(
      cloudCheckedReleaseVersion({ OK_RELEASE_VERSION: version, OPENKNOWLEDGE_CHANNEL: home }),
    ).toBeUndefined();
  });

  test.each([
    ['1.0.0', 'stable'],
    ['1.0.0', 'cloud'],
    ['1.0.0-beta.0', 'beta'],
    ['1.0.0-beta.0', 'cloud'],
  ])('a %s release hands Cloud its version in the %s home', (version, home) => {
    expect(
      cloudCheckedReleaseVersion({ OK_RELEASE_VERSION: version, OPENKNOWLEDGE_CHANNEL: home }),
    ).toBe(version);
  });
});
