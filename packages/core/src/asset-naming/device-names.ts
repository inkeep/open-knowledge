const SUPERSCRIPT_DIGITS = ['\u00b9', '\u00b2', '\u00b3'];

const PORTABLE_RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_unused, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_unused, index) => `lpt${index + 1}`),
]);

const WINDOWS_RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
  ...PORTABLE_RESERVED_DEVICE_NAMES,
  'conin$',
  'conout$',
  'com0',
  'lpt0',
  ...SUPERSCRIPT_DIGITS.map((digit) => `com${digit}`),
  ...SUPERSCRIPT_DIGITS.map((digit) => `lpt${digit}`),
]);

export type HostNameRules = 'windows' | 'posix';

function deviceStemOf(name: string): string {
  const dot = name.indexOf('.');
  return (dot < 0 ? name : name.slice(0, dot)).toLowerCase();
}

export function isWindowsReservedDeviceName(name: string): boolean {
  return WINDOWS_RESERVED_DEVICE_NAMES.has(deviceStemOf(name).trimEnd());
}

export function isReservedDeviceNameOn(name: string, rules: HostNameRules): boolean {
  return rules === 'windows'
    ? isWindowsReservedDeviceName(name)
    : PORTABLE_RESERVED_DEVICE_NAMES.has(deviceStemOf(name));
}
