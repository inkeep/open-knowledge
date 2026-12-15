import { BRAIN_ACCESS_CAUSE_CODES } from './brain.ts';
import { causes } from './index.ts';

export const BRAIN_ACCESS_CAUSES = causes(...BRAIN_ACCESS_CAUSE_CODES);
