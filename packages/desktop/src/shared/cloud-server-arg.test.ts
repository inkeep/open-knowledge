import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import { cloudServerArg, cloudServerOf } from './cloud-server-arg.ts';

function server(value: string) {
  const parsed = parseCloudServer(value);
  if (parsed === undefined) throw new Error(`not a Cloud server: ${value}`);
  return parsed;
}

describe('the Cloud server a window is started with', () => {
  test.each([
    'https://openknowledge.example.test',
    'https://openknowledge.example.test:8443',
    'http://localhost:3000',
  ])('reads back the server it was given, in the names module form (%s)', (value) => {
    const given = server(value);

    expect(cloudServerOf(['--ok-window-kind=main', cloudServerArg(given)])).toBe(given);
  });

  test('a window started without one reads none', () => {
    expect(cloudServerOf(['--ok-window-kind=main'])).toBeUndefined();
  });

  test.each([
    '--ok-cloud-server=https://openknowledge.example.test/path',
    '--ok-cloud-server=https://OpenKnowledge.Example.Test',
    '--ok-cloud-server=ftp://openknowledge.example.test',
    '--ok-cloud-server=',
  ])('refuses a value that is not a server in that form (%s)', (arg) => {
    expect(cloudServerOf([arg])).toBeUndefined();
  });
});
