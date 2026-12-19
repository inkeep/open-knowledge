import { ResourceIdSchemas } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import { localV1ServedProcedures } from '../../../../public-api/local-v1-routes.ts';
import {
  type ToolOperation,
  type ToolOperations,
  toolAnnotations,
} from '../../definitions/derive.ts';
import type { BrainToolDefinition } from '../../definitions.ts';
import {
  operationOutputJsonSchema,
  outputOfOperations,
  portableInput,
  withoutFields,
} from '../../shared/open-output.ts';
import {
  brainArg,
  brainSkillsField,
  optionalBrainArg,
  toolErrorSchema,
} from '../../shared/schemas.ts';
import type { HandWrittenOp } from '../extras/types.ts';
import { apiOperationsOf, chosenOpKind, type FederatedApiOperation } from './operations.ts';
import { TOOL_TABLE, type ToolRow, toolRow, toolTitle } from './registry.ts';

export interface FederatedApiTool {
  readonly name: string;
  readonly ops: readonly FederatedApiOperation[];
  readonly extras: readonly HandWrittenOp[];
  readonly defaultOp?: string;
  readonly flat: boolean;
  readonly takesProject: boolean;
  readonly operations: ToolOperations;
  readonly outputs: Readonly<Record<string, z.core.JSONSchema.JSONSchema>>;
  readonly config: {
    readonly description: string;
    readonly inputSchema: z.ZodObject;
    readonly outputSchema: z.ZodObject;
    readonly annotations: BrainToolDefinition['config']['annotations'];
    readonly withheldOps?: BrainToolDefinition['config']['withheldOps'];
  };
}

function uniqueOpNames(tool: string, names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new Error(`The ${tool} tool has two operations named ${name}.`);
    seen.add(name);
  }
}

interface OpGroup {
  readonly op: string;
  readonly members: readonly [FederatedApiOperation, ...FederatedApiOperation[]];
}

function opGroups(ops: readonly FederatedApiOperation[]): readonly OpGroup[] {
  const groups = new Map<string, OpGroup>();
  for (const entry of ops) {
    const group = groups.get(entry.op);
    groups.set(entry.op, {
      op: entry.op,
      members: group === undefined ? [entry] : [...group.members, entry],
    });
  }
  return [...groups.values()];
}

function groupBranch(row: ToolRow, { op, members }: OpGroup): z.ZodObject {
  const [first, ...rest] = members;
  if (rest.length === 0) return first.branch;
  const description = row.joinedOps?.[op];
  if (description === undefined)
    throw new Error(`The ${row.name} tool has two operations named ${op}.`);
  const fields = Object.fromEntries(
    members.flatMap(({ branch }) =>
      Object.entries(branch.shape)
        .filter(([key]) => key !== 'kind')
        .map(([key, field]) => [key, z.optional(field)] as const),
    ),
  );
  return z.strictObject({ kind: z.literal(op), ...fields }).meta({ description });
}

function alternatives(output: z.core.JSONSchema.JSONSchema): z.core.JSONSchema.JSONSchema[] {
  const { anyOf, ...rest } = output;
  return anyOf !== undefined && Object.keys(rest).length === 0
    ? anyOf.flatMap((branch) => (typeof branch === 'object' ? alternatives(branch) : []))
    : [output];
}

function groupOutput({ members }: OpGroup): z.core.JSONSchema.JSONSchema {
  const [first, ...rest] = members;
  if (rest.length === 0) return first.output;
  const outputs = [
    ...new Map(
      members
        .flatMap(({ output }) => alternatives(output))
        .map((output) => [JSON.stringify(output), output]),
    ).values(),
  ];
  const [only, ...others] = outputs;
  return only !== undefined && others.length === 0 ? only : { anyOf: outputs };
}

function extraOperation(
  tool: string,
  extra: HandWrittenOp,
  derived: readonly FederatedApiOperation[],
): ToolOperation {
  if (extra.standsFor === undefined)
    return {
      op: extra.op,
      mcpOnly: `${extra.op} has no Cloud API operation`,
      effect: extra.effect,
      ...(extra.openWorld ? { openWorld: true as const } : {}),
    };
  const replaced = derived.find(({ route }) => route.operationId === extra.standsFor);
  if (replaced === undefined)
    throw new Error(
      `The ${tool} tool's ${extra.op} stands for ${extra.standsFor}, which it does not serve.`,
    );
  return { op: extra.op, operation: replaced.operation };
}

export function assembleApiTool(
  row: ToolRow,
  derived: readonly FederatedApiOperation[],
  surface: 'local' | 'cloud' = 'local',
): FederatedApiTool {
  const { name, defaultOp, door } = row;
  const extras = (row.extras ?? []).filter(
    (extra) => surface === 'local' || extra.localOnly === undefined,
  );
  const description = [
    row.description,
    ...new Set(
      extras.flatMap(({ localOnly }) =>
        localOnly?.toolDescription === undefined ? [] : [localOnly.toolDescription],
      ),
    ),
  ].join(' ');
  const replaced = new Set(extras.flatMap(({ standsFor }) => (standsFor ? [standsFor] : [])));
  const ops = derived.filter(({ route }) => !replaced.has(route.operationId));
  const groups = opGroups(ops);
  uniqueOpNames(name, [...extras.map(({ op }) => op), ...groups.map(({ op }) => op)]);
  for (const extra of extras) {
    const kind = extra.branch.shape.kind;
    if (!(kind instanceof z.ZodLiteral) || !kind.values.has(extra.op))
      throw new Error(`The ${name} tool's ${extra.op} branch does not take kind ${extra.op}.`);
  }
  const defaultOutput = extras.find(({ op }) => op === defaultOp)?.output;
  if (defaultOp !== undefined && !(defaultOutput instanceof z.ZodObject))
    throw new Error(
      `The ${name} tool's default op ${defaultOp} is not one of its object-answering extras.`,
    );
  const [head, ...tail] = [
    ...extras.map(({ branch, cloudBranch }) =>
      surface === 'cloud' && cloudBranch !== undefined ? cloudBranch : branch,
    ),
    ...groups.map((group) => groupBranch(row, group)),
  ];
  const flat = extras.length === 0 && door === undefined && apiOperationsOf(name).length === 1;
  if (row.inputFields !== undefined && !flat)
    throw new Error(`The ${name} tool takes an op, so it cannot take inputFields.`);
  const [first, ...rest] = [
    ...extras.map((extra) => extraOperation(name, extra, derived)),
    ...ops.map(
      ({ op, operation, joined }): ToolOperation =>
        flat
          ? { operation }
          : { op, ...(joined === undefined ? {} : { selector: joined.selector }), operation },
    ),
  ];
  if (head === undefined || first === undefined)
    throw new Error(`The ${name} tool has no operations.`);
  const operations: ToolOperations = [first, ...rest];
  const takesBrain = ops.some((op) => op.takesProject);
  const brainOptional =
    extras.length === 0 && ops.every((op) => !op.takesProject || op.projectOptional);
  const thisMacOnly = new Set(surface === 'cloud' ? row.thisMacOnlyOutputFields : []);
  const hosted = (json: z.core.JSONSchema.JSONSchema) =>
    thisMacOnly.size === 0 ? json : (withoutFields(json, thisMacOnly) as typeof json);
  const outputs = Object.fromEntries([
    ...extras.map(({ op, output }) => [op, hosted(operationOutputJsonSchema(output))] as const),
    ...groups.map((group) => [group.op, hosted(groupOutput(group))] as const),
  ]);
  const brainId = ResourceIdSchemas.brain.describe(
    'The Cloud brain ID: the `brainId` that `list_my_shared` gives for a shared document. Brain names and aliases are not accepted.',
  );
  const project = takesBrain
    ? {
        brain: !row.projectIdOnly
          ? brainOptional
            ? optionalBrainArg
            : brainArg
          : ops.every((op) => op.takesProject) && extras.length === 0
            ? brainId
            : brainId
                .describe(
                  `${brainId.description} Omit it for the ops that take no brain: ${ops
                    .filter((op) => !op.takesProject)
                    .map((op) => op.op)
                    .join(', ')}.`,
                )
                .optional(),
      }
    : {};
  const op = z
    .discriminatedUnion('kind', [head, ...tail])
    .describe(
      defaultOp !== undefined
        ? `The operation to run. \`kind\` names it, and each kind takes the fields listed under it. Omit it to run \`${defaultOp}\`.`
        : door !== undefined
          ? 'The operation to run. `kind` names it, and each kind takes the fields listed under it. Omit it to use the fields outside `op`.'
          : 'The operation to run. `kind` names it, and each kind takes the fields listed under it.',
    );
  return {
    name,
    ops,
    extras,
    ...(defaultOp === undefined ? {} : { defaultOp }),
    flat,
    takesProject: takesBrain,
    operations,
    outputs,
    config: {
      description,
      inputSchema: portableInput(
        flat
          ? head.omit({ kind: true }).extend({ ...row.inputFields, ...project })
          : z.strictObject({
              ...(surface === 'cloud' && door !== undefined
                ? Object.fromEntries(
                    Object.entries(door.fields).filter(
                      ([field]) => !row.thisMacOnlyInputFields?.includes(field),
                    ),
                  )
                : door?.fields),
              op: defaultOp === undefined && door === undefined ? op : op.optional(),
              ...project,
            }),
      ),
      outputSchema: outputOfOperations(
        defaultOutput instanceof z.ZodObject
          ? defaultOutput
          : z.looseObject({
              ...door?.output.shape,
              error: toolErrorSchema.optional(),
              ...(row.projectSkills ? { brainSkills: brainSkillsField } : {}),
              ...row.outputFields,
            }),
        [...Object.values(outputs), ...(door?.answers ?? []).map(operationOutputJsonSchema)],
        hosted,
      ),
      annotations: toolAnnotations(toolTitle(name), operations, row.hints),
    },
  };
}

const assembled = new Map<string, FederatedApiTool>();

export function generatedTool(name: string): FederatedApiTool | undefined {
  const row = toolRow(name);
  if (row === undefined) return undefined;
  const built = assembled.get(name) ?? assembleApiTool(row, apiOperationsOf(name));
  assembled.set(name, built);
  return built;
}

const cloudAssembled = new Map<string, FederatedApiTool>();

function outsideServiceOps(name: string): readonly FederatedApiOperation[] {
  return apiOperationsOf(name).filter(
    ({ operation }) => operation.meta.reachesOutside !== undefined,
  );
}

export function cloudMcpWithholdsTool(name: string): boolean {
  const operations = apiOperationsOf(name);
  return (
    operations.length > 0 &&
    (toolRow(name)?.extras?.length ?? 0) === 0 &&
    outsideServiceOps(name).length === operations.length
  );
}

export function cloudMcpWithheldOps(name: string): readonly string[] {
  return cloudMcpWithholdsTool(name) ? [] : outsideServiceOps(name).map(({ op }) => op);
}

export function cloudMcpNarrowsTool(name: string): boolean {
  const row = toolRow(name);
  return (
    cloudMcpWithheldOps(name).length > 0 ||
    row?.thisMacOnlyOutputFields !== undefined ||
    row?.thisMacOnlyInputFields !== undefined ||
    row?.extras?.some(
      (extra) => extra.localOnly !== undefined || extra.cloudBranch !== undefined,
    ) === true
  );
}

export function cloudMcpTool(name: string): FederatedApiTool {
  const row = toolRow(name);
  const withheld = cloudMcpWithheldOps(name);
  if (row === undefined || !cloudMcpNarrowsTool(name)) return requiredGeneratedTool(name);
  const cached = cloudAssembled.get(name);
  if (cached !== undefined) return cached;
  const hosted = withheld.length === 0 ? undefined : row.hostedWithoutOutsideServices;
  if (withheld.length > 0 && hosted === undefined)
    throw new Error(
      `The ${name} tool needs a hosted description without ${withheld.map((op) => `\`${op}\``).join(', ')}, which reach an outside service.`,
    );
  const built = assembleApiTool(
    hosted === undefined
      ? row
      : { ...row, description: hosted.description, hints: { ...row.hints, ...hosted.hints } },
    apiOperationsOf(name).filter(({ op }) => !withheld.includes(op)),
    'cloud',
  );
  const tool =
    hosted === undefined
      ? built
      : {
          ...built,
          config: {
            ...built.config,
            withheldOps: Object.fromEntries(
              withheld.map((op) => [
                op,
                `\`${op}\` is not available on this connection, so nothing ran. ${hosted.advice}`,
              ]),
            ),
          },
        };
  cloudAssembled.set(name, tool);
  return tool;
}

export function cloudMcpServed(procedures: Iterable<string>): ReadonlySet<string> {
  const withheld = new Set(
    TOOL_TABLE.flatMap(({ name }) => outsideServiceOps(name).map(({ path }) => path.join('.'))),
  );
  return new Set([...procedures].filter((procedure) => !withheld.has(procedure)));
}

const EVERY_LOCAL_BRAIN_SERVES: ReadonlySet<string> = localV1ServedProcedures(new Set());

export function brainHostedOps(name: string): readonly FederatedApiOperation[] {
  return toolRow(name)?.projectHostsServedOps !== undefined
    ? requiredGeneratedTool(name).ops.filter(({ path }) =>
        EVERY_LOCAL_BRAIN_SERVES.has(path.join('.')),
      )
    : [];
}

export function brainHostedProcedures(): ReadonlySet<string> {
  return new Set(
    TOOL_TABLE.flatMap(({ name }) => brainHostedOps(name).map(({ path }) => path.join('.'))),
  );
}

const brainHostAssembled = new Map<string, FederatedApiTool>();

export function brainHostTool(name: string): FederatedApiTool | undefined {
  const row = toolRow(name);
  const served = row?.projectHostsServedOps;
  const ops = brainHostedOps(name);
  if (row === undefined || served === undefined || ops.length === 0) return undefined;
  const cached = brainHostAssembled.get(name);
  if (cached !== undefined) return cached;
  if (row.door !== undefined || row.projectHost !== undefined)
    throw new Error(
      `The ${name} tool hosts its served ops on a brain server, so it can take neither a door nor a project host answer.`,
    );
  const { extras, defaultOp: _defaultOp, projectHostsServedOps: _served, ...hosted } = row;
  const offered = new Set(ops.map(({ op }) => op));
  const withheld = [
    ...(extras ?? []).map(({ op }) => [op, served.listingAdvice] as const),
    ...requiredGeneratedTool(name).ops.map(({ op }) => [op, served.cloudAdvice] as const),
  ].filter(([op]) => !offered.has(op));
  const built = assembleApiTool({ ...hosted, description: served.description }, ops);
  const tool = {
    ...built,
    config: {
      ...built.config,
      withheldOps: Object.fromEntries(
        withheld.map(([op, advice]) => [
          op,
          `\`${op}\` is not available on this connection, so nothing ran. ${advice}`,
        ]),
      ),
    },
  };
  brainHostAssembled.set(name, tool);
  return tool;
}

export function requiredGeneratedTool(name: string): FederatedApiTool {
  const tool = generatedTool(name);
  if (tool === undefined) throw new Error(`The ${name} tool has no row in the tool table.`);
  return tool;
}

export function chosenExtra(
  tool: FederatedApiTool,
  args: Record<string, unknown>,
): HandWrittenOp | undefined {
  const kind = args.op === undefined ? tool.defaultOp : chosenOpKind(args);
  return tool.extras.find((extra) => extra.op === kind);
}
