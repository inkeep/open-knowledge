import type { z } from 'zod';
import type { OperationSelector, ToolOperation } from './definitions/derive.ts';
import {
  brainToolDefinitions,
  cloudMcpToolDefinitions,
  cloudMcpToolJsonSchemas,
} from './definitions.ts';
import { cloudMcpApiTools } from './generated/definitions.ts';
import { UPLOAD_READS_BY_INPUT } from './generated/extras/read-asset.ts';
import { generatedToolOf } from './generated/tools/operations.ts';
import { toolRow } from './generated/tools/registry.ts';
import { advertisedInputJsonSchema, advertisedOutputJsonSchema } from './shared/open-output.ts';

export type { OperationSelector, OperationSelectorField } from './definitions/derive.ts';
export {
  type OperationExposure,
  UNEXPOSED_OPERATIONS,
  type UnexposedOperation,
} from './unexposed-operations.ts';

function toolOperations(): Readonly<Record<string, readonly string[]>> {
  const grouped = brainToolDefinitions().flatMap(({ name, operations = [] }) => {
    const ids = operations.flatMap((entry) =>
      entry.operation !== undefined &&
      generatedToolOf(entry.operation.route.operationId) === undefined
        ? [entry.operation.route.operationId]
        : [],
    );
    return ids.length === 0 ? [] : [[name, [...new Set(ids)]] as const];
  });
  return Object.fromEntries(grouped);
}

export const TOOL_OPERATIONS = toolOperations();

export interface CloudMcpToolOperation {
  readonly op?: string;
  readonly when?: string;
  readonly selector?: OperationSelector;
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
}

export interface CloudMcpOnlyOperation {
  readonly op: string;
  readonly reason: string;
}

export interface CloudMcpToolEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly source:
    | { readonly kind: 'v1'; readonly operations: readonly CloudMcpToolOperation[] }
    | {
        readonly kind: 'mcp';
        readonly operations: readonly CloudMcpToolOperation[];
        readonly mcpOnly: readonly CloudMcpOnlyOperation[];
      };
  readonly inputSchema: z.core.JSONSchema.JSONSchema;
  readonly outputSchema: z.core.JSONSchema.JSONSchema;
}

let catalog: readonly CloudMcpToolEntry[] | undefined;

export function cloudMcpToolCatalog(): readonly CloudMcpToolEntry[] {
  catalog ??= build();
  return catalog;
}

function routeOf(route: { operationId: string; method: string; path: string }) {
  return { operationId: route.operationId, method: route.method, path: route.path };
}

function build(): readonly CloudMcpToolEntry[] {
  const derived = cloudMcpApiTools().map(({ name, ops, config }) => ({
    name,
    title: config.annotations.title,
    description: config.description,
    readOnly: config.annotations.readOnlyHint === true,
    source: {
      kind: 'v1' as const,
      operations: ops.map(({ op, route, joined }) => ({
        op,
        ...(joined === undefined ? {} : { selector: joined.selector }),
        ...routeOf(route),
      })),
    },
    inputSchema: advertisedInputJsonSchema(config.inputSchema),
    outputSchema: advertisedOutputJsonSchema(config.outputSchema),
  }));
  const operations = new Map(cloudMcpToolDefinitions().map((tool) => [tool.name, tool.operations]));
  const native = cloudMcpToolJsonSchemas().map((tool) => {
    const entries: readonly ToolOperation[] = [
      ...(operations.get(tool.name) ?? []),
      ...(toolRow(tool.name)?.projectHost?.answer === 'uploaded-file' ? UPLOAD_READS_BY_INPUT : []),
    ];
    const backed = entries.flatMap((entry) =>
      entry.operation !== undefined
        ? [
            {
              ...(entry.op === undefined ? {} : { op: entry.op }),
              ...(entry.when === undefined ? {} : { when: entry.when }),
              ...(entry.selector === undefined ? {} : { selector: entry.selector }),
              ...routeOf(entry.operation.route),
            },
          ]
        : [],
    );
    return {
      name: tool.name,
      title: tool.annotations.title,
      description: tool.description,
      readOnly: tool.annotations.readOnlyHint === true,
      source: {
        kind: 'mcp' as const,
        operations: backed,
        mcpOnly: entries.flatMap((entry) =>
          entry.mcpOnly !== undefined ? [{ op: entry.op, reason: entry.mcpOnly }] : [],
        ),
      },
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
    };
  });
  return [...native, ...derived].sort((a, b) => a.name.localeCompare(b.name));
}
