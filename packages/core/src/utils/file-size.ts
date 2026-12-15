const BINARY_UNITS = ['KiB', 'MiB', 'GiB', 'TiB'] as const;
const DECIMAL_UNITS = ['KB', 'MB', 'GB', 'TB'] as const;

export type ByteSizeUnit = 'B' | (typeof BINARY_UNITS)[number] | (typeof DECIMAL_UNITS)[number];

export interface ByteSizeParts {
  readonly value: string;
  readonly unit: ByteSizeUnit;
}

function formatNumber(value: number, locale: string | undefined): string {
  if (locale === undefined || locale === '') return value.toFixed(1).replace(/\.0$/, '');
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(
    Number(value.toFixed(1)),
  );
}

function partsWithUnits(
  bytes: number,
  base: number,
  units: readonly ByteSizeUnit[],
  shown: (value: number) => number,
  locale: string | undefined,
): ByteSizeParts | undefined {
  if (!Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < base) {
    const value =
      locale === undefined || locale === '' ? String(bytes) : formatNumber(bytes, locale);
    return { value, unit: 'B' };
  }
  let value = bytes / base;
  let unitIdx = 0;
  while (shown(value) >= base && unitIdx < units.length - 1) {
    value /= base;
    unitIdx += 1;
  }
  const unit = units[unitIdx];
  if (unit === undefined) return undefined;
  return { value: formatNumber(value, locale), unit };
}

export function fileSizeParts(bytes: number, locale?: string): ByteSizeParts | undefined {
  return partsWithUnits(bytes, 1024, BINARY_UNITS, (value) => value, locale);
}

export function decimalByteSizeParts(bytes: number, locale?: string): ByteSizeParts | undefined {
  return partsWithUnits(bytes, 1000, DECIMAL_UNITS, (value) => Number(value.toFixed(1)), locale);
}

function joinParts(parts: ByteSizeParts | undefined): string {
  return parts === undefined ? '' : `${parts.value} ${parts.unit}`;
}

export function formatFileSize(bytes: number, locale?: string): string {
  return joinParts(fileSizeParts(bytes, locale));
}

export function formatDecimalByteSize(bytes: number, locale?: string): string {
  return joinParts(decimalByteSizeParts(bytes, locale));
}
