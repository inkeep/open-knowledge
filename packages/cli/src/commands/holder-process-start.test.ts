import { readProcessStart as readServerProcessStart } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readHolderProcessStart } from './holder-process-start.ts';

const installedNativeBinding = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../native/load-native-config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native/load-native-config.ts')>();
  return {
    ...actual,
    requireNativeConfigModule: (...args: Parameters<typeof actual.requireNativeConfigModule>) =>
      installedNativeBinding.current === undefined
        ? actual.requireNativeConfigModule(...args)
        : installedNativeBinding.current,
  };
});

describe('readHolderProcessStart', () => {
  afterEach(() => {
    installedNativeBinding.current = undefined;
  });

  test('reads a Windows holder through the installed addon as a creation time', () => {
    const readProcessStart = vi.fn(() => 1_789_000_000_456);
    installedNativeBinding.current = { readProcessStart };
    expect(readHolderProcessStart(4242, { platform: 'win32' })).toEqual({
      startedAtMs: 1_789_000_000_456,
      clock: 'creation',
    });
    expect(readProcessStart).toHaveBeenCalledWith(4242);
  });

  test('reports why the Windows addon could not read the holder', () => {
    installedNativeBinding.current = {
      readProcessStart() {
        throw new Error('OpenProcess: os error 5');
      },
    };
    const onNativeFailure = vi.fn();
    expect(readHolderProcessStart(4242, { platform: 'win32', onNativeFailure })).toBeNull();
    expect(onNativeFailure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'query-failed' }));
  });

  test.skipIf(process.platform === 'win32')(
    'reads a holder on this host the way the server records it in a lock',
    () => {
      expect(readHolderProcessStart(process.pid)).toEqual(readServerProcessStart(process.pid));
    },
  );
});
