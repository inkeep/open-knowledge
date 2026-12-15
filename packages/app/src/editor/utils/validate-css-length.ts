import { t } from '@lingui/core/macro';

export type CssLengthValidationResult =
  | { valid: true }
  | { valid: false; reason: 'empty' | 'malformed-syntax' | 'unknown-unit' | 'negative' };

const CSS_NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?`;
const BARE_NUMBER = new RegExp(`^${CSS_NUMBER}$`, 'i');
const NUMBER_AND_UNIT = new RegExp(`^${CSS_NUMBER}[a-z%]*$`, 'i');

export function cssSizeValue(value: string): string {
  const trimmed = value.trim();
  return BARE_NUMBER.test(trimmed) ? `${trimmed}px` : trimmed;
}

export function validateCssLength(value: string): CssLengthValidationResult {
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, reason: 'empty' };
  if (CSS.supports('width', cssSizeValue(trimmed))) return { valid: true };
  if (!NUMBER_AND_UNIT.test(trimmed)) return { valid: false, reason: 'malformed-syntax' };
  if (trimmed.startsWith('-') && CSS.supports('width', cssSizeValue(trimmed.slice(1)))) {
    return { valid: false, reason: 'negative' };
  }
  return { valid: false, reason: 'unknown-unit' };
}

export function cssLengthValidationMessage(validation: CssLengthValidationResult): string | null {
  if (validation.valid) return null;
  switch (validation.reason) {
    case 'empty':
      return null;
    case 'malformed-syntax':
      return t`Enter a number (e.g. 100), a CSS length (e.g. 100px, 50%, 26rem) or a sizing value such as auto or calc(100% - 2rem).`;
    case 'unknown-unit':
      return t`Unknown CSS unit. Use a length such as 100px, 50% or 26rem.`;
    case 'negative':
      return t`Width and height can't be negative.`;
  }
}
