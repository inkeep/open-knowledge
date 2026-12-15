import type { z } from 'zod';
import { brainsTool } from './definitions/brains.ts';
import type { ToolOperations } from './definitions/derive.ts';
import { execToolConfig } from './definitions/exec.ts';
import {
  cloudMcpNarrowsTool,
  cloudMcpTool,
  requiredGeneratedTool,
} from './generated/tools/assemble.ts';
import type { BrainGeneratedTool } from './generated/tools/registry.ts';
import { advertisedInputJsonSchema, advertisedOutputJsonSchema } from './shared/open-output.ts';
import type { TitledToolAnnotations } from './shared/result.ts';

export { EXEC_REFUSAL_CODES } from './definitions/exec-refusals.ts';

export interface BrainToolDefinition {
  readonly name: string;
  readonly config: {
    readonly description: string;
    readonly inputSchema: z.ZodObject;
    readonly outputSchema: z.ZodObject;
    readonly annotations: TitledToolAnnotations;
    readonly withheldOps?: Readonly<Record<string, string>>;
  };
  readonly operations?: ToolOperations;
}

const generated = (name: BrainGeneratedTool) => {
  const tool = requiredGeneratedTool(name);
  return { name, config: tool.config, operations: tool.operations };
};

const definitions = [
  { name: 'brains', config: brainsTool.config, operations: brainsTool.operations },
  { name: 'exec', config: execToolConfig },
  generated('properties'),
  generated('versions'),
  generated('skills'),
  generated('search'),
  generated('comments'),
  generated('trash'),
  generated('upload'),
  generated('read_asset'),
  generated('links'),
  generated('settings'),
] as const satisfies readonly BrainToolDefinition[];

export type BrainToolName = (typeof definitions)[number]['name'];

export function brainToolDefinitions(): readonly BrainToolDefinition[] {
  return definitions;
}

type NamedToolDefinition = BrainToolDefinition & { readonly name: BrainToolName };

let cloudDefinitions: readonly NamedToolDefinition[] | undefined;

export function cloudMcpToolDefinitions(): readonly NamedToolDefinition[] {
  cloudDefinitions ??= definitions.map((definition) => {
    if (!cloudMcpNarrowsTool(definition.name)) return definition;
    const tool = cloudMcpTool(definition.name);
    return { name: definition.name, config: tool.config, operations: tool.operations };
  });
  return cloudDefinitions;
}

export interface BrainToolJsonSchema {
  readonly name: BrainToolName;
  readonly description: string;
  readonly inputSchema: z.core.JSONSchema.JSONSchema;
  readonly outputSchema: z.core.JSONSchema.JSONSchema;
  readonly annotations: TitledToolAnnotations;
}

function jsonSchemasOf(tools: readonly NamedToolDefinition[]): readonly BrainToolJsonSchema[] {
  return tools.map(({ name, config }) => ({
    name,
    description: config.description,
    inputSchema: advertisedInputJsonSchema(config.inputSchema),
    outputSchema: advertisedOutputJsonSchema(config.outputSchema),
    annotations: config.annotations,
  }));
}

let jsonSchemas: readonly BrainToolJsonSchema[] | undefined;

export function brainToolJsonSchemas(): readonly BrainToolJsonSchema[] {
  jsonSchemas ??= jsonSchemasOf(definitions);
  return jsonSchemas;
}

let cloudJsonSchemas: readonly BrainToolJsonSchema[] | undefined;

export function cloudMcpToolJsonSchemas(): readonly BrainToolJsonSchema[] {
  cloudJsonSchemas ??= jsonSchemasOf(cloudMcpToolDefinitions());
  return cloudJsonSchemas;
}
