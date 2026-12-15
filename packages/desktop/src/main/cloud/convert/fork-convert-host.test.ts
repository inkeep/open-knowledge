import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { DESKTOP_VARIANTS } from '../../../shared/desktop-variant.ts';
import { forkConvertHost } from './fork-convert-host.ts';

const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork } }));

afterEach(() => fork.mockReset());

test.each([
  ['stable', 'OpenKnowledge Setup'],
  ['beta', 'OpenKnowledge Beta Setup'],
] as const)('the %s app names its folder setup helper process %s', (variant, serviceName) => {
  forkConvertHost('/app/out/main', DESKTOP_VARIANTS[variant]);

  expect(fork).toHaveBeenCalledWith(
    join('/app/out/main', 'utility/convert-host.js'),
    [],
    expect.objectContaining({ serviceName }),
  );
});
