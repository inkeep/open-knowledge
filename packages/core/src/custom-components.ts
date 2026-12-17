import type { z } from 'zod';
import type {
  CustomComponentDiagnosticSchema,
  CustomComponentManifestEntrySchema,
  CustomComponentManifestSchema,
  DefaultComponentOverrideSchema,
  PropHideRuleSchema,
} from './schemas/custom-components.ts';

export { CUSTOM_COMPONENT_MANIFEST_VERSION } from './schemas/custom-components.ts';

export type CustomComponentJsonValue =
  | string
  | number
  | boolean
  | null
  | CustomComponentJsonValue[]
  | { [key: string]: CustomComponentJsonValue };

export type CustomComponentManifestEntry = z.infer<typeof CustomComponentManifestEntrySchema>;
export type CustomComponentManifest = z.infer<typeof CustomComponentManifestSchema>;
export type CustomComponentDiagnostic = z.infer<typeof CustomComponentDiagnosticSchema>;

export type DefaultComponentOverride = z.infer<typeof DefaultComponentOverrideSchema>;
export type PropHideRule = z.infer<typeof PropHideRuleSchema>;
