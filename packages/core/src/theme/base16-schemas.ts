import * as z from 'zod';
import {
  BASE16_SLOT_ROLES,
  BASE16_SLOTS,
  type Base16Slot,
  containsNonWhitespace,
} from './base16.ts';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const paletteShape = Object.fromEntries(
  BASE16_SLOTS.map((slot) => [
    slot,
    z
      .string()
      .regex(HEX_COLOR_RE, 'must be a #rrggbb hex color')
      .meta({ description: `Color for ${BASE16_SLOT_ROLES[slot].replace(' — ', ': ')}.` }),
  ]),
) as Record<Base16Slot, z.ZodString>;

export const Base16PaletteSchema = z.object(paletteShape);

export const BASE16_VARIANTS = ['dark', 'light'] as const;

export const Base16VariantSchema = z.enum(BASE16_VARIANTS);

export const Base16MetadataStringSchema = z.string().min(1).refine(containsNonWhitespace, {
  error: 'must contain a non-whitespace character',
});
