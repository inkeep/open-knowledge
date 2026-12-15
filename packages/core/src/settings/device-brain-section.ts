import { brainKey } from '../names/keys.ts';
import type { BrainIdentity } from '../names/references.ts';

export const DEVICE_BRAIN_SECTIONS = ['brains'] as const;

export function deviceBrainSectionPath(brain: BrainIdentity): readonly string[] {
  return [...DEVICE_BRAIN_SECTIONS, brainKey(brain)];
}
