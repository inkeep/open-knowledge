import { elementName } from './jsx.mjs';
import { findAttribute, hasSpread, staticString } from './jsx-props.mjs';

const BUTTON_ELEMENTS = new Set(['Button', 'DialogAction', 'AlertDialogAction']);

export const MONOSPACE_VARIANTS = new Set(['default', 'outline-mono', 'ghost-mono', 'destructive']);

export const BESIDE_PRIMARY_FIX =
  'outline-mono or ghost-mono, or destructive for a Delete, Remove or Revoke action';

export function isButton(element) {
  return element.type === 'JSXElement' && BUTTON_ELEMENTS.has(elementName(element.openingElement));
}

export function variantOf(openingElement) {
  const attribute = findAttribute(openingElement, 'variant');
  if (attribute === null) {
    return hasSpread(openingElement) ? { known: false } : { known: true, value: 'default' };
  }
  const value = staticString(attribute.value);
  return value === null ? { known: false } : { known: true, value };
}

export function isPrimaryButton(element) {
  if (!isButton(element)) return false;
  const variant = variantOf(element.openingElement);
  return variant.known && variant.value === 'default';
}
