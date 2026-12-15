import { describe, expect, test } from 'vitest';
import {
  brainIdOnWire,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from './references.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

describe('brain ids', () => {
  test.each([
    ['this computer', parseDeviceBrainId],
    ['the Cloud', parseCloudBrainId],
  ])('a brain id from %s is read as given', (_host, parse) => {
    expect(parse('Notes-v2')).toBe('Notes-v2');
  });

  test('a brain on this computer is `local` on the wire, a Cloud brain its id', () => {
    const localBrain = parseDeviceBrainId(BRAIN_ID);
    const cloudBrain = parseCloudBrainId(BRAIN_ID);
    const server = parseCloudServer('https://app.example');
    if (localBrain === undefined || cloudBrain === undefined || server === undefined)
      throw new Error('a fixture value was refused');

    expect(brainIdOnWire({ host: 'device', brainId: localBrain })).toBe('local');
    expect(brainIdOnWire({ host: 'cloud', server, brainId: cloudBrain })).toBe(BRAIN_ID);
  });
});

describe('Cloud server', () => {
  test('is the origin of the address, in one spelling', () => {
    expect(parseCloudServer('https://App.Example:443/brains/x?y=1#z')).toBe('https://app.example');
    expect(parseCloudServer('http://localhost:3000/')).toBe('http://localhost:3000');
  });

  test('is refused for an address that is not http or https', () => {
    expect(parseCloudServer('ok-app://localhost')).toBeUndefined();
    expect(parseCloudServer('not an address')).toBeUndefined();
  });
});
