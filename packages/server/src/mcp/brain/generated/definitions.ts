import type { z } from 'zod';
import { toolOperationReads } from '../definitions/derive.ts';
import { type BrainToolDefinition, brainToolDefinitions } from '../definitions.ts';
import { advertisedInputJsonSchema, advertisedOutputJsonSchema } from '../shared/open-output.ts';
import { toolResult } from '../shared/tool-result.ts';
import { listsWorkspaceBrains } from './extras/brains-list.ts';
import {
  brainHostedOps,
  chosenExtra,
  cloudMcpTool,
  cloudMcpWithheldOps,
  cloudMcpWithholdsTool,
  type FederatedApiTool,
  generatedTool,
} from './tools/assemble.ts';
import { chosenApiOperation, chosenOpKind, joinedCallRefusal } from './tools/operations.ts';
import { BRAIN_GENERATED_TOOLS, TOOL_TABLE, toolRow } from './tools/registry.ts';

export { toolOperationReads } from '../definitions/derive.ts';
export { unscopedPagingError } from './extras/brains-list.ts';
export { EDIT_RETRY_ADVICE, type KeyedOperation, UNDO_RETRY_ADVICE } from './tools/input.ts';

const brainHosted = new Set(brainToolDefinitions().map((tool) => tool.name));

const generatedTools: readonly FederatedApiTool[] = TOOL_TABLE.flatMap(({ name }) => {
  const tool = generatedTool(name);
  return tool === undefined ? [] : [tool];
});

export const federatedApiTools: readonly FederatedApiTool[] = generatedTools.filter(
  ({ name }) => !brainHosted.has(name),
);

export function cloudMcpApiTools(): readonly FederatedApiTool[] {
  return federatedApiTools
    .filter(({ name }) => !cloudMcpWithholdsTool(name))
    .map(({ name }) => cloudMcpTool(name));
}

export function accountCloudMcpOperation(
  name: string,
  args: Record<string, unknown>,
): string | undefined {
  return generatedToolCall(name, args)?.extra?.standsFor;
}

export function isCloudMcpWithheldCall(name: string, args: Record<string, unknown>): boolean {
  const kind = chosenOpKind(args);
  return cloudMcpWithholdsTool(name) || cloudMcpWithheldOps(name).some((op) => op === kind);
}

function generatedToolCall(name: string, args: Record<string, unknown>) {
  const tool = generatedTools.find((entry) => entry.name === name);
  return tool === undefined
    ? undefined
    : { tool, extra: chosenExtra(tool, args), api: chosenApiOperation(tool, args) };
}

export interface CommandToolDefinition {
  readonly name: string;
  readonly config: Pick<
    BrainToolDefinition['config'],
    'description' | 'inputSchema' | 'annotations'
  >;
  readonly operations?: BrainToolDefinition['operations'];
}

export interface CommandToolJsonSchema {
  readonly name: string;
  readonly inputSchema: z.core.JSONSchema.JSONSchema;
  readonly outputSchema: z.core.JSONSchema.JSONSchema;
}

export function cloudApiToolDefinitions(): readonly CommandToolDefinition[] {
  return federatedApiTools;
}

export function isCloudApiCall(name: string, args: Record<string, unknown> = {}): boolean {
  if (name === 'brains' && listsWorkspaceBrains(args)) return true;
  const call = BRAIN_GENERATED_TOOLS.some((tool) => tool === name)
    ? undefined
    : generatedToolCall(name, args);
  return (
    call !== undefined &&
    call.extra === undefined &&
    (call.api !== undefined || call.tool.extras.length === 0) &&
    !isBrainHostedOp(name, args)
  );
}

export function isBrainHostedOp(name: string, args: Record<string, unknown> = {}): boolean {
  const kind = chosenOpKind(args);
  return brainHostedOps(name).some(({ op }) => op === kind);
}

export function isServableBrainHostedCall(name: string, args: Record<string, unknown>): boolean {
  return (
    isBrainHostedOp(name, args) &&
    generatedTool(name)?.config.inputSchema.safeParse(args).success === true
  );
}

export function isServableLocalOnlyCall(name: string, args: Record<string, unknown> = {}): boolean {
  const extra = generatedToolCall(name, args)?.extra;
  return extra?.localOnly !== undefined && extra.branch.safeParse(args.op).success;
}

export function toolCallReads(
  definition: CommandToolDefinition,
  args: Record<string, unknown>,
): boolean {
  const tool = generatedToolCall(definition.name, args)?.tool;
  const kind = tool?.flat ? undefined : (chosenOpKind(args) ?? tool?.defaultOp);
  const named = (definition.operations ?? []).filter((entry) => entry.op === kind);
  const flagged = named.filter((entry) => entry.when !== undefined && args[entry.when] === true);
  const selected = flagged.length > 0 ? flagged : named.filter((entry) => entry.when === undefined);
  return selected.length === 0
    ? definition.config.annotations.readOnlyHint === true
    : selected.every(toolOperationReads);
}

export function toolKeyedOperation(name: string, args: Record<string, unknown>) {
  return generatedToolCall(name, args)?.api?.keyedOperation;
}

export function isAccountApiTool(name: string, args: Record<string, unknown> = {}): boolean {
  if (name === 'brains' && listsWorkspaceBrains(args)) return true;
  const call = generatedToolCall(name, args);
  if (call === undefined || call.extra !== undefined) return false;
  return call.api === undefined
    ? !call.tool.takesProject
    : !call.api.takesProject || call.api.projectOptional;
}

let cloudApiJsonSchemas: readonly CommandToolJsonSchema[] | undefined;

export function cloudApiToolJsonSchemas(): readonly CommandToolJsonSchema[] {
  cloudApiJsonSchemas ??= federatedApiTools.map(({ name, config }) => ({
    name,
    inputSchema: advertisedInputJsonSchema(config.inputSchema),
    outputSchema: advertisedOutputJsonSchema(config.outputSchema),
  }));
  return cloudApiJsonSchemas;
}

export function isFileApiTool(name: string, args: Record<string, unknown> = {}): boolean {
  if (name === 'read_asset') return args.documentId !== undefined || args.reference !== undefined;
  return toolRow(name)?.projectIdOnly === true;
}

export function joinedSelectionToolRefusal(name: string, args: Record<string, unknown>) {
  const tool = generatedTool(name);
  const message = tool === undefined ? undefined : joinedCallRefusal(tool, args);
  return message === undefined
    ? undefined
    : toolResult({ error: { code: 'invalid-request', message, retryable: false } });
}
