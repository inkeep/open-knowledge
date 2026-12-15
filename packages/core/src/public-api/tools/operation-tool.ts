import { type PrefixTool, TOOL_CATALOG } from './catalog.ts';

const PREFIXES: readonly (readonly [PrefixTool, readonly string[]])[] = Object.entries(
  TOOL_CATALOG,
).flatMap(([tool, { prefixes }]) =>
  prefixes.map((prefix) => [tool as PrefixTool, prefix.split('_')] as const),
);

export function toolOfOperation(operationId: string): PrefixTool | undefined {
  const segments = operationId.split('_');
  let chosen: PrefixTool | undefined;
  let length = 0;
  for (const [tool, prefix] of PREFIXES) {
    if (prefix.length <= length || prefix.length > segments.length) continue;
    if (prefix.every((segment, index) => segments[index] === segment)) {
      chosen = tool;
      length = prefix.length;
    }
  }
  return chosen;
}

export function operationTag(operationId: string): PrefixTool {
  const tool = toolOfOperation(operationId);
  if (tool === undefined)
    throw new Error(
      `${operationId} falls under no prefix in TOOL_CATALOG, so it has no tool to be tagged with`,
    );
  return tool;
}
