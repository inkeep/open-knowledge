import { join } from 'node:path';
import { utilityProcess } from 'electron';
import type { DesktopVariantIdentity } from '../../../shared/desktop-variant.ts';
import { buildUtilityForkEnv } from '../../utility-fork-env.ts';
import type { ConvertHostProcess } from './host-client.ts';

export function forkConvertHost(
  mainDir: string,
  variant: Pick<DesktopVariantIdentity, 'productName'>,
): ConvertHostProcess {
  return utilityProcess.fork(join(mainDir, 'utility/convert-host.js'), [], {
    env: buildUtilityForkEnv(process.env),
    serviceName: `${variant.productName} Setup`,
  });
}
