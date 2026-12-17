import type { OkAboutInfo, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { buildAboutInfo } from '../../../desktop/src/main/about-info.ts';
import {
  DESKTOP_VARIANTS,
  type DesktopVariantName,
  usesLegacyBetaInstallers,
} from '../../../desktop/src/shared/desktop-variant.ts';

const installations = {
  oss: { variant: 'oss', version: '1.0.0' },
  stable: { variant: 'stable', version: '0.89.20' },
  'beta-stamped-stable': { variant: 'stable', version: '0.89.20-beta.0' },
  beta: { variant: 'beta', version: '0.89.20-beta.0' },
  'legacy-beta': { variant: 'legacy-beta', version: '0.89.20-beta.0' },
  cloud: { variant: 'cloud', version: '0.89.20-cloud.21204' },
} as const satisfies Record<string, { variant: DesktopVariantName; version: string }>;

export function requiredUpdateDesktop(
  edition: keyof typeof installations,
  updateChecks: OkAboutInfo['updateChecks'],
) {
  const installation = installations[edition];
  const variant = DESKTOP_VARIANTS[installation.variant];
  const openedUrls: string[] = [];
  const bridge = {
    appVersion: installation.version,
    cliCommandName: variant.cliCommandName,
    usesLegacyBetaInstallers: usesLegacyBetaInstallers(variant),
    platform: 'darwin',
    config: {
      projectPath: '',
      projectKind: 'cloud',
      updateEligibility: edition === 'oss' ? 'self-managed' : 'vendor',
    },
    state: {
      query: async () => ({
        channel: variant.updateChannel,
        schemaIncompatibility: null,
        about: buildAboutInfo({
          version: installation.version,
          variant,
          updateEligibility: edition === 'oss' ? 'self-managed' : 'vendor',
          updateChecksAvailable: updateChecks === 'available',
        }),
      }),
    },
    onUpdateManualCheck: () => () => {},
    update: { checkNow: async () => {} },
    shell: {
      openExternal: async (url: string) => {
        openedUrls.push(url);
      },
    },
  } satisfies Pick<
    OkDesktopBridge,
    | 'appVersion'
    | 'cliCommandName'
    | 'platform'
    | 'onUpdateManualCheck'
    | 'usesLegacyBetaInstallers'
  > & {
    config: Pick<OkDesktopBridge['config'], 'projectPath' | 'projectKind' | 'updateEligibility'>;
    state: Pick<OkDesktopBridge['state'], 'query'>;
    update: Pick<OkDesktopBridge['update'], 'checkNow'>;
    shell: Pick<OkDesktopBridge['shell'], 'openExternal'>;
  };
  return { bridge, openedUrls };
}
