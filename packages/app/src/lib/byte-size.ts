import {
  type ByteSizeParts,
  decimalByteSizeParts,
  fileSizeParts,
} from '@inkeep/openknowledge-core/utils/file-size';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';

type Translate = (message: MessageDescriptor) => string;

function withUnitLabel(parts: ByteSizeParts | undefined, translate: Translate): string {
  if (parts === undefined) return '';
  const { value } = parts;
  switch (parts.unit) {
    case 'B':
      return translate(msg`${value} B`);
    case 'KiB':
      return translate(msg`${value} KiB`);
    case 'MiB':
      return translate(msg`${value} MiB`);
    case 'GiB':
      return translate(msg`${value} GiB`);
    case 'TiB':
      return translate(msg`${value} TiB`);
    case 'KB':
      return translate(msg`${value} KB`);
    case 'MB':
      return translate(msg`${value} MB`);
    case 'GB':
      return translate(msg`${value} GB`);
    case 'TB':
      return translate(msg`${value} TB`);
  }
}

export function formatLocalizedFileSizeWith(
  bytes: number,
  translate: Translate,
  locale: string,
): string {
  return withUnitLabel(fileSizeParts(bytes, locale), translate);
}

export function formatLocalizedFileSize(bytes: number): string {
  return withUnitLabel(fileSizeParts(bytes, i18n.locale), (message) => t(message));
}

export function formatLocalizedDecimalByteSize(bytes: number): string {
  return withUnitLabel(decimalByteSizeParts(bytes, i18n.locale), (message) => t(message));
}
