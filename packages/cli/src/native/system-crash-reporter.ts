import { describeNativeFailure } from './load-native-config.ts';

type CrashReporterAddon = Pick<
  typeof import('./native-config-static.ts'),
  'adoptSystemCrashReporter'
>;

export async function adoptSystemCrashReporter(
  loadAddon: () => Promise<CrashReporterAddon> = () => import('./native-config-static.ts'),
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== 'darwin') return;
  try {
    (await loadAddon()).adoptSystemCrashReporter();
  } catch (error) {
    process.stderr.write(
      `[openknowledge] ${describeNativeFailure('could not hand crash reports to the system crash reporter, so this process keeps the crash handler it inherited', error)}\n`,
    );
  }
}
