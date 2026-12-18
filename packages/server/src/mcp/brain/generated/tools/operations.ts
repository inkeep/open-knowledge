import {
  BrainSkillsWithoutContentListSchema,
  InvitationForYouPageSchema,
  InvitationPageSchema,
  listPublicApiProcedures,
  type PrefixTool,
  type PublicApiProcedure,
  publicApiContract,
  SentWorkspaceInvitationSchema,
  SKILL_UPDATE_FIELDS,
  SkillUpdateInputSchema,
  toolOfOperation,
  WorkspaceInvitationCreationSchema,
} from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';
import { toolOperationReads } from '../../definitions/derive.ts';
import { operationOutputJsonSchema } from '../../shared/open-output.ts';
import { UNEXPOSED_OPERATIONS } from '../../unexposed-operations.ts';
import { BUDGETED_ANSWERS } from '../extras/budgeted-answers.ts';
import { RECORD_ID_ANSWERS, UploadReadSchema } from '../extras/record-ids.ts';
import { withoutRetiredFields } from '../extras/retired-answer-fields.ts';
import { uploadCreateRequestId, uploadCreateSha256, uploadCreateTarget } from '../extras/upload.ts';
import { deriveOpName } from '../naming/derive-op.ts';
import {
  detailedApiInput,
  detailedParts,
  type KeyedOperation,
  keyedOperation,
  operationShape,
  opFields,
} from './input.ts';
import { TOOL_TABLE, type ToolRow, toolRow } from './registry.ts';

const FIXED_OUTPUTS: Readonly<Record<string, z.ZodType>> = {
  'workspaces.invitations.create': WorkspaceInvitationCreationSchema,
  'workspaces.invitations.update': SentWorkspaceInvitationSchema,
  'workspaces.invitations.list': InvitationPageSchema,
  'me.invitations.list': InvitationForYouPageSchema,
  'brains.skills.list': BrainSkillsWithoutContentListSchema,
  'brains.assets.lookup': UploadReadSchema,
  'brains.assets.get': UploadReadSchema,
};

const NARROWED_INPUTS: Readonly<Record<string, z.ZodRawShape>> = {
  'brains.uploads.create': {
    target: uploadCreateTarget,
    sha256: uploadCreateSha256,
    requestId: uploadCreateRequestId,
  },
};

const LINKED_ASSET_READ = { includeDownloadLink: true };

const FIXED_INPUTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'brains.assets.lookup': LINKED_ASSET_READ,
  'brains.assets.get': LINKED_ASSET_READ,
};

function fixedInput(entry: PublicApiProcedure): Readonly<Record<string, unknown>> {
  return { ...entry.meta.mcp?.fixed, ...FIXED_INPUTS[entry.path.join('.')] };
}

function hostedOutput(entry: PublicApiProcedure): z.ZodType {
  const path = entry.path.join('.');
  const output = FIXED_OUTPUTS[path] ?? entry.output;
  if (path === 'brains.uploads.create') return output;
  if (Object.keys(fixedInput(entry)).length > 0 && !(path in FIXED_OUTPUTS))
    throw new Error(
      `${entry.route.operationId} fixes input fields but has no output schema mapping.`,
    );
  return output;
}

export function timestampNamed(
  name: string,
  answer: Record<string, unknown>,
): Record<string, unknown> {
  if (name in answer || typeof answer.timestamp !== 'string') return answer;
  const { timestamp, ...named } = answer;
  return { ...named, [name]: timestamp };
}

export interface FederatedApiOperation {
  readonly op: string;
  readonly operation: PublicApiProcedure;
  readonly path: readonly string[];
  readonly route: PublicApiProcedure['route'];
  readonly read: boolean;
  readonly takesProject: boolean;
  readonly projectOptional: boolean;
  readonly projectScope: 'id' | 'selector';
  readonly apiInput: (input: Record<string, unknown>) => Record<string, unknown>;
  readonly keyedOperation: KeyedOperation | undefined;
  readonly unknownOutcomeAdvice?: string;
  readonly branch: z.ZodObject;
  readonly output: z.core.JSONSchema.JSONSchema;
  readonly fitAnswer: (answer: Record<string, unknown>) => Record<string, unknown>;
  readonly joined?: JoinedSelection;
}

export interface JoinedSelection {
  readonly selector: string;
  readonly selectors: readonly [string, string, ...string[]];
}

export function apiOperation(
  entry: PublicApiProcedure,
  op: string,
  row?: ToolRow,
): FederatedApiOperation {
  const mcp = entry.meta.mcp;
  const fixed = fixedInput(entry);
  const declared = operationShape(entry.input, fixed);
  const parts = entry.route.inputStructure === 'detailed' ? detailedParts(declared) : undefined;
  const path = entry.path.join('.');
  const shape: z.ZodRawShape = {
    ...(parts ? Object.assign({}, ...parts.map(([, fields]) => fields)) : declared),
    ...NARROWED_INPUTS[path],
  };
  const omit = [...(mcp?.omit ?? []), ...Object.keys(fixed)];
  const keyed = keyedOperation(entry.route.operationId, shape, omit);
  const keyHelp = entry.route.operationId === 'brains_site_pages_publish' ? 'publish' : keyed;
  const budgeted = BUDGETED_ANSWERS[path];
  const budgetFit =
    budgeted?.fit ?? RECORD_ID_ANSWERS[path] ?? ((answer: Record<string, unknown>) => answer);
  const retired = withoutRetiredFields(mcp?.retired);
  const fit = retired ? (answer: Record<string, unknown>) => budgetFit(retired(answer)) : budgetFit;
  const takesBrain = 'brainId' in shape && !omit.includes('brainId');
  const output = operationOutputJsonSchema(budgeted?.output ?? hostedOutput(entry));
  const answersAppliedAt = output.properties !== undefined && 'appliedAt' in output.properties;
  const fields = { kind: z.literal(op), ...opFields(shape, omit, keyHelp) };
  const description = mcp?.summary ?? entry.meta.description;
  return {
    op,
    operation: entry,
    path: entry.path,
    route: entry.route,
    read: toolOperationReads({ operation: entry }),
    takesProject: takesBrain,
    projectOptional: takesBrain && shape.brainId instanceof z.ZodOptional,
    projectScope: row?.projectIdOnly ? 'id' : 'selector',
    apiInput: (input) =>
      parts ? detailedApiInput(parts, { ...input, ...fixed }) : { ...input, ...fixed },
    keyedOperation: keyed,
    unknownOutcomeAdvice: row?.unknownOutcomeAdvice,
    branch:
      path === 'brains.skills.update'
        ? SkillUpdateInputSchema.safeExtend(fields).meta({
            description,
            anyOf: SKILL_UPDATE_FIELDS.map((field) => ({ required: [field] })),
          })
        : z.strictObject(fields).meta({ description }),
    output,
    fitAnswer: answersAppliedAt ? (answer) => fit(timestampNamed('appliedAt', answer)) : fit,
  };
}

function groupApiOperations(
  procedures: readonly PublicApiProcedure[],
): Map<string, FederatedApiOperation[]> {
  const byTool = new Map<string, FederatedApiOperation[]>();
  const serve = (row: ToolRow, entry: PublicApiProcedure) => {
    const op = apiOperation(
      entry,
      entry.meta.mcp?.op ?? deriveOpName(entry.route.operationId, row),
      row,
    );
    byTool.set(row.name, [...(byTool.get(row.name) ?? []), op]);
  };
  const rows: readonly ToolRow[] = TOOL_TABLE;
  for (const entry of procedures) {
    const row = generatedToolRowOf(entry.route.operationId);
    if (row !== undefined) serve(row, entry);
    for (const borrower of rows)
      if (borrower.alsoServes?.includes(entry.route.operationId)) serve(borrower, entry);
  }
  return new Map([...byTool].map(([tool, ops]) => [tool, withJoinedSelectors(tool, ops)]));
}

function withJoinedSelectors(
  tool: string,
  ops: readonly FederatedApiOperation[],
): FederatedApiOperation[] {
  const fieldsOf = (entry: FederatedApiOperation) =>
    Object.keys(entry.branch.shape).filter((key) => key !== 'kind');
  return ops.map((entry) => {
    const others = ops.filter((other) => other !== entry && other.op === entry.op);
    if (others.length === 0) return entry;
    const [selector, ...extra] = fieldsOf(entry).filter(
      (field) => !others.some((other) => fieldsOf(other).includes(field)),
    );
    const [second, ...rest] = others.flatMap((other) => {
      const [own] = fieldsOf(other).filter((field) => !fieldsOf(entry).includes(field));
      return own === undefined ? [] : [own];
    });
    if (selector === undefined || extra.length > 0 || second === undefined)
      throw new Error(
        `The ${tool} tool's ${entry.op} joins operations that are not each named by one field of their own.`,
      );
    return { ...entry, joined: { selector, selectors: [selector, second, ...rest] } };
  });
}

export function joinedSelectionRefusal(
  op: FederatedApiOperation,
  fields: Record<string, unknown>,
): string | undefined {
  if (op.joined === undefined) return undefined;
  const { selectors } = op.joined;
  const named = selectors.filter((field) => fields[field] !== undefined);
  if (named.length === 1) return undefined;
  const listed = selectors.map((field) => `\`${field}\``);
  return `\`${op.op}\` takes exactly one of ${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}; this call named ${named.length === 0 ? 'none' : named.map((field) => `\`${field}\``).join(' and ')}.`;
}

export function generatedToolRowOf(operationId: string): ToolRow | undefined {
  if (operationId in UNEXPOSED_OPERATIONS) return undefined;
  const tool = toolOfOperation(operationId);
  return tool === undefined ? undefined : toolRow(tool);
}

export function generatedToolOf(operationId: string): PrefixTool | undefined {
  return generatedToolRowOf(operationId)?.name;
}

let operationsByTool: ReadonlyMap<string, readonly FederatedApiOperation[]> | undefined;

export function apiOperationsOf(tool: string): readonly FederatedApiOperation[] {
  operationsByTool ??= groupApiOperations(listPublicApiProcedures(publicApiContract));
  return operationsByTool.get(tool) ?? [];
}

export function chosenOpKind(args: Record<string, unknown>): unknown {
  const op = args.op;
  return typeof op === 'object' && op !== null && 'kind' in op ? op.kind : undefined;
}

export interface OperationChoice {
  readonly name: string;
  readonly ops: readonly FederatedApiOperation[];
  readonly flat?: boolean;
}

export function chosenApiOperation(
  tool: OperationChoice,
  args: Record<string, unknown>,
): FederatedApiOperation | undefined {
  if (tool.flat) return tool.ops[0];
  const kind = chosenOpKind(args);
  if (kind === undefined) return undefined;
  const named = tool.ops.filter((entry) => entry.op === kind);
  const fields = typeof args.op === 'object' && args.op !== null ? args.op : {};
  return named.find(({ joined }) => joined !== undefined && joined.selector in fields) ?? named[0];
}

export function operationFields(
  tool: OperationChoice,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const { brain: _brain, op, ...flat } = args;
  if (tool.flat) return flat;
  if (typeof op !== 'object' || op === null) return {};
  const { kind: _kind, ...fields } = op as Record<string, unknown>;
  return fields;
}

export function joinedCallRefusal(
  tool: OperationChoice,
  args: Record<string, unknown>,
): string | undefined {
  const op = chosenApiOperation(tool, args);
  return op === undefined ? undefined : joinedSelectionRefusal(op, operationFields(tool, args));
}
