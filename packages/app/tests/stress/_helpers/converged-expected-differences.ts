import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const ExpectedDifferenceFields = {
  reason: z.string().min(1),
  removedBy: z.string().min(1),
  owed: z.string().min(1).optional(),
};

const CapabilityValueSchema = z.union([z.boolean(), z.string().min(1)]);

export const ConvergedExpectedDifferencesSchema = z.strictObject({
  capabilities: z.array(
    z.strictObject({
      id: z.string().min(1),
      'store-backed': CapabilityValueSchema,
      ...ExpectedDifferenceFields,
    }),
  ),
  surfaces: z.array(
    z.strictObject({
      kind: z.enum(['operation', 'route', 'mcp-tool']),
      name: z.string().min(1),
      ...ExpectedDifferenceFields,
    }),
  ),
  behaviors: z.array(
    z.strictObject({
      id: z.string().min(1),
      ...ExpectedDifferenceFields,
    }),
  ),
});

export type ConvergedExpectedDifferences = z.infer<typeof ConvergedExpectedDifferencesSchema>;

const CONVERGED_EXPECTED_DIFFERENCES_PATH = fileURLToPath(
  new URL('../converged-expected-differences.json', import.meta.url),
);

export function readConvergedExpectedDifferences(): ConvergedExpectedDifferences {
  return ConvergedExpectedDifferencesSchema.parse(
    JSON.parse(readFileSync(CONVERGED_EXPECTED_DIFFERENCES_PATH, 'utf8')),
  );
}
