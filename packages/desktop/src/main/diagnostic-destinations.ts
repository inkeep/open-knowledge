import type { InstalledDesktopProductName } from '@inkeep/openknowledge-core/constants/product';

export function restrictDiagnosticDestinations(
  env: NodeJS.ProcessEnv,
  packaged: boolean,
  variant: InstalledDesktopProductName,
): void {
  if (!packaged || variant === 'oss') return;
  env.OK_DESKTOP_DISABLE_OTLP = '1';
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase();
    if (
      key === 'OPENKNOWLEDGE_BUG_REPORT_INTAKE_URL' ||
      key === 'OPENKNOWLEDGE_FEEDBACK_INTAKE_ORIGIN'
    ) {
      delete env[name];
    }
  }
}
