export const BROWSER_FAMILIES: readonly (readonly [
  family: RegExp,
  name: string,
  version: RegExp,
])[] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge', /\bEdg(?:e|A|iOS)?\/(\d+)/],
  [/\bOPR\//, 'Opera', /\bOPR\/(\d+)/],
  [/\bFirefox\/|\bFxiOS\//, 'Firefox', /\b(?:Firefox|FxiOS)\/(\d+)/],
  [
    /\b(?:Headless)?Chrome\/|\bCriOS\/|\bChromium\//,
    'Chrome',
    /\b(?:HeadlessChrome|Chrome|CriOS|Chromium)\/(\d+)/,
  ],
  [/\bSafari\//, 'Safari', /\bVersion\/(\d+)/],
];

export const OS_FAMILIES: readonly (readonly [family: RegExp, name: string])[] = [
  [/\b(?:iPhone|iPad|iPod)\b/, 'iOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bMacintosh\b|\bMac OS X\b/, 'macOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bLinux\b/, 'Linux'],
];

export function userAgentLabel(userAgent: string | null): string {
  const ua = userAgent ?? '';
  const browser = BROWSER_FAMILIES.find(([family]) => family.test(ua));
  const system = OS_FAMILIES.find(([family]) => family.test(ua))?.[1];
  const major = browser?.[2].exec(ua)?.[1];
  const named =
    browser === undefined ? 'Other' : major === undefined ? browser[1] : `${browser[1]} ${major}`;
  return system === undefined ? named : `${named} on ${system}`;
}
