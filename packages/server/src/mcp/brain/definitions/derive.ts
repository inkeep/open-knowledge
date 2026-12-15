import type { PublicApiProcedure } from '@inkeep/openknowledge-core/public-api';
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { TitledToolAnnotations } from '../shared/result.ts';

type OperationMeta = PublicApiProcedure['meta'];

export type OperationSelectorField = string | { readonly field: string; readonly absent: true };

export type OperationSelector =
  | string
  | readonly [OperationSelectorField, OperationSelectorField, ...OperationSelectorField[]];

export type ToolOperation =
  | {
      readonly op?: string;
      readonly when?: string;
      readonly selector?: OperationSelector;
      readonly operation: PublicApiProcedure;
      readonly mcpOnly?: never;
      readonly effect?: never;
      readonly openWorld?: never;
    }
  | {
      readonly op: string;
      readonly mcpOnly: string;
      readonly effect: OperationMeta['effect'];
      readonly openWorld?: true;
      readonly when?: never;
      readonly selector?: never;
      readonly operation?: never;
    };

export type ToolOperations = readonly [ToolOperation, ...ToolOperation[]];

function operationFacts(entry: ToolOperation) {
  return entry.operation !== undefined
    ? {
        effect: entry.operation.meta.effect,
        idempotent: entry.operation.meta.idempotent === true,
        openWorld: false,
      }
    : { effect: entry.effect, idempotent: false, openWorld: entry.openWorld === true };
}

export function toolOperationReads(entry: ToolOperation): boolean {
  return operationFacts(entry).effect === 'read';
}

export function toolAnnotations(
  title: string,
  operations: ToolOperations,
  pins: Omit<ToolAnnotations, 'title'> = {},
): TitledToolAnnotations {
  const facts = operations.map(operationFacts);
  return {
    title,
    readOnlyHint: operations.every(toolOperationReads),
    destructiveHint: facts.some((fact) => ['update', 'delete', 'action'].includes(fact.effect)),
    idempotentHint: operations.every(
      (entry) => toolOperationReads(entry) || operationFacts(entry).idempotent,
    ),
    openWorldHint: facts.some((fact) => fact.openWorld),
    ...pins,
  };
}
