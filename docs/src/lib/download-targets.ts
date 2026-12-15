import {
  LINUX_DEB_ARM64_URL,
  LINUX_DEB_X64_URL,
  LINUX_RPM_ARM64_URL,
  LINUX_RPM_X64_URL,
  STABLE_DMG_URL,
  STABLE_WINDOWS_SETUP_ARM64_URL,
  STABLE_WINDOWS_SETUP_X64_URL,
} from './download-links';
import { type DownloadCta, downloadRouteForCta } from './site';

export type DetectedOs = 'macos' | 'windows' | 'linux' | 'unknown';

type DownloadOs = Exclude<DetectedOs, 'unknown'>;

type DownloadArch = 'arm64' | 'x64';

type DownloadFormat = 'dmg' | 'exe' | 'deb' | 'rpm';

export type DownloadTargetId =
  | 'macos-arm64'
  | 'windows-x64'
  | 'windows-arm64'
  | 'linux-deb-x64'
  | 'linux-deb-arm64'
  | 'linux-rpm-x64'
  | 'linux-rpm-arm64';

export interface DownloadTarget {
  id: DownloadTargetId;
  os: DownloadOs;
  arch: DownloadArch;
  format: DownloadFormat;
  label: string;
  assetUrl: string;
}

export const DOWNLOAD_TARGETS: readonly DownloadTarget[] = [
  {
    id: 'macos-arm64',
    os: 'macos',
    arch: 'arm64',
    format: 'dmg',
    label: 'macOS (Apple Silicon)',
    assetUrl: STABLE_DMG_URL,
  },
  {
    id: 'windows-x64',
    os: 'windows',
    arch: 'x64',
    format: 'exe',
    label: 'Windows (x64)',
    assetUrl: STABLE_WINDOWS_SETUP_X64_URL,
  },
  {
    id: 'windows-arm64',
    os: 'windows',
    arch: 'arm64',
    format: 'exe',
    label: 'Windows (Arm64)',
    assetUrl: STABLE_WINDOWS_SETUP_ARM64_URL,
  },
  {
    id: 'linux-deb-x64',
    os: 'linux',
    arch: 'x64',
    format: 'deb',
    label: 'Linux .deb (x64)',
    assetUrl: LINUX_DEB_X64_URL,
  },
  {
    id: 'linux-deb-arm64',
    os: 'linux',
    arch: 'arm64',
    format: 'deb',
    label: 'Linux .deb (Arm64)',
    assetUrl: LINUX_DEB_ARM64_URL,
  },
  {
    id: 'linux-rpm-x64',
    os: 'linux',
    arch: 'x64',
    format: 'rpm',
    label: 'Linux .rpm (x64)',
    assetUrl: LINUX_RPM_X64_URL,
  },
  {
    id: 'linux-rpm-arm64',
    os: 'linux',
    arch: 'arm64',
    format: 'rpm',
    label: 'Linux .rpm (Arm64)',
    assetUrl: LINUX_RPM_ARM64_URL,
  },
] as const;

const DOWNLOAD_PAGE_ORIGIN = 'https://openknowledge.ai';

export const DOWNLOAD_PAGE_HREF = `${DOWNLOAD_PAGE_ORIGIN}/download`;

function downloadPageHrefForCta(cta: DownloadCta): string {
  return `${DOWNLOAD_PAGE_HREF}?utm_content=${encodeURIComponent(cta)}`;
}

export const WEB_APP_HREF = '/docs/reference/cli';

export const WEB_APP_LABEL = 'Run in your browser (npm)';

export function targetById(id: DownloadTargetId): DownloadTarget {
  const target = DOWNLOAD_TARGETS.find((candidate) => candidate.id === id);
  if (!target) throw new Error(`Unknown download target: ${id}`);
  return target;
}

export function orderTargetsForOs(os: DetectedOs): readonly DownloadTarget[] {
  if (os === 'unknown') return DOWNLOAD_TARGETS;
  return [
    ...DOWNLOAD_TARGETS.filter((target) => target.os === os),
    ...DOWNLOAD_TARGETS.filter((target) => target.os !== os),
  ];
}

const MOBILE = /iphone|ipad|ipod|android|\bios\b|\bmobile\b/i;
const CHROME_OS = /\b(?:cros|chrome os|chromium os)\b/i;

export function classifyDownloadOs(input: string | null | undefined): DetectedOs {
  if (!input || MOBILE.test(input) || CHROME_OS.test(input)) return 'unknown';
  const mac = /\b(?:macintosh|mac|macos|macintel|darwin)\b/i.test(input);
  const windows = /\b(?:windows|win32|win64)\b/i.test(input);
  const linux = /\blinux\b/i.test(input);
  if (mac && !windows && !linux) return 'macos';
  if (windows && !mac && !linux) return 'windows';
  if (linux && !mac && !windows) return 'linux';
  return 'unknown';
}

export type DownloadPlatform = DetectedOs | 'macos-arm64' | 'macos-intel' | 'mobile';

type ArchitectureHint = { architecture?: string; bitness?: string };

type DownloadBrowser = Pick<Navigator, 'userAgent' | 'maxTouchPoints'> & {
  userAgentData?: {
    platform?: string;
    mobile?: boolean;
    getHighEntropyValues?: (hints: string[]) => Promise<ArchitectureHint>;
  };
};

export function readPlatformInput(
  { userAgent, maxTouchPoints, userAgentData }: DownloadBrowser,
  hint?: ArchitectureHint,
): DownloadPlatform {
  const platform = userAgentData?.platform;
  const input = platform ? `${platform} ${userAgent}` : userAgent;
  const os = classifyDownloadOs(input);
  if (userAgentData?.mobile || MOBILE.test(input) || (os === 'macos' && maxTouchPoints > 1)) {
    return 'mobile';
  }
  if (platform && os !== classifyDownloadOs(platform)) return 'unknown';
  if (os === 'macos') {
    const cpu = hint?.architecture?.toLowerCase();
    if (cpu === 'x86') return 'macos-intel';
    if (cpu === 'arm' && hint?.bitness === '64') return 'macos-arm64';
  }
  return os;
}

export async function readArchitectureHint({ userAgentData }: DownloadBrowser) {
  try {
    return await userAgentData?.getHighEntropyValues?.(['architecture', 'bitness']);
  } catch {
    return undefined;
  }
}

export function downloadLabelForOs(os: DetectedOs): string {
  switch (os) {
    case 'macos':
      return 'Download for Mac';
    case 'windows':
      return 'Download for Windows';
    case 'linux':
      return 'Download for Linux';
    default:
      return 'Download';
  }
}

export function targetQuery(target: DownloadTarget): string {
  return `os=${target.os}&arch=${target.arch}&format=${target.format}`;
}

export function downloadHrefForTarget(cta: DownloadCta, target: DownloadTarget): string {
  return `${downloadRouteForCta(cta)}&${targetQuery(target)}`;
}

export function downloadAction(
  cta: DownloadCta,
  platform: DownloadPlatform,
  variant: 'pill' | 'compact',
): { os: DetectedOs; label: string; href: string } {
  if (variant === 'pill' && platform === 'macos-arm64') {
    const target = targetById('macos-arm64');
    return {
      os: target.os,
      label: 'Download for Mac (Apple Silicon)',
      href: downloadHrefForTarget(cta, target),
    };
  }
  const os =
    platform === 'mobile'
      ? 'unknown'
      : platform === 'macos-arm64' || platform === 'macos-intel'
        ? 'macos'
        : platform;
  const desktopOnly = platform === 'mobile' || platform === 'macos-intel';
  return {
    os,
    label: variant === 'pill' && desktopOnly ? 'Desktop downloads' : downloadLabelForOs(os),
    href: downloadPageHrefForCta(cta),
  };
}

const SELECTORS = ['os', 'arch', 'format'] as const;

const SAFE_UTM_CONTENT = /^[a-z0-9-]{1,64}$/;

export function resolveTargetFromParams(params: URLSearchParams): DownloadTarget | null {
  if (SELECTORS.some((key) => params.getAll(key).length > 1)) return null;
  const os = params.get('os');
  const arch = params.get('arch');
  const format = params.get('format');
  if (os === null && arch === null && format === null) return targetById('macos-arm64');
  return (
    DOWNLOAD_TARGETS.find(
      (target) =>
        target.os === os &&
        (arch === null || target.arch === arch) &&
        (format === null || target.format === format),
    ) ?? null
  );
}

export function correctionPickerHref(params: URLSearchParams): string {
  const url = new URL(DOWNLOAD_PAGE_HREF);
  const sources = params.getAll('utm_content');
  if (sources.length === 1 && SAFE_UTM_CONTENT.test(sources[0])) {
    url.searchParams.set('utm_content', sources[0]);
  }
  for (const key of SELECTORS) {
    const values = params.getAll(key);
    if (values.length === 1 && DOWNLOAD_TARGETS.some((target) => target[key] === values[0])) {
      url.searchParams.set(key, values[0]);
    }
  }
  const os = url.searchParams.get('os');
  url.hash = os ? `all-builds-${os}` : 'all-builds';
  return url.href;
}
