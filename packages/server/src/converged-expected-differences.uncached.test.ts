import { OPEN_KNOWLEDGE_MCP_TOOLS } from '@inkeep/openknowledge-core';
import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import {
  type ConvergedExpectedDifferences,
  readConvergedExpectedDifferences,
} from '../../app/tests/stress/_helpers/converged-expected-differences.ts';
import { API_EXCEPTIONS, readPendingMigration } from './http/api-exceptions.test-helper.ts';

type SurfaceKind = ConvergedExpectedDifferences['surfaces'][number]['kind'];

const { surfaces } = readConvergedExpectedDifferences();

const EXISTING: Record<SurfaceKind, ReadonlySet<string>> = {
  operation: new Set(
    [
      ...listPublicApiProcedures(localApiContract),
      ...listPublicApiProcedures(publicApiContract),
    ].map((procedure) => procedure.route.operationId),
  ),
  route: new Set([...API_EXCEPTIONS.map(({ path }) => path), ...readPendingMigration().paths]),
  'mcp-tool': new Set<string>(OPEN_KNOWLEDGE_MCP_TOOLS),
};

describe("the converged host's expected-difference surfaces", () => {
  test('each name a surface the Node server still has, so a deleted surface leaves the list with it', () => {
    const gone = surfaces
      .filter(({ kind, name }) => !EXISTING[kind].has(name))
      .map(({ kind, name }) => `${kind} ${name}`);
    expect(gone).toEqual([]);
  });
});
