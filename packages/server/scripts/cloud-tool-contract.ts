import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative } from 'node:path';
import { argv } from 'node:process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import {
  appVersionMajor,
  CLOUD_API_DEPRECATION_DAYS,
  cloudAppFloor,
  compareAppVersions,
} from '@inkeep/openknowledge-core/cloud-constants';
import { CLOSED_RESPONSE_UNION, OPEN_UNION_KEY } from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';
import {
  PUBLIC_RELEASE_REMOTE,
  releasedAppMajor,
} from '../../../.github/scripts/resolve-cloud-app-version.mjs';
import {
  AppMajorReadError,
  appMajorsAt,
  breakingBump,
  isV1BetaLaunchWindow,
  undeclaredBreakAdvice,
  V1_BETA_LAUNCH_WINDOW,
} from '../../../scripts/app-majors.mjs';
import { preMovePath } from '../../../scripts/pre-move-path.mjs';
import { pathspecArgs } from '../../core/src/git-pathspec';
import { inlineSharedComponents } from '../../core/src/openapi-components.ts';
import { brainsTool, localBrainsTool } from '../src/mcp/brain/definitions/brains.ts';
import { brainToolDefinitions, cloudMcpToolJsonSchemas } from '../src/mcp/brain/definitions.ts';
import { deviceSettingsTool } from '../src/mcp/brain/device-settings.ts';
import { cloudMcpApiTools, federatedApiTools } from '../src/mcp/brain/generated/definitions.ts';
import {
  brainHostTool,
  cloudMcpTool,
  type FederatedApiTool,
} from '../src/mcp/brain/generated/tools/assemble.ts';
import { TOOL_TABLE } from '../src/mcp/brain/generated/tools/registry.ts';
import {
  advertisedInputJsonSchema,
  advertisedOutputJsonSchema,
  portableJsonSchema,
} from '../src/mcp/brain/shared/open-output.ts';
import {
  branchKind,
  compareUnionKinds,
  lostReplyScope,
  orderedReplyScope,
  replyFields,
  withReplySiblings,
} from './open-union-compat.ts';
import { GROUP_DEADLINE_EXIT, GROUP_DEADLINE_RUNNER } from './run-with-group-deadline.mjs';

export { V1_BETA_LAUNCH_WINDOW };

type Schema = Record<string, unknown>;

export interface ToolContract {
  readonly inputSchema: Schema;
  readonly outputSchema: Schema | null;
  readonly operationOutputs?: Record<string, Schema>;
  readonly annotations: Schema;
}

export interface CloudToolContract {
  readonly tools: Record<string, ToolContract>;
}

export interface AppMajors {
  readonly baseMajor: number;
  readonly launchWindow?: boolean;
  readonly declaresBreak: boolean;
  readonly countsCommittedChangesets: boolean;
}

const UNCOUNTED_COMMITTED_CHANGESETS =
  'Without --base, only a changeset this working tree adds since HEAD can declare a break; to count one already committed, run with --base=<the commit this change starts from>.';

export type ReadAppMajors = () => AppMajors;

const SNAPSHOT = fileURLToPath(new URL('../cloud-tool-contract.json', import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));

export interface SnapshotNames {
  readonly file: string;
  readonly regenerate: string;
  readonly subject: string;
}

const CLOUD_SNAPSHOT: SnapshotNames = {
  file: 'cloud-tool-contract.json',
  regenerate: 'pnpm --dir packages/server run cloud-contract:write',
  subject: 'Cloud tool',
};

export function staleSnapshot({ file, regenerate }: SnapshotNames): string {
  return `${file} is stale. Run: ${regenerate}`;
}

const SCHEMA_MAPS = new Set(['properties', '$defs', 'definitions', 'patternProperties']);
const SCHEMA_LISTS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SCHEMA_VALUES = new Set(['items', 'additionalProperties', 'propertyNames', 'not']);

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalize(schema: unknown, response = false): unknown {
  if (!isSchema(schema)) return schema;
  const child = (value: unknown) => normalize(value, response);
  const out: Schema = {};
  for (const key of Object.keys(schema).sort()) {
    const value = schema[key];
    if (key === 'description' || key === 'title' || key === '$schema') continue;
    if (SCHEMA_MAPS.has(key) && isSchema(value))
      out[key] = Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((name) => [name, child(value[name])]),
      );
    else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) out[key] = value.map(child);
    else if (SCHEMA_VALUES.has(key)) out[key] = child(value);
    else out[key] = value;
  }
  return response ? orderedReplyScope(out) : out;
}

const ANNOTATION_DIRECTIONS = [
  ['readOnlyHint', false, true],
  ['destructiveHint', true, false],
  ['idempotentHint', false, true],
  ['openWorldHint', true, false],
] as const;

function annotationsOf(annotations: object): Schema {
  const { title: _title, ...rest } = annotations as Schema;
  return normalize(rest) as Schema;
}

function operationOutputsOf(outputs: Readonly<Record<string, unknown>>): Record<string, Schema> {
  return Object.fromEntries(
    Object.entries(outputs).map(([op, schema]) => [op, normalize(schema) as Schema]),
  );
}

const OPERATION_OUTPUTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  Object.fromEntries(
    [cloudMcpTool(brainsTool.name), ...cloudMcpApiTools()].map((tool) => [tool.name, tool.outputs]),
  );

export function wordingDigest(...described: readonly unknown[]): string {
  const found: string[] = [];
  const visit = (value: unknown, wording: boolean): void => {
    if (typeof value === 'string') {
      if (wording) found.push(value);
    } else if (Array.isArray(value)) for (const entry of value) visit(entry, false);
    else if (isSchema(value))
      for (const [key, entry] of Object.entries(value))
        visit(entry, key === 'description' || key === 'title');
  };
  for (const value of described) visit(value, true);
  return createHash('sha256').update(JSON.stringify(found)).digest('hex').slice(0, 16);
}

export interface DescribedToolContract extends CloudToolContract {
  readonly descriptions: Record<string, string>;
}

export function buildLocalToolContract(): DescribedToolContract {
  const device = deviceSettingsTool().definition;
  const brains = localBrainsTool();
  const outputs = new Map([brains, ...federatedApiTools].map((tool) => [tool.name, tool.outputs]));
  const tools: Record<string, ToolContract> = {};
  const descriptions: Record<string, string> = {};
  const add = (
    key: string,
    config: FederatedApiTool['config'],
    operationOutputs?: FederatedApiTool['outputs'],
  ): void => {
    const input = advertisedInputJsonSchema(config.inputSchema);
    const output = advertisedOutputJsonSchema(config.outputSchema);
    tools[key] = {
      inputSchema: normalize(input) as Schema,
      outputSchema: normalize(output) as Schema,
      ...(operationOutputs === undefined
        ? {}
        : { operationOutputs: operationOutputsOf(operationOutputs) }),
      annotations: annotationsOf(config.annotations),
    };
    descriptions[key] = wordingDigest(
      config.description,
      config.annotations.title,
      input,
      output,
      operationOutputs,
    );
  };
  for (const { name, config } of [
    ...brainToolDefinitions().map((tool) =>
      tool.name === 'settings' ? device : tool.name === 'brains' ? brains : tool,
    ),
    ...federatedApiTools,
  ])
    add(`mcp ${name}`, config, outputs.get(name));
  for (const { name } of TOOL_TABLE) {
    const hosted = brainHostTool(name);
    if (hosted !== undefined) add(`mcp single-brain ${name}`, hosted.config, hosted.outputs);
  }
  return { tools, descriptions };
}

export function buildCloudToolContract(): CloudToolContract {
  const tools: Record<string, ToolContract> = {};
  const withOperations = (name: string, contract: ToolContract): ToolContract => {
    const outputs = OPERATION_OUTPUTS[name];
    return outputs === undefined
      ? contract
      : { ...contract, operationOutputs: operationOutputsOf(outputs) };
  };
  for (const tool of cloudMcpToolJsonSchemas())
    tools[tool.name] = withOperations(tool.name, {
      inputSchema: normalize(tool.inputSchema) as Schema,
      outputSchema: normalize(tool.outputSchema) as Schema,
      annotations: annotationsOf(tool.annotations),
    });
  for (const tool of cloudMcpApiTools())
    tools[tool.name] = withOperations(tool.name, {
      inputSchema: normalize(advertisedInputJsonSchema(tool.config.inputSchema)) as Schema,
      outputSchema: normalize(advertisedOutputJsonSchema(tool.config.outputSchema)) as Schema,
      annotations: annotationsOf(tool.config.annotations),
    });
  return {
    tools: Object.fromEntries(
      Object.keys(tools)
        .sort()
        .map((name) => [name, tools[name] as ToolContract]),
    ),
  };
}

function types(schema: Schema): Set<string> | undefined {
  const type = schema.type;
  if (typeof type === 'string') return new Set([type]);
  if (Array.isArray(type)) return new Set(type.map(String));
  return undefined;
}

function required(schema: Schema): Set<string> {
  return new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const LOWER_BOUNDS = ['minLength', 'minItems', 'minProperties'];
const UPPER_BOUNDS = ['maxLength', 'maxItems', 'maxProperties'];
const LIMITING_KEYWORDS = ['const', '$ref', 'anyOf', 'oneOf', 'allOf', 'not'] as const;

const NUMERIC_BOUNDS = [
  { sign: 1, inclusive: 'minimum', exclusive: 'exclusiveMinimum' },
  { sign: -1, inclusive: 'maximum', exclusive: 'exclusiveMaximum' },
] as const;

interface NumericBound {
  readonly key: string;
  readonly at: number;
  readonly exclusive: boolean;
}

function narrower(bound: NumericBound, than: NumericBound | undefined): boolean {
  return (
    than === undefined ||
    bound.at > than.at ||
    (bound.at === than.at && bound.exclusive && !than.exclusive)
  );
}

function strictestBound(
  schema: Schema,
  { sign, inclusive, exclusive }: (typeof NUMERIC_BOUNDS)[number],
): NumericBound | undefined {
  let strictest: NumericBound | undefined;
  for (const [key, isExclusive] of [
    [inclusive, false],
    [exclusive, true],
  ] as const) {
    const value = schema[key];
    if (typeof value !== 'number') continue;
    const bound = { key, at: sign * value, exclusive: isExclusive };
    if (narrower(bound, strictest)) strictest = bound;
  }
  return strictest;
}

function branchKey(branch: unknown): string | undefined {
  if (!isSchema(branch) || !isSchema(branch.properties)) return undefined;
  const tags = required(branch);
  const constants = Object.entries(branch.properties).flatMap(([name, value]) =>
    tags.has(name) && isSchema(value) && 'const' in value ? [[name, value.const]] : [],
  );
  return constants.length === 0 ? undefined : JSON.stringify(constants);
}

function matchesBranch(before: unknown, after: unknown): boolean {
  if (
    !isSchema(before) ||
    !isSchema(after) ||
    !isSchema(before.properties) ||
    !isSchema(after.properties)
  )
    return false;
  for (const { properties, counterparts, tags } of [
    { properties: before.properties, counterparts: after.properties, tags: required(before) },
    { properties: after.properties, counterparts: before.properties, tags: required(after) },
  ]) {
    for (const [name, property] of Object.entries(properties)) {
      if (!tags.has(name) || !isSchema(property) || !('const' in property)) continue;
      const counterpart = counterparts[name];
      if (
        !isSchema(counterpart) ||
        !('const' in counterpart) ||
        !same(property.const, counterpart.const)
      )
        return false;
    }
  }
  return true;
}

type Direction = 'input' | 'tool-output' | 'response';

function shown(value: unknown, absent = 'unbounded'): string {
  return value === undefined ? absent : JSON.stringify(value);
}

function deprecated(schema: unknown): boolean {
  return isSchema(schema) && schema.deprecated === true;
}

function addedVariant(path: string, branch: unknown): string {
  return `${path}: the ${branchKey(branch) ?? JSON.stringify(branch)} variant was added`;
}

function compareBranches(
  before: unknown[],
  after: unknown[],
  direction: Direction,
  path: string,
  breaks: string[],
  { retired, alternatives, closed }: { retired: boolean; alternatives: boolean; closed: boolean },
): void {
  const keys = before.map(branchKey);
  const keyed = keys.every((key) => key !== undefined) && new Set(keys).size === keys.length;
  if (keyed) {
    const covered = new Set<unknown>();
    for (const [index, branch] of before.entries()) {
      const matches = after.filter((candidate) => matchesBranch(branch, candidate));
      if (matches.length === 0) breaks.push(`${path}: the ${keys[index]} variant was removed`);
      else {
        const comparisons = matches.map((match) => {
          covered.add(match);
          const found: string[] = [];
          compareSchema(
            branch,
            match,
            direction,
            `${path}[${keys[index]}]`,
            found,
            retired,
            closed,
          );
          return found;
        });
        if (direction !== 'input') breaks.push(...new Set(comparisons.flat()));
        else if (!comparisons.some((found) => found.length === 0))
          breaks.push(...(comparisons[0] ?? []));
      }
    }
    if (direction !== 'input' && alternatives)
      for (const branch of after) if (!covered.has(branch)) breaks.push(addedVariant(path, branch));
    return;
  }
  if (before.length === after.length) {
    for (const [index, branch] of before.entries())
      compareSchema(branch, after[index], direction, `${path}[${index}]`, breaks, retired, closed);
    return;
  }
  for (const branch of before)
    if (!after.some((candidate) => same(candidate, branch)))
      breaks.push(`${path}: variant ${JSON.stringify(branch)} was removed or changed`);
  if (direction !== 'input' && alternatives)
    for (const branch of after)
      if (!before.some((candidate) => same(candidate, branch)))
        breaks.push(`${path}: variant ${JSON.stringify(branch)} was added or changed`);
}

function compareSchema(
  before: unknown,
  after: unknown,
  direction: Direction,
  path: string,
  breaks: string[],
  retired = false,
  insideClosedUnion = false,
): void {
  if (!isSchema(before) || !isSchema(after)) {
    if (!same(before, after))
      breaks.push(`${path}: changed from ${shown(before, 'none')} to ${shown(after, 'none')}`);
    return;
  }
  if (direction === 'response') {
    const loss = lostReplyScope(before, after);
    if (loss) breaks.push(`${path}: ${loss}`);
    const prior = replyFields(before);
    const next = replyFields(after);
    if (prior !== before || next !== after) {
      compareSchema(prior, next, direction, path, breaks, retired, insideClosedUnion);
      return;
    }
  }
  const oldTypes = types(before);
  const newTypes = types(after);
  if (oldTypes && newTypes) {
    const lost = [...oldTypes].filter((type) => !newTypes.has(type));
    const gained = [...newTypes].filter((type) => !oldTypes.has(type));
    if (lost.length > 0) breaks.push(`${path}: type no longer allows ${lost.join(', ')}`);
    if (direction !== 'input' && gained.length > 0)
      breaks.push(`${path}: type now also returns ${gained.join(', ')}`);
  } else if (!same(before.type, after.type))
    breaks.push(
      `${path}: type changed from ${shown(before.type, 'none')} to ${shown(after.type, 'none')}`,
    );
  if ('const' in before && !same(before.const, after.const))
    breaks.push(
      `${path}: constant changed from ${shown(before.const)} to ${shown(after.const, 'none')}`,
    );
  const prior = before.enum ?? before['x-extensible-enum'];
  if (Array.isArray(prior)) {
    const listed = after.enum ?? after['x-extensible-enum'];
    const next = Array.isArray(listed) ? listed : [];
    const removed = prior.filter((value) => !next.some((entry) => same(entry, value)));
    const unlimited =
      direction === 'input' &&
      !Array.isArray(listed) &&
      !LIMITING_KEYWORDS.some((keyword) => keyword in after);
    if (removed.length > 0 && !unlimited)
      breaks.push(`${path}: enum lost ${JSON.stringify(removed)}`);
  }
  if (direction === 'input') {
    const open = !Array.isArray(before.enum) && !('const' in before);
    if (open && Array.isArray(after.enum))
      breaks.push(`${path}: now limited to ${JSON.stringify(after.enum)}`);
    else if (open && 'const' in after)
      breaks.push(`${path}: now fixed to ${JSON.stringify(after.const)}`);
    if (!same(before.default, after.default))
      breaks.push(
        `${path}: default changed from ${shown(before.default, 'none')} to ${shown(after.default, 'none')}`,
      );
    for (const pair of NUMERIC_BOUNDS) {
      const next = strictestBound(after, pair);
      const old = strictestBound(before, pair);
      if (next !== undefined && narrower(next, old))
        breaks.push(
          `${path}: ${next.key} tightened to ${after[next.key]} (was ${old === undefined ? 'unbounded' : `${old.key} ${before[old.key]}`})`,
        );
    }
    for (const bound of LOWER_BOUNDS)
      if (typeof after[bound] === 'number' && !((before[bound] as number) >= after[bound]))
        breaks.push(`${path}: ${bound} tightened to ${after[bound]} (was ${shown(before[bound])})`);
    for (const bound of UPPER_BOUNDS)
      if (typeof after[bound] === 'number' && !((before[bound] as number) <= after[bound]))
        breaks.push(`${path}: ${bound} tightened to ${after[bound]} (was ${shown(before[bound])})`);
    if (!same(before.pattern, after.pattern) && after.pattern !== undefined)
      breaks.push(
        `${path}: pattern changed from ${shown(before.pattern, 'none')} to ${shown(after.pattern, 'none')}`,
      );
    if (before.additionalProperties !== false && after.additionalProperties === false)
      breaks.push(`${path}: no longer accepts extra properties`);
  }
  if (!same(before.$ref, after.$ref))
    breaks.push(
      `${path}: reference changed from ${shown(before.$ref, 'none')} to ${shown(after.$ref, 'none')}`,
    );
  const oldRequired = required(before);
  const newRequired = required(after);
  for (const map of ['properties', '$defs', 'definitions'] as const) {
    const oldMap = isSchema(before[map]) ? before[map] : {};
    const newMap = isSchema(after[map]) ? after[map] : {};
    for (const [name, schema] of Object.entries(oldMap)) {
      const at = `${path}.${name}`;
      if (!(name in newMap)) {
        const keptAnswer = direction !== 'input' && map === 'properties' && oldRequired.has(name);
        if (!(retired && deprecated(schema)) || keptAnswer) breaks.push(`${at}: removed`);
        continue;
      }
      compareSchema(schema, newMap[name], direction, at, breaks, retired);
    }
  }
  const oldProperties = isSchema(before.properties) ? before.properties : {};
  for (const name of newRequired)
    if (direction === 'input' && !oldRequired.has(name))
      breaks.push(
        `${path}.${name}: ${name in oldProperties ? 'made required' : 'new required property'}`,
      );
  for (const name of oldRequired)
    if (direction !== 'input' && !newRequired.has(name))
      breaks.push(`${path}.${name}: no longer always returned`);
  for (const key of ['items', 'additionalProperties', 'propertyNames'] as const)
    if (isSchema(before[key]))
      compareSchema(before[key], after[key], direction, `${path}.${key}`, breaks, retired);
  if (direction === 'input')
    for (const key of ['additionalProperties', 'unevaluatedProperties'] as const)
      if ((before[key] === true || before[key] === undefined) && isSchema(after[key]))
        compareSchema({}, after[key], direction, `${path}.${key}`, breaks, retired);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const previous = before[key];
    if (!Array.isArray(previous)) continue;
    const current: unknown[] = Array.isArray(after[key]) ? after[key] : [];
    const at = `${path}.${key}`;
    const alternatives = key !== 'allOf';
    const closed =
      insideClosedUnion ||
      before[CLOSED_RESPONSE_UNION] === true ||
      after[CLOSED_RESPONSE_UNION] === true;
    const context = { retired, alternatives, closed };
    const open = before[OPEN_UNION_KEY] === true;
    const change =
      alternatives && direction !== 'input' && (open || (direction === 'response' && closed))
        ? compareUnionKinds(previous, current, { open, choice: key, direction })
        : undefined;
    if (change) {
      const found = change.breaks.map((reason) => `${at}: ${reason}`);
      if (direction === 'response' && change.match) {
        for (const [index, branch] of change.surviving.entries())
          compareSchema(
            branch,
            change.match.retained[index],
            direction,
            `${at}[${branchKey(branch) ?? index}]`,
            found,
            retired,
            closed,
          );
      } else {
        compareBranches(
          change.surviving,
          change.match ? change.match.retained : change.current,
          direction,
          at,
          found,
          context,
        );
      }
      const acceptsNewKinds = direction === 'response' && !closed && after[OPEN_UNION_KEY] === true;
      if (change.match)
        for (const branch of change.match.added)
          if (!acceptsNewKinds || branchKind(branch) === null) found.push(addedVariant(at, branch));
      breaks.push(...new Set(found));
      continue;
    }
    compareBranches(previous, current, direction, at, breaks, context);
  }
}

const COMPONENT_REF = '#/components/schemas/';
const UNFOLLOWED_REF = `: this check does not follow references outside ${COMPONENT_REF}`;
const MISPLACED_REF = ': this check cannot use a schema reference at this position';

function inlineRefs(
  schema: unknown,
  defs: Schema,
  response: boolean,
  open: ReadonlySet<string> = new Set(),
): unknown {
  const inline = (child: unknown) => inlineRefs(child, defs, response, open);
  if (Array.isArray(schema)) return schema.map(inline);
  if (!isSchema(schema)) return schema;
  const inlineFields = (fields: Schema) =>
    Object.fromEntries(
      Object.entries(fields)
        .filter(([key]) => key !== '$defs')
        .map(([key, value]) => [key, inline(value)]),
    );
  const ref = typeof schema.$ref === 'string' ? schema.$ref : undefined;
  if (ref?.startsWith(COMPONENT_REF)) {
    const name = ref.slice(COMPONENT_REF.length);
    if (!open.has(name) && isSchema(defs[name])) {
      const { $ref: _ref, ...rest } = schema;
      const active = new Set([...open, name]);
      if (response)
        return withReplySiblings(
          inlineRefs(defs[name], defs, response, active),
          inlineFields(rest),
        );
      return inlineRefs({ ...defs[name], ...rest }, defs, response, active);
    }
  }
  return inlineFields(schema);
}

function typeUnions(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(typeUnions);
  if (!isSchema(schema)) return schema;
  const out = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [key, typeUnions(value)]),
  );
  const { anyOf: branches, ...rest } = out;
  const typeOnly =
    Array.isArray(branches) &&
    branches.every(
      (branch) =>
        isSchema(branch) && Object.keys(branch).length === 1 && typeof branch.type === 'string',
    );
  if (out.type !== undefined || !typeOnly) return out;
  return { ...rest, type: branches.map((branch) => (branch as Schema).type) };
}

function resolved(schema: Schema | null): Schema | null {
  if (schema === null) return null;
  return typeUnions(portableJsonSchema(schema)) as Schema;
}

function withoutAlternatives(schema: Schema | null): Schema | null {
  if (schema === null) return null;
  const { anyOf: _operations, ...rest } = schema;
  return rest;
}

export function contractBreaks(before: CloudToolContract, after: CloudToolContract): string[] {
  const breaks: string[] = [];
  for (const [name, tool] of Object.entries(before.tools)) {
    const next = after.tools[name];
    if (!next) {
      breaks.push(`${name}: tool removed or renamed`);
      continue;
    }
    compareSchema(
      resolved(tool.inputSchema),
      resolved(next.inputSchema),
      'input',
      `${name} input`,
      breaks,
    );
    const perOperation = tool.operationOutputs !== undefined;
    if (tool.outputSchema)
      compareSchema(
        resolved(perOperation ? withoutAlternatives(tool.outputSchema) : tool.outputSchema),
        resolved(perOperation ? withoutAlternatives(next.outputSchema) : next.outputSchema),
        'tool-output',
        `${name} output`,
        breaks,
      );
    for (const [op, output] of Object.entries(tool.operationOutputs ?? {})) {
      const after = next.operationOutputs?.[op];
      if (after !== undefined)
        compareSchema(
          resolved(output),
          resolved(after),
          'tool-output',
          `${name} ${op} output`,
          breaks,
        );
    }
    for (const [hint, fallback, safe] of ANNOTATION_DIRECTIONS) {
      const was = (tool.annotations[hint] ?? fallback) as boolean;
      const now = (next.annotations[hint] ?? fallback) as boolean;
      if (was !== now && now !== safe) breaks.push(`${name}: ${hint} changed to ${now}`);
    }
  }
  return breaks;
}

export interface PublicApiDocument {
  readonly paths?: Record<string, Record<string, unknown>>;
  readonly components?: { readonly schemas?: Schema; readonly securitySchemes?: Schema };
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[];
}

function schemeRequirement(scheme: unknown): unknown {
  if (Array.isArray(scheme)) return scheme.map(schemeRequirement);
  if (!isSchema(scheme)) return scheme;
  return Object.fromEntries(
    Object.entries(scheme)
      .filter(([key]) => key !== 'description')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [
        key,
        key === 'scopes' && isSchema(value) ? Object.keys(value).sort() : schemeRequirement(value),
      ]),
  );
}

function requirementOf(document: PublicApiDocument, name: string): string {
  return (
    JSON.stringify(schemeRequirement(document.components?.securitySchemes?.[name])) ?? 'undefined'
  );
}

function securitySchemeBreaks(
  before: PublicApiDocument,
  after: PublicApiDocument,
  used: ReadonlySet<string>,
): string[] {
  return [...used].sort().flatMap((name) => {
    const was = requirementOf(before, name);
    const now = requirementOf(after, name);
    return was === now ? [] : [`security scheme ${name}: changed from ${was} to ${now}`];
  });
}

function credentialRequirement(
  credential: string,
  before: PublicApiDocument,
  after: PublicApiDocument,
): string {
  return credential
    .split(' + ')
    .map((name) => {
      const now = requirementOf(after, name);
      return now === requirementOf(before, name) ? name : `${name}=${now}`;
    })
    .join(' + ');
}

function acceptedCredentials(operation: Schema, document: PublicApiDocument): Set<string> {
  const requirements = Array.isArray(operation.security)
    ? operation.security
    : (document.security ?? []);
  return new Set(
    requirements.filter(isSchema).map((requirement) => Object.keys(requirement).sort().join(' + ')),
  );
}

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'query']);

function publicApiSchema(
  schema: unknown,
  document: PublicApiDocument,
  direction: Direction,
): unknown {
  const response = direction === 'response';
  return normalize(inlineRefs(schema, document.components?.schemas ?? {}, response), response);
}

function parametersOf(item: Schema, operation: Schema): Map<string, Schema> {
  const listed = [
    ...(Array.isArray(item.parameters) ? item.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ];
  return new Map(
    listed.filter(isSchema).map((parameter) => [`${parameter.in} ${parameter.name}`, parameter]),
  );
}

function contentOf(body: unknown): Schema {
  return isSchema(body) && isSchema(body.content) ? body.content : {};
}

const OPENAPI_MAPS = new Set(['responses', 'headers', 'callbacks', 'content', 'encoding']);

function collectRefs(
  value: unknown,
  visit: (ref: unknown, inSchema: boolean) => void,
  schema = true,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectRefs(entry, visit, schema);
    return;
  }
  if (!isSchema(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$ref') visit(entry, schema);
    else if (key === 'example') continue;
    else if (key === 'examples' || (!schema && key === 'links')) {
      if (!schema && isSchema(entry))
        for (const member of Object.values(entry))
          if (isSchema(member) && Object.hasOwn(member, '$ref')) visit(member.$ref, false);
    } else if (schema && ['default', 'const', 'enum'].includes(key)) continue;
    else if (
      isSchema(entry) &&
      (schema ? SCHEMA_MAPS.has(key) || key === 'dependentSchemas' : OPENAPI_MAPS.has(key))
    ) {
      if (!schema && typeof entry.$ref === 'string') visit(entry.$ref, false);
      for (const child of Object.values(entry)) collectRefs(child, visit, schema);
    } else collectRefs(entry, visit, schema || key === 'schema' || key === 'itemSchema');
  }
}

function validateStableSnapshot(api: PublicApiDocument): void {
  function object(value: unknown, at: string): Schema {
    if (!isSchema(value)) throw new ContractReadError(`invalid ${at}`);
    return value;
  }
  const paths = object(object(api, 'document').paths, 'paths');
  const components: Schema = api.components ?? {};
  const refs = new Set<unknown>();
  const collectSchema = (node: unknown) => collectRefs(node, (ref) => refs.add(ref));
  function resolve(
    value: unknown,
    at: string,
    kind?: 'parameters' | 'responses' | 'headers' | 'schemas',
  ): Schema {
    let node = object(value, at);
    const seen = new Set<string>();
    while (Object.hasOwn(node, '$ref')) {
      const ref = node.$ref;
      const prefix = `#/components/${kind}/`;
      if (!kind || typeof ref !== 'string' || !ref.startsWith(prefix))
        throw new ContractReadError(`unsupported reference ${String(ref)} at ${at}`);
      if (seen.has(ref)) throw new ContractReadError(`circular reference ${ref} at ${at}`);
      seen.add(ref);
      const name = ref.slice(prefix.length);
      const group = components[kind];
      if (
        !name ||
        name.includes('/') ||
        !isSchema(group) ||
        !Object.hasOwn(group, name) ||
        !isSchema(group[name])
      )
        throw new ContractReadError(`unresolved reference ${ref} at ${at}`);
      node = group[name];
      if (kind === 'schemas') collectSchema(node);
    }
    return node;
  }
  function content(holder: Schema, at: string): void {
    if (holder.schema !== undefined) collectSchema(object(holder.schema, `schema at ${at}`));
    if (holder.content === undefined) return;
    for (const [type, value] of Object.entries(object(holder.content, `content at ${at}`))) {
      const media = resolve(value, `${at} ${type}`);
      for (const key of ['schema', 'itemSchema'])
        if (media[key] !== undefined) collectSchema(object(media[key], `${key} at ${at} ${type}`));
    }
  }
  function parameters(holder: Schema, at: string): void {
    if (holder.parameters === undefined) return;
    if (!Array.isArray(holder.parameters))
      throw new ContractReadError(`invalid parameters at ${at}`);
    for (const value of holder.parameters) {
      const parameter = resolve(value, at, 'parameters');
      if (typeof parameter.name !== 'string' || typeof parameter.in !== 'string')
        throw new ContractReadError(`invalid parameter at ${at}`);
      content(parameter, at);
    }
  }
  for (const [path, value] of Object.entries(paths)) {
    const item = resolve(value, `path item at ${path}`);
    parameters(item, path);
    for (const [method, entry] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method)) continue;
      const at = `${method.toUpperCase()} ${path}`;
      const op = resolve(entry, `operation at ${at}`);
      parameters(op, at);
      if (op.requestBody !== undefined) content(resolve(op.requestBody, `request at ${at}`), at);
      if (op.responses === undefined) continue;
      for (const [status, response] of Object.entries(object(op.responses, `responses at ${at}`))) {
        const where = `response ${status} at ${at}`;
        const reply = resolve(response, where, 'responses');
        content(reply, where);
        if (reply.headers !== undefined)
          for (const header of Object.values(object(reply.headers, `headers at ${where}`)))
            content(resolve(header, where, 'headers'), where);
      }
    }
  }
  for (const ref of refs) resolve({ $ref: ref }, 'schema', 'schemas');
}

export function publicApiBreaks(
  sharedBefore: PublicApiDocument,
  sharedAfter: PublicApiDocument,
): string[] {
  const before = inlineSharedComponents(sharedBefore);
  const after = inlineSharedComponents(sharedAfter);
  const breaks: string[] = [];
  for (const document of [before, after]) {
    const unresolved = new Set<string>();
    collectRefs(
      document.paths,
      (ref, inSchema) => {
        const text = String(ref).replaceAll(/[\r\n]/g, ' ');
        if (typeof ref !== 'string' || !ref.startsWith(COMPONENT_REF))
          unresolved.add(text + UNFOLLOWED_REF);
        else if (!inSchema) unresolved.add(text + MISPLACED_REF);
      },
      false,
    );
    breaks.push(...unresolved);
  }
  const compare = (old: unknown, next: unknown, direction: Direction, path: string): void =>
    compareSchema(
      publicApiSchema(old, before, direction),
      publicApiSchema(next, after, direction),
      direction,
      path,
      breaks,
      true,
    );
  const usedSchemes = new Set<string>();
  for (const [path, item] of Object.entries(before.paths ?? {}))
    for (const [method, operation] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method) || !isSchema(operation)) continue;
      const at = `${method.toUpperCase()} ${path}`;
      const nextItem = after.paths?.[path];
      const next = nextItem?.[method];
      if (!isSchema(next) || !isSchema(nextItem)) {
        if (operation.deprecated !== true) breaks.push(`${at}: operation removed or moved`);
        continue;
      }
      const oldCredentials = acceptedCredentials(operation, before);
      const newCredentials = acceptedCredentials(next, after);
      for (const credential of oldCredentials)
        if (newCredentials.has(credential))
          for (const scheme of credential.split(' + ')) usedSchemes.add(scheme);
      const nowAccepted = `(now ${[...newCredentials]
        .sort()
        .map((credential) => credentialRequirement(credential, before, after))
        .join(' | ')})`;
      if (oldCredentials.size === 0 && newCredentials.size > 0)
        breaks.push(`${at} security: now requires a credential ${nowAccepted}`);
      if (newCredentials.size > 0)
        for (const credential of oldCredentials)
          if (!newCredentials.has(credential))
            breaks.push(`${at} security: ${credential} no longer accepted ${nowAccepted}`);
      const oldParameters = parametersOf(item, operation);
      const newParameters = parametersOf(nextItem, next);
      for (const [key, parameter] of oldParameters) {
        const match = newParameters.get(key);
        if (match === undefined) {
          if (
            parameter.deprecated !== true &&
            !deprecated(publicApiSchema(parameter.schema, before, 'input'))
          )
            breaks.push(`${at} parameter ${key}: removed`);
          continue;
        }
        if (match.required === true && parameter.required !== true)
          breaks.push(`${at} parameter ${key}: made required`);
        compare(parameter.schema, match.schema, 'input', `${at} parameter ${key}`);
      }
      for (const [key, parameter] of newParameters)
        if (!oldParameters.has(key) && parameter.required === true)
          breaks.push(`${at} parameter ${key}: new required parameter`);
      const oldBody = isSchema(operation.requestBody) ? operation.requestBody : {};
      const newBody = isSchema(next.requestBody) ? next.requestBody : {};
      if (newBody.required === true && oldBody.required !== true)
        breaks.push(`${at}: request body now required`);
      const newRequestContent = contentOf(newBody);
      for (const [type, media] of Object.entries(contentOf(oldBody))) {
        const match = newRequestContent[type];
        if (!isSchema(match)) {
          breaks.push(`${at} request ${type}: no longer accepted`);
          continue;
        }
        compare(
          isSchema(media) ? media.schema : undefined,
          match.schema,
          'input',
          `${at} request ${type}`,
        );
      }
      const oldResponses = isSchema(operation.responses) ? operation.responses : {};
      const newResponses = isSchema(next.responses) ? next.responses : {};
      for (const [status, response] of Object.entries(oldResponses)) {
        if (!status.startsWith('2')) continue;
        if (!(status in newResponses)) {
          breaks.push(`${at} response ${status}: removed`);
          continue;
        }
        const newContent = contentOf(newResponses[status]);
        for (const [type, media] of Object.entries(contentOf(response))) {
          const match = newContent[type];
          if (!isSchema(match)) {
            breaks.push(`${at} response ${status} ${type}: no longer returned`);
            continue;
          }
          compare(
            isSchema(media) ? media.schema : undefined,
            match.schema,
            'response',
            `${at} response ${status}`,
          );
        }
      }
    }
  breaks.push(...securitySchemeBreaks(before, after, usedSchemes));
  return breaks;
}

export type ReleaseRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'failed'; readonly message: string }
  | {
      readonly kind: 'found';
      readonly tag: string;
      readonly document: string;
      readonly baseline?: 'stable';
    };

function releaseNamed(release: { readonly tag: string; readonly baseline?: 'stable' }): string {
  return release.baseline === 'stable'
    ? `${release.tag}, the newest stable OpenKnowledge release`
    : `${release.tag}, the latest released OpenKnowledge Cloud app`;
}

const RETIRE_ADVICE = `To retire an operation, declare it with procedure({ ..., deprecated: true, deprecatedAt: "YYYY-MM-DD", sunset: "YYYY-MM-DD" }), naming any replacing operation as replacement; to retire a field or query parameter, give it .meta(deprecatedUntil("YYYY-MM-DD")). Set the sunset at least ${CLOUD_API_DEPRECATION_DAYS.beta} days ahead for a beta operation or ${CLOUD_API_DEPRECATION_DAYS.stable} days for a stable one, ship a stable OpenKnowledge release built from that change, and remove it once the sunset date has passed: the check compares with the newest stable release, so it allows the removal only once that release marks it deprecated. A required response field cannot be retired: keep returning it. CI does not check whether that release still calls it, so move its callers off it first.`;

export type BreakMode = 'refuse' | 'report';

const REPORTED_NOT_REFUSED = 'Reported, not refused: a change that lands on main refuses them.';
const LAUNCH_REPORT =
  'Reported, not refused, during the temporary v1-beta launch window. Older clients may be incompatible.';

export type AcceptedBreaks = Readonly<Record<string, readonly string[]>>;

export type NewestStable =
  | { readonly kind: 'read'; readonly tag: string; readonly major: number }
  | { readonly kind: 'failed'; readonly message: string };

export function readNewestStable(
  read: () => { readonly major: number; readonly tag: string } = () =>
    releasedAppMajor(listPublicReleaseTags()),
): NewestStable {
  try {
    const { major, tag } = read();
    return { kind: 'read', major, tag };
  } catch (failure) {
    return {
      kind: 'failed',
      message: failure instanceof Error ? failure.message : String(failure),
    };
  }
}

function reportedBeforeV1(tag: string, base: string | undefined): string {
  const scope =
    base === undefined
      ? 'This list holds every break between this tree and the newest Cloud release, and some may already be on main.'
      : `This list holds only the breaks this change adds since ${base}.`;
  return `Reported, not refused: the newest public stable tag is ${tag}, which is 0.x. ${scope} A pull request declares only the breaks it introduces, with a changeset named \`breaking-<name>.md\`, which check:v1-compat checks against the pull request's base; during the beta such a break lands whole, with no deprecation or old shape kept beside the new one. Once a v1.x stable tag exists, this check refuses these breaks.`;
}

function alreadyOnBase(lines: readonly string[], base: string, tag: string): string {
  return `${lines.length} Cloud API (/v1) changes already on ${base} break ${tag}, so this change is not refused for them:\n${bullet(lines)}\nA run with no base, such as Inertia's on main or a local pnpm check, compares the whole tree.`;
}

export interface PublicApiBase {
  readonly ref: string;
  readonly document: PublicApiDocument;
  readonly accepted: AcceptedBreaks;
  readonly approval?: { readonly releaseTag: string; readonly apiBreaks: readonly string[] };
}

function acknowledgedOnBase(base: PublicApiBase, tag: string): Set<string> {
  return new Set([
    ...(base.accepted[tag] ?? []),
    ...(base.approval?.releaseTag === tag ? base.approval.apiBreaks : []),
  ]);
}

function refusedFromV1(stable: NewestStable, against: string): string {
  return stable.kind === 'failed'
    ? `Refused: the newest public stable tag could not be read, so this check cannot tell whether a v1.x stable tag exists. ${stable.message}`
    : `Refused: the newest public stable tag is ${stable.tag}, so a change that lands on main may not break ${against}.`;
}

const greenfieldApprovalSchema = z
  .strictObject({
    version: z.literal(1),
    decision: z.string().min(1),
    reason: z.string().min(1),
    review: z.url(),
    releaseTag: z.string().regex(/^v\d+\.\d+\.\d+-cloud\.\d+(?:\.\d+)?$/),
    toolBaselineSha256: z.string().regex(/^[a-f0-9]{64}$/),
    apiBaselineSha256: z.string().regex(/^[a-f0-9]{64}$/),
    toolBreaks: z.array(z.string().min(1)),
    apiBreaks: z.array(z.string().min(1)),
  })
  .refine((approval) => approval.toolBreaks.length > 0 || approval.apiBreaks.length > 0, {
    message: 'A greenfield approval must name at least one tool or API break',
  });

export type GreenfieldApproval = z.infer<typeof greenfieldApprovalSchema>;

export function parseGreenfieldApproval(source: string): GreenfieldApproval {
  return greenfieldApprovalSchema.parse(JSON.parse(source));
}

export function checkGreenfieldApproval(
  approval: GreenfieldApproval,
  release: ReleaseRead,
  toolBaseline: string,
  currentTools: CloudToolContract,
  currentApi: PublicApiDocument,
  accepted: AcceptedBreaks = {},
): string | null {
  if (release.kind !== 'found' || release.tag !== approval.releaseTag)
    return 'Greenfield approval does not match the latest readable Cloud release.';
  const digest = (source: string) => createHash('sha256').update(source).digest('hex');
  if (
    digest(toolBaseline) !== approval.toolBaselineSha256 ||
    digest(release.document) !== approval.apiBaselineSha256
  )
    return 'Greenfield approval does not match the immutable released contract hashes.';
  const acceptedApi = new Set(accepted[approval.releaseTag] ?? []);
  const overlap = approval.apiBreaks.filter((line) => acceptedApi.has(line));
  if (overlap.length > 0)
    return `Greenfield approval lists API changes that ${ACCEPTED_BREAKS_PATH} also accepts as safe:\n${bullet(overlap)}\nA change is either an intentional break or an accepted non-break; remove it from one of the two files.`;
  const exact = (found: readonly string[], approved: readonly string[]) =>
    found.length === approved.length &&
    new Set(approved).size === approved.length &&
    found.every((line) => approved.includes(line));
  if (
    !exact(
      contractBreaks(JSON.parse(toolBaseline) as CloudToolContract, currentTools),
      approval.toolBreaks,
    ) ||
    !exact(
      publicApiBreaks(JSON.parse(release.document) as PublicApiDocument, currentApi).filter(
        (line) => !acceptedApi.has(line),
      ),
      approval.apiBreaks,
    )
  )
    return 'Greenfield approval does not match the exact intentional contract breaks. Review a new decision before changing its scope.';
  return null;
}

export class AcceptedBreaksUnreadableError extends Error {
  override name = 'AcceptedBreaksUnreadableError';
}

function greenfieldRefusalMessage(approvalPath: string, error: unknown): string {
  if (error instanceof AcceptedBreaksUnreadableError) return error.message;
  return `Greenfield approval ${approvalPath} refused: ${(error as Error).message}`;
}

export type GreenfieldResolution =
  | {
      readonly kind: 'resolved';
      readonly approval: GreenfieldApproval | undefined;
      readonly notice: string | undefined;
    }
  | { readonly kind: 'refused'; readonly refusal: string; readonly notice: string | undefined };

export interface GreenfieldInputs {
  readonly approvalPath: string;
  readonly readRecord: () => string;
  readonly readToolBaseline: (tag: string) => GitResult;
  readonly release: ReleaseRead;
  readonly tools: CloudToolContract;
  readonly api: PublicApiDocument;
  readonly accepted: AcceptedBreaks | string;
}

export function resolveGreenfieldApproval(inputs: GreenfieldInputs): GreenfieldResolution {
  const baselines = new Map<string, GitResult>();
  const readToolBaseline = (tag: string): GitResult => {
    const read = baselines.get(tag) ?? inputs.readToolBaseline(tag);
    baselines.set(tag, read);
    return read;
  };
  let notice: string | undefined;
  try {
    const recorded = parseGreenfieldApproval(inputs.readRecord());
    notice = inactiveGreenfieldApprovalMessage(recorded, inputs.release);
    const approval = activeGreenfieldApproval(
      recorded,
      inputs.release,
      readToolBaseline,
      inputs.tools,
      inputs.api,
      inputs.accepted,
    );
    return { kind: 'resolved', approval, notice };
  } catch (error) {
    return {
      kind: 'refused',
      refusal: greenfieldRefusalMessage(inputs.approvalPath, error),
      notice,
    };
  }
}

export function activeGreenfieldApproval(
  approval: GreenfieldApproval,
  release: ReleaseRead,
  readToolBaseline: (tag: string) => GitResult,
  tools: CloudToolContract,
  api: PublicApiDocument,
  accepted: AcceptedBreaks | string = {},
): GreenfieldApproval | undefined {
  if (release.kind === 'failed') throw new Error(release.message);
  if (release.kind !== 'found' || release.tag !== approval.releaseTag) return undefined;
  if (typeof accepted === 'string') throw new AcceptedBreaksUnreadableError(accepted);
  const baseline = readToolBaseline(approval.releaseTag);
  if (!baseline.ok) throw new Error(`Cannot read released tool contract: ${baseline.stderr}`);
  const problem = checkGreenfieldApproval(approval, release, baseline.stdout, tools, api, accepted);
  if (problem !== null) throw new Error(problem);
  return approval;
}

export function inactiveGreenfieldApprovalMessage(
  approval: GreenfieldApproval,
  release: ReleaseRead,
): string | undefined {
  if (
    release.kind === 'failed' ||
    (release.kind === 'found' && release.tag === approval.releaseTag)
  )
    return undefined;
  return `Greenfield approval for ${approval.releaseTag} is inactive: ${release.kind === 'found' ? `the /v1 baseline release is ${release.tag}` : 'no Cloud release is tagged'}. Ordinary compatibility checks apply. Remove the superseded record when those checks pass; otherwise obtain a new explicit decision.`;
}

export function needsLatestCloudRelease(
  check: boolean,
  approvalExists: boolean,
  mode: BreakMode,
): boolean {
  return mode === 'refuse' && (check || approvalExists);
}

export function checkPublicApi(
  release: ReleaseRead,
  current: PublicApiDocument,
  accepted: AcceptedBreaks | string = {},
  intentional: readonly string[] = [],
  newestStable?: () => NewestStable,
  base?: PublicApiBase,
  { launchWindow = false } = {},
): { readonly status: 'current' | 'reported' | 'breaking'; readonly message: string } {
  if (typeof accepted === 'string') return { status: 'breaking', message: accepted };
  if (release.kind === 'failed') return { status: 'breaking', message: release.message };
  if (release.kind === 'none')
    return {
      status: 'current',
      message: 'No OpenKnowledge Cloud release is tagged, so no released app uses the Cloud API.',
    };
  let document: PublicApiDocument;
  try {
    document = JSON.parse(release.document) as PublicApiDocument;
  } catch (error) {
    return {
      status: 'breaking',
      message: `${PUBLIC_API_SNAPSHOT_PATH} at ${release.tag} is not valid JSON (${(error as Error).message}), so the Cloud API could not be compared with that release.`,
    };
  }
  if (release.baseline === 'stable') {
    const snapshots: [string, PublicApiDocument][] = [
      [release.tag, document],
      ['working tree', current],
    ];
    if (base) snapshots.push([base.ref, base.document]);
    for (const [source, api] of snapshots) {
      try {
        validateStableSnapshot(api);
      } catch (failure) {
        if (!(failure instanceof ContractReadError)) throw failure;
        return {
          status: 'breaking',
          message:
            `Cannot compare ${PUBLIC_API_SNAPSHOT_PATH} at ${source}: ${failure.message}.`.replaceAll(
              /[\r\n]/g,
              ' ',
            ),
        };
      }
    }
  }
  const acknowledged = new Set([...(accepted[release.tag] ?? []), ...intentional]);
  const found = publicApiBreaks(document, current);
  const baseAcknowledged =
    base === undefined ? new Set<string>() : acknowledgedOnBase(base, release.tag);
  const baseFindings = base === undefined ? [] : publicApiBreaks(document, base.document);
  const onBase = new Set(baseFindings.filter((entry) => !baseAcknowledged.has(entry)));
  const introduced = found.filter((entry) => !onBase.has(entry));
  const mustCompare =
    release.baseline === 'stable' ? [...new Set([...found, ...baseFindings])] : introduced;
  const uncompared = mustCompare.filter(
    (entry) => entry.endsWith(UNFOLLOWED_REF) || entry.endsWith(MISPLACED_REF),
  );
  const scope = base && release.baseline === 'stable' ? ` (working tree and base ${base.ref})` : '';
  if (uncompared.length > 0)
    return {
      status: 'breaking',
      message: `Refused: part of the Cloud API could not be compared with ${release.tag}${scope}, whatever the newest stable tag is and whatever ${ACCEPTED_BREAKS_PATH} or a greenfield record acknowledges:\n${bullet(uncompared)}\nInline unsupported references. Use ${COMPONENT_REF} only for schemas.`,
    };
  const breaks = introduced.filter((entry) => !acknowledged.has(entry));
  const inheritedLines = found.filter((entry) => onBase.has(entry) && !acknowledged.has(entry));
  const inherited =
    base === undefined || inheritedLines.length === 0
      ? undefined
      : alreadyOnBase(inheritedLines, base.ref, release.tag);
  const withInherited = (message: string) =>
    inherited === undefined ? message : `${message}\n${inherited}`;
  if (breaks.length > 0) {
    const since = base === undefined ? '' : ` since ${base.ref}`;
    const listing = `These Cloud API (/v1) changes${since} break ${releaseNamed(release)}:\n${bullet(breaks)}`;
    const advice = `Keep the old operation or field working and add the new one alongside it. ${RETIRE_ADVICE} If a change is safe and this check cannot tell (a widened pattern), add its line, without the bullet, to the "${release.tag}" list in ${ACCEPTED_BREAKS_PATH}.`;
    const refusal = `${listing}\n${advice}`;
    if (newestStable === undefined) return { status: 'breaking', message: withInherited(refusal) };
    const stable = newestStable();
    if (
      stable.kind === 'read' &&
      release.baseline === 'stable' &&
      stable.tag === release.tag &&
      isV1BetaLaunchWindow(stable.major, launchWindow)
    )
      return { status: 'reported', message: withInherited(`${listing}\n${LAUNCH_REPORT}`) };
    if (stable.kind === 'read' && stable.major === 0)
      return {
        status: 'reported',
        message: withInherited(`${listing}\n${reportedBeforeV1(stable.tag, base?.ref)}`),
      };
    return {
      status: 'breaking',
      message: withInherited(`${refusal}\n${refusedFromV1(stable, release.tag)}`),
    };
  }
  if (inherited !== undefined) return { status: 'reported', message: inherited };
  if (intentional.length > 0)
    return {
      status: 'current',
      message: `The Cloud API intentionally breaks ${release.tag}: ${intentional.length} changes authorized by the reviewed greenfield decision. This is not backward compatibility.`,
    };
  const waived = found.length === 0 ? '' : ` ${found.length} accepted in ${ACCEPTED_BREAKS_PATH}.`;
  return {
    status: 'current',
    message: `The Cloud API is compatible with ${releaseNamed(release)}.${waived}`,
  };
}

export interface OutputStreams {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly githubActions: boolean;
}

export function writeReport(streams: OutputStreams, message: string): void {
  streams.stdout(`${message}\n`);
  if (streams.githubActions) streams.stdout(`::warning::${workflowCommandData(message)}\n`);
}

export function writeCheckOutcomes(
  result: ReturnType<typeof checkContract>,
  api: ReturnType<typeof checkPublicApi> | undefined,
  streams: OutputStreams,
  names: SnapshotNames = CLOUD_SNAPSHOT,
): boolean {
  const stale = staleSnapshot(names);
  for (const outcome of api === undefined ? [result] : [result, api])
    if (outcome.status === 'reported') writeReport(streams, outcome.message);
    else (outcome.status === 'current' ? streams.stdout : streams.stderr)(`${outcome.message}\n`);
  if (result.status === 'reported') {
    streams.stderr(`${stale}\n`);
    if (streams.githubActions) streams.stderr(`::error::${workflowCommandData(stale)}\n`);
  }
  return result.status === 'current' && (api === undefined || api.status !== 'breaking');
}

export function serializeContract(contract: CloudToolContract): string {
  return `${JSON.stringify(contract, null, 2)}\n`;
}

export function bullet(lines: readonly string[]): string {
  return lines.map((line) => `  - ${line}`).join('\n');
}

export function closedOutputs(contract: CloudToolContract): string[] {
  const found: string[] = [];
  const visit = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      for (const [index, item] of node.entries()) visit(item, `${path}[${index}]`);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const record = node as Record<string, unknown>;
    if (record.additionalProperties === false) found.push(`${path}: additionalProperties is false`);
    if (Array.isArray(record.enum)) found.push(`${path}: closed enum`);
    for (const [key, value] of Object.entries(record)) visit(value, `${path}.${key}`);
  };
  for (const [name, tool] of Object.entries(contract.tools))
    visit(tool.outputSchema, `${name} output`);
  return found;
}

export function checkContract(
  committed: string | undefined,
  current: CloudToolContract,
  readMajors: ReadAppMajors,
  intentional: readonly string[] = [],
  mode: BreakMode = 'refuse',
  names: SnapshotNames = CLOUD_SNAPSHOT,
): {
  readonly status: 'current' | 'stale' | 'allowed' | 'reported' | 'breaking';
  readonly message: string;
} {
  const { file, regenerate, subject } = names;
  const serialized = serializeContract(current);
  if (committed === undefined)
    return { status: 'stale', message: `${file} is missing. Run: ${regenerate}` };
  const before = JSON.parse(committed) as CloudToolContract;
  const found = contractBreaks(before, current);
  const breaks = found.filter((line) => !intentional.includes(line));
  const approved = found.filter((line) => intentional.includes(line));
  if (breaks.length === 0 && approved.length > 0) {
    const majors = readMajors();
    if (!majors.declaresBreak)
      return {
        status: 'breaking',
        message: `These ${subject} changes are approved in cloud-greenfield-approval.json, but this change declares no break:\n${bullet(approved)}\n${undeclaredBreakAdvice(majors.baseMajor)}`,
      };
  }
  if (breaks.length > 0) {
    const majors = readMajors();
    const { baseMajor, countsCommittedChangesets } = majors;
    if (!majors.declaresBreak) {
      const listing = `These ${subject} changes break older apps, and this change declares no break:\n${bullet(breaks)}`;
      const inWindow = isV1BetaLaunchWindow(baseMajor, majors.launchWindow ?? false);
      return inWindow || mode === 'report'
        ? {
            status: 'reported',
            message: `${listing}\n${inWindow ? LAUNCH_REPORT : REPORTED_NOT_REFUSED}\nRun: ${regenerate}`,
          }
        : {
            status: 'breaking',
            message: `${listing}\nKeep the old shape working and add the new one alongside it. ${undeclaredBreakAdvice(baseMajor)}${countsCommittedChangesets ? '' : `\n${UNCOUNTED_COMMITTED_CHANGESETS}`}`,
          };
    }
    return {
      status: 'allowed',
      message: `These ${subject} changes would break older apps, allowed because this change adds a \`${breakingBump(baseMajor)}\` changeset:\n${bullet(breaks)}\nRun: ${regenerate}`,
    };
  }
  if (committed !== serialized) return { status: 'stale', message: staleSnapshot(names) };
  return { status: 'current', message: `${file} is current.` };
}

export function gateResult(
  committed: string | undefined,
  current: CloudToolContract,
  readMajors: ReadAppMajors,
  base?: { readonly ref: string; readonly snapshot: string | undefined },
  intentional: readonly string[] = [],
  mode: BreakMode = 'refuse',
  names: SnapshotNames = CLOUD_SNAPSHOT,
): {
  readonly result: ReturnType<typeof checkContract>;
  readonly report: { readonly status: 'allowed' | 'reported'; readonly message: string } | null;
} {
  let majors: AppMajors | undefined;
  const readOnce = () => (majors ??= readMajors());
  if (base?.snapshot === undefined)
    return {
      result: checkContract(committed, current, readOnce, intentional, mode, names),
      report: null,
    };
  const sinceBase = checkContract(base.snapshot, current, readOnce, intentional, mode, names);
  const since = `Since ${base.ref}: ${sinceBase.message}`;
  if (sinceBase.status === 'breaking')
    return { result: { ...sinceBase, message: since }, report: null };
  const result = checkContract(committed, current, readOnce, intentional, mode, names);
  if (sinceBase.status === 'allowed' || sinceBase.status === 'reported')
    return { result, report: { status: sinceBase.status, message: since } };
  return { result, report: null };
}

export interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export type Git = (args: readonly string[]) => GitResult;

export function showAtRevision(run: Git, revision: string, serverPath: string): GitResult {
  const shown = run(['show', `${revision}:./${serverPath}`]);
  if (shown.ok) return shown;
  const prefix = run(['rev-parse', '--show-prefix']);
  if (!prefix.ok)
    return {
      ok: false,
      stdout: '',
      stderr: `${shown.stderr.trim()}; the checkout's folder could not be read: ${prefix.stderr.trim()}`,
    };
  const earlier = preMovePath(posix.join(prefix.stdout.trim(), serverPath));
  if (earlier === null) return shown;
  const moved = run(['show', `${revision}:${earlier}`]);
  return moved.ok
    ? moved
    : {
        ok: false,
        stdout: '',
        stderr: `${shown.stderr.trim()}; at ${earlier}: ${moved.stderr.trim()}`,
      };
}

const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const CHECKER_READ_TIMEOUT_MS = 60_000;
const NETWORK_ATTEMPTS = 3;
let callerDeadline = Number.POSITIVE_INFINITY;

function readCallerDeadline(value: string | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  const epochMs = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(epochMs) || epochMs <= 0)
    throw new ContractReadError(
      'Invalid OK_STEP_DEADLINE_EPOCH_MS: expected a positive epoch time in milliseconds.',
    );
  return performance.now() + (epochMs - Date.now());
}

function timeLeftFor(command: string, args: readonly string[] = []): number {
  const remaining = Math.floor(callerDeadline - performance.now());
  if (remaining < 1)
    throw new ContractReadError(
      `${[command, ...diagnosticArguments(args)].join(' ')}: caller deadline expired.`,
    );
  return remaining;
}

type CompletedCheckerRead = {
  readonly kind: 'completed';
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
};

type CheckerRead =
  | CompletedCheckerRead
  | { readonly kind: 'failed'; readonly message: string; readonly stdout?: string };

function diagnosticArguments(args: readonly string[]): string[] {
  return args.map((arg) => arg.replace(/(:\/\/)[^/@]*@/g, '$1[redacted]@'));
}

function publishCheckerRead(record: Record<string, unknown>): void {
  const path = process.env.OK_CLOUD_CHECKER_TRACE_FILE;
  if (!path) return;
  try {
    const pending = `${path}.pending`;
    writeFileSync(pending, JSON.stringify(record), { flag: 'wx' });
    renameSync(pending, path);
  } catch (error) {
    try {
      writeSync(
        2,
        `${JSON.stringify({ event: 'checker-trace-unavailable', error: String(error) })}\n`,
      );
    } catch {}
  }
}

function runCheckerRead(
  command: string,
  args: readonly string[],
  {
    maxBuffer,
    timeoutMs = CHECKER_READ_TIMEOUT_MS,
    stopsProcessGroup = false,
  }: { maxBuffer?: number; timeoutMs?: number; stopsProcessGroup?: boolean } = {},
): CheckerRead {
  const started = performance.now();
  const invocation = {
    command,
    args: diagnosticArguments(args),
    pid: process.pid,
    since: new Date().toISOString(),
  };
  publishCheckerRead({ phase: 'running', ...invocation });
  const options = {
    cwd: PACKAGE_DIR,
    encoding: 'utf8',
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  } as const;
  timeoutMs = Math.min(timeoutMs, timeLeftFor(command, args));
  const result = stopsProcessGroup
    ? spawnSync(
        process.execPath,
        [GROUP_DEADLINE_RUNNER, String(timeoutMs), command, ...args],
        options,
      )
    : spawnSync(command, args, { ...options, timeout: timeoutMs, killSignal: 'SIGKILL' });
  publishCheckerRead({
    phase: 'finished',
    ...invocation,
    childPid: result.pid,
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
  });
  if (result.error !== undefined || result.signal !== null || typeof result.status !== 'number') {
    const detail = [
      result.error?.message,
      result.signal === null ? '' : `signal ${result.signal}`,
      `status ${result.status}`,
      (result.stderr ?? '').trim(),
    ]
      .filter(Boolean)
      .join('; ');
    return {
      kind: 'failed',
      stdout: result.stdout ?? '',
      message:
        result.error === undefined && result.signal !== null
          ? (result.stderr ?? '').trim() || `${command} was stopped by ${result.signal}`
          : `${command} ${invocation.args.join(' ')} did not complete (allowance ${timeoutMs}ms, elapsed ${Math.round(performance.now() - started)}ms): ${detail}`,
    };
  }
  if (stopsProcessGroup && result.status === GROUP_DEADLINE_EXIT)
    return {
      kind: 'failed',
      message: `${command} ${invocation.args.join(' ')} did not complete (allowance ${timeoutMs}ms, elapsed ${Math.round(performance.now() - started)}ms): ${result.stderr.trim()}`,
    };
  if (command === 'git' || result.status === 0) timeLeftFor(command, args);
  return { kind: 'completed', status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function checkerGit(timeoutMs = CHECKER_READ_TIMEOUT_MS): Git {
  return (args) => {
    const result = runCheckerRead('git', args, {
      maxBuffer: GIT_MAX_BUFFER,
      timeoutMs,
      stopsProcessGroup: true,
    });
    if (result.kind === 'failed') {
      if (performance.now() >= callerDeadline) throw new ContractReadError(result.message);
      return { ok: false, stdout: '', stderr: result.message };
    }
    return {
      ok: result.status === 0,
      stdout: result.stdout,
      stderr: result.stderr.trim() || `git exited ${result.status}`,
    };
  };
}

const runGit = checkerGit();

function withRetries(run: Git, args: readonly string[]): GitResult {
  let result = run(args);
  for (let attempt = 1; attempt < NETWORK_ATTEMPTS && !result.ok; attempt++) result = run(args);
  return result;
}

const PUBLIC_API_SNAPSHOT_PATH = 'packages/core/openapi/public-api.v1.json';
const PUBLIC_API_FROM_SERVER = '../core/openapi/public-api.v1.json';
const ACCEPTED_BREAKS_PATH = 'packages/server/cloud-api-accepted-breaks.json';
const ACCEPTED_BREAKS = fileURLToPath(
  new URL('../cloud-api-accepted-breaks.json', import.meta.url),
);
const PUBLIC_API_SNAPSHOT = fileURLToPath(
  new URL('../../core/openapi/public-api.v1.json', import.meta.url),
);
const CLOUD_RELEASE_PATTERN = 'refs/tags/v*-cloud.*';
const CLOUD_RELEASE_TAG = /^refs\/tags\/v(\d+\.\d+\.\d+-cloud\.\d+(?:\.\d+)?)$/;
const CONFIGURED_CLOUD_RELEASE_TAG = /^v\d+\.\d+\.\d+-cloud\.\d+(?:\.\d+)?$/;

export function newestCloudReleaseTag(listing: string): {
  readonly tag: string | null;
  readonly unrecognized: readonly string[];
} {
  let newest: string | null = null;
  const unrecognized: string[] = [];
  for (const line of listing.split('\n')) {
    const ref = line.split('\t')[1];
    if (ref === undefined) continue;
    const version = CLOUD_RELEASE_TAG.exec(ref)?.[1];
    if (version === undefined) {
      unrecognized.push(ref);
      continue;
    }
    if (newest === null || (compareAppVersions(version, newest) ?? 0) > 0) newest = version;
  }
  return { tag: newest === null ? null : `v${newest}`, unrecognized };
}

const OFFLINE_RELEASE_INPUTS = `For an offline proof, prepare the actual latest released Cloud tag locally and name it with OK_CLOUD_RELEASE_BASELINE_TAG. The tag must contain the committed Cloud API and tool snapshots. OK_CLOUD_RELEASE_REMOTE selects an available release remote. Supply these release inputs only to this contract-check command. Do not invent a baseline or change the destination branch to make the check pass. From the first v1.x stable tag the /v1 baseline is the newest stable tag on ${PUBLIC_RELEASE_REMOTE}, which these inputs do not choose; an offline proof sets git's url.<local mirror>.insteadOf to that address in the global git config or through GIT_CONFIG_COUNT, since the stable release is read in a temporary repository, which does not read this checkout's config.`;

type ConfiguredCloudReleaseTag =
  | { readonly kind: 'configured'; readonly tag: string }
  | { readonly kind: 'failed'; readonly message: string }
  | null;

function configuredCloudReleaseTag(tag: string | undefined, run: Git): ConfiguredCloudReleaseTag {
  if (tag === undefined) return null;
  if (tag === '')
    return {
      kind: 'failed',
      message:
        'The OpenKnowledge Cloud release baseline producer did not publish a tag; refusing to look up a fallback release.',
    };
  if (!CONFIGURED_CLOUD_RELEASE_TAG.test(tag))
    return {
      kind: 'failed',
      message: `Configured OpenKnowledge Cloud release baseline tag ${JSON.stringify(tag)} is malformed; expected v<major>.<minor>.<patch>-cloud.<build>, or v<major>.<minor>.<patch>-cloud.<build>.<step> for a break-glass release.`,
    };
  const local = run(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
  if (!local.ok)
    return {
      kind: 'failed',
      message: `Could not read configured OpenKnowledge Cloud release baseline tag ${tag} at refs/tags/${tag} locally: ${local.stderr || 'tag does not exist'}`,
    };
  return { kind: 'configured', tag };
}

export function readLatestCloudRelease(
  remote: string,
  run: Git = runGit,
  baselineTag?: string,
  listingFailureAdvice?: string,
): ReleaseRead {
  const configured = configuredCloudReleaseTag(baselineTag, run);
  if (configured?.kind === 'failed') return configured;
  if (configured?.kind === 'configured') {
    const snapshot = showAtRevision(run, configured.tag, PUBLIC_API_FROM_SERVER);
    if (!snapshot.ok)
      return {
        kind: 'failed',
        message: `Could not read packages/core/openapi/public-api.v1.json at configured local baseline ${configured.tag}: ${snapshot.stderr}`,
      };
    return { kind: 'found', tag: configured.tag, document: snapshot.stdout };
  }
  const listing = withRetries(run, [
    'ls-remote',
    '--tags',
    '--refs',
    remote,
    CLOUD_RELEASE_PATTERN,
  ]);
  if (!listing.ok) {
    const failure = `Could not list the OpenKnowledge Cloud release tags from ${remote}, so the Cloud API could not be compared with the latest released app: ${listing.stderr}`;
    return {
      kind: 'failed',
      message:
        listingFailureAdvice === undefined
          ? failure
          : `${failure.trimEnd()}\n${listingFailureAdvice}`,
    };
  }
  const { tag, unrecognized } = newestCloudReleaseTag(listing.stdout);
  if (unrecognized.length > 0)
    return {
      kind: 'failed',
      message: `${remote} lists release tags this check cannot read (${unrecognized.join(', ')}). It reads tags named v<major>.<minor>.<patch>-cloud.<build>, with a break-glass .<step> after a build. Delete a tag pushed by mistake from the remote, or update CLOUD_RELEASE_TAG if the release tags changed.`,
    };
  if (tag === null) return { kind: 'none' };
  const fetched = fetchReleaseTag(remote, tag, run);
  if (!fetched.ok)
    return {
      kind: 'failed',
      message: `Could not fetch ${tag} from ${remote}, the latest OpenKnowledge Cloud release: ${fetched.stderr}`,
    };
  const snapshot = showAtRevision(run, tag, PUBLIC_API_FROM_SERVER);
  if (!snapshot.ok)
    return {
      kind: 'failed',
      message: `Could not read ${PUBLIC_API_SNAPSHOT_PATH} at ${tag}, the latest OpenKnowledge Cloud release: ${snapshot.stderr}`,
    };
  return { kind: 'found', tag, document: snapshot.stdout };
}

export function readStableRelease(tag: string, run: Git = runGit): ReleaseRead {
  const repository = mkdtempSync(join(tmpdir(), 'ok-stable-release-'));
  const inRepository: Git = (args) =>
    run([`--git-dir=${repository}`, '-c', 'maintenance.auto=false', ...args]);
  try {
    const created = inRepository(['init', '--quiet']);
    if (!created.ok)
      return {
        kind: 'failed',
        message: `Could not create a repository to read ${tag}, the newest stable OpenKnowledge release, into: ${created.stderr}`,
      };
    const fetched = withRetries(inRepository, [
      'fetch',
      '--quiet',
      '--no-tags',
      '--depth=1',
      '--filter=blob:none',
      PUBLIC_RELEASE_REMOTE,
      `+refs/tags/${tag}:refs/tags/${tag}`,
    ]);
    if (!fetched.ok)
      return {
        kind: 'failed',
        message: `Could not fetch ${tag}, the newest stable OpenKnowledge release, from ${PUBLIC_RELEASE_REMOTE}: ${fetched.stderr}`,
      };
    const snapshot = withRetries(inRepository, [
      'show',
      `refs/tags/${tag}:${PUBLIC_API_SNAPSHOT_PATH}`,
    ]);
    if (!snapshot.ok)
      return {
        kind: 'failed',
        message: `Could not read ${PUBLIC_API_SNAPSHOT_PATH} at ${tag}, the newest stable OpenKnowledge release: ${snapshot.stderr}`,
      };
    return { kind: 'found', tag, document: snapshot.stdout, baseline: 'stable' };
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}

function listPublicReleaseTags(): string {
  const listing = withRetries(runGit, [
    'ls-remote',
    '--tags',
    '--refs',
    PUBLIC_RELEASE_REMOTE,
    'refs/tags/v*',
  ]);
  if (!listing.ok) throw new Error(`Could not list public stable release tags: ${listing.stderr}`);
  return listing.stdout;
}

const OFFLINE_STABLE_INPUT = `For an offline proof, set git's url.<local mirror>.insteadOf to ${PUBLIC_RELEASE_REMOTE} in the global git config or through GIT_CONFIG_COUNT, with that mirror holding the actual public stable tags; the stable release is read in a temporary repository, which does not read this checkout's config. Do not invent a baseline or change the destination branch to make the check pass.`;

export function readPublicApiBaseline(
  newestStable: () => NewestStable,
  readCloudRelease: () => ReleaseRead,
  readStable: (tag: string) => ReleaseRead = readStableRelease,
): ReleaseRead {
  const stable = newestStable();
  if (stable.kind === 'failed')
    return {
      kind: 'failed',
      message: `The newest public stable tag could not be read, so whether /v1 is compared with it or with the newest Cloud release is unknown. ${stable.message}\n${OFFLINE_STABLE_INPUT}`,
    };
  if (stable.major < 1) return readCloudRelease();
  const release = readStable(stable.tag);
  return release.kind === 'failed'
    ? { ...release, message: `${release.message}\n${OFFLINE_STABLE_INPUT}` }
    : release;
}

function fetchReleaseTag(remote: string, tag: string, run: Git): GitResult {
  const local = run(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
  if (local.ok) return local;
  const shallow = run(['rev-parse', '--is-shallow-repository']);
  const depth = shallow.ok && shallow.stdout.trim() === 'true' ? ['--depth=1'] : [];
  return withRetries(run, [
    'fetch',
    '--quiet',
    '--no-tags',
    ...depth,
    remote,
    `refs/tags/${tag}:refs/tags/${tag}`,
  ]);
}

const LIVE_BRANCH = 'main';
const BRANCH_REF = 'refs/heads/';
const LANDING_OVERRIDE = 'OK_CLOUD_LANDING_BRANCH';
const LANDING_OVERRIDE_ADVICE = `outside GitHub Actions, set ${LANDING_OVERRIDE} to the branch this change actually merges into. A destination other than ${LIVE_BRANCH} must already exist locally at refs/remotes/origin/<branch>; keep that ref in a copied proof checkout, since the variable alone is not enough`;

export interface LandingInputs {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (path: string) => string;
  readonly git: Git;
}

export interface ReleaseBreakPolicy {
  readonly mode: BreakMode;
  readonly because: string;
}

interface Landing {
  readonly branch: string | null;
  readonly because: string;
}

function branchOf(ref: unknown): string | null {
  return typeof ref === 'string' && ref.startsWith(BRANCH_REF) && ref.length > BRANCH_REF.length
    ? ref.slice(BRANCH_REF.length)
    : null;
}

function mergeGroupBase(inputs: LandingInputs): string | null {
  const path = inputs.env.GITHUB_EVENT_PATH;
  if (!path) return null;
  try {
    const event: unknown = JSON.parse(inputs.readFile(path));
    return isSchema(event) && isSchema(event.merge_group)
      ? branchOf(event.merge_group.base_ref)
      : null;
  } catch {
    return null;
  }
}

function actionsLanding(inputs: LandingInputs): Landing {
  const { GITHUB_BASE_REF: base, GITHUB_EVENT_NAME: event, GITHUB_REF: ref } = inputs.env;
  if (base) return { branch: base, because: `this pull request merges into ${base}` };
  if (event === 'merge_group') {
    const queued = mergeGroupBase(inputs);
    return queued === null
      ? { branch: null, because: 'this merge group run has no readable base branch in its event' }
      : { branch: queued, because: `this merge group lands on ${queued}` };
  }
  const branch = branchOf(ref);
  return branch === null
    ? { branch: null, because: `this ${event || 'GitHub Actions'} run is on ${ref || 'no ref'}` }
    : { branch, because: `this ${event || 'GitHub Actions'} run is on ${branch}` };
}

function sharesHistoryWith(git: Git, branch: string): boolean {
  const ref = `refs/remotes/origin/${branch}`;
  return (
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok &&
    git(['merge-base', ref, 'HEAD']).ok
  );
}

function checkoutLanding(git: Git): Landing {
  const head = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (head.ok && head.stdout.trim() === LIVE_BRANCH)
    return { branch: LIVE_BRANCH, because: `this checkout is on ${LIVE_BRANCH}` };
  return sharesHistoryWith(git, LIVE_BRANCH)
    ? {
        branch: LIVE_BRANCH,
        because: `this checkout shares history with origin/${LIVE_BRANCH}, so it is treated as landing on ${LIVE_BRANCH}; if it merges into another branch, ${LANDING_OVERRIDE_ADVICE}`,
      }
    : {
        branch: null,
        because: `this checkout cannot be compared with origin/${LIVE_BRANCH}; fetch origin/${LIVE_BRANCH} and run the check again, or, ${LANDING_OVERRIDE_ADVICE}`,
      };
}

function namedLanding(named: string, git: Git): Landing {
  if (named === LIVE_BRANCH)
    return { branch: LIVE_BRANCH, because: `${LANDING_OVERRIDE} names ${LIVE_BRANCH}` };
  const ref = `refs/remotes/origin/${named}`;
  const resolved = git(['rev-parse', '--verify', '--quiet', '--symbolic-full-name', ref]);
  return resolved.ok && resolved.stdout.trim() === ref
    ? { branch: named, because: `${LANDING_OVERRIDE} names ${named}` }
    : {
        branch: null,
        because: `${LANDING_OVERRIDE} is ${JSON.stringify(named)}, which is not a branch fetched from origin; set it to the name of the branch the pull request merges into, such as ${LIVE_BRANCH}, and fetch that branch from origin if this checkout lacks it`,
      };
}

function localLanding(inputs: LandingInputs): Landing {
  const named = inputs.env[LANDING_OVERRIDE];
  return named === undefined ? checkoutLanding(inputs.git) : namedLanding(named, inputs.git);
}

export function releaseBreakPolicy(inputs: LandingInputs): ReleaseBreakPolicy {
  const landing =
    inputs.env.GITHUB_ACTIONS === 'true' ? actionsLanding(inputs) : localLanding(inputs);
  if (landing.branch === null)
    return {
      mode: 'refuse',
      because: `which branch this change lands on is unknown: ${landing.because}`,
    };
  if (landing.branch === LIVE_BRANCH) return { mode: 'refuse', because: landing.because };
  return { mode: 'report', because: `${landing.because}, not ${LIVE_BRANCH}` };
}

export type ServedToolContract =
  | { readonly kind: 'found'; readonly tag: string; readonly contract: CloudToolContract }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed'; readonly message: string };

export function readServedToolContract(
  remote: string,
  run: Git = runGit,
  baselineTag?: string,
): ServedToolContract {
  const configured = configuredCloudReleaseTag(baselineTag, run);
  if (configured?.kind === 'failed') return configured;
  if (configured?.kind === 'configured') {
    const contract = showAtRevision(run, configured.tag, 'cloud-tool-contract.json');
    if (!contract.ok)
      return {
        kind: 'failed',
        message: `Could not read cloud-tool-contract.json at configured local baseline ${configured.tag}: ${contract.stderr}`,
      };
    try {
      return {
        kind: 'found',
        tag: configured.tag,
        contract: JSON.parse(contract.stdout) as CloudToolContract,
      };
    } catch (error) {
      return {
        kind: 'failed',
        message: `Could not parse cloud-tool-contract.json at configured local baseline ${configured.tag}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const listing = withRetries(run, [
    'ls-remote',
    '--tags',
    '--refs',
    remote,
    CLOUD_RELEASE_PATTERN,
  ]);
  if (!listing.ok)
    return {
      kind: 'failed',
      message: `Could not list the OpenKnowledge Cloud release tags from ${remote}: ${listing.stderr}`,
    };
  const { tag } = newestCloudReleaseTag(listing.stdout);
  if (tag === null) return { kind: 'none' };
  const fetched = fetchReleaseTag(remote, tag, run);
  if (!fetched.ok)
    return { kind: 'failed', message: `Could not fetch ${tag} from ${remote}: ${fetched.stderr}` };
  const contract = showAtRevision(run, tag, 'cloud-tool-contract.json');
  if (!contract.ok)
    return {
      kind: 'failed',
      message: `Could not read cloud-tool-contract.json at ${tag}: ${contract.stderr}`,
    };
  return { kind: 'found', tag, contract: JSON.parse(contract.stdout) as CloudToolContract };
}

export function parseAcceptedBreaks(source: string): AcceptedBreaks | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    return `${ACCEPTED_BREAKS_PATH} is not valid JSON (${(error as Error).message}).`;
  }
  if (!isSchema(parsed))
    return `${ACCEPTED_BREAKS_PATH} must be an object mapping a release tag to a list of break lines.`;
  for (const [tag, lines] of Object.entries(parsed))
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string'))
      return `${ACCEPTED_BREAKS_PATH}: "${tag}" must be a list of break lines.`;
  return parsed as AcceptedBreaks;
}

export class ContractReadError extends Error {}

function describeFailure(command: string, run: CheckerRead): string {
  if (run.kind === 'failed') return run.message;
  return run.stderr.trim() || `${command} exited ${run.status}`;
}

type CheckerReader = (args: readonly string[]) => CheckerRead;

const checkerGitRead: CheckerReader = (args) =>
  runCheckerRead('git', args, { maxBuffer: GIT_MAX_BUFFER });

export function readBaseSnapshot(
  ref: string,
  file = 'cloud-tool-contract.json',
  read: CheckerReader = checkerGitRead,
): string | undefined {
  const unreadable = (message: string): never => {
    throw new ContractReadError(`Could not read ${file} at ${ref}: ${message}`);
  };
  const completed = (result: CheckerRead): CompletedCheckerRead =>
    result.kind === 'failed' ? unreadable(result.message) : result;
  const shown = completed(read(['show', `${ref}:./${file}`]));
  if (shown.status === 0) return shown.stdout;
  const listed = completed(read(['ls-tree', '--name-only', ref, ...pathspecArgs([file])]));
  if (listed.status !== 0) return unreadable(describeFailure('git', listed));
  if (listed.stdout.trim() !== '') return unreadable(describeFailure('git', shown));
  const prefix = completed(read(['rev-parse', '--show-prefix']));
  if (prefix.status !== 0) return unreadable(describeFailure('git', prefix));
  const earlier = preMovePath(posix.join(prefix.stdout.trim(), file));
  if (earlier === null) return undefined;
  const earlierShown = completed(read(['show', `${ref}:${earlier}`]));
  if (earlierShown.status === 0) return earlierShown.stdout;
  const earlierListed = completed(
    read(['ls-tree', '--name-only', '--full-tree', ref, ...pathspecArgs([earlier])]),
  );
  if (earlierListed.status !== 0) return unreadable(describeFailure('git', earlierListed));
  return earlierListed.stdout.trim() === ''
    ? undefined
    : unreadable(describeFailure('git', earlierShown));
}

export function readBasePublicApi(
  ref: string,
  read: CheckerReader = checkerGitRead,
): PublicApiBase | undefined {
  const source = readBaseSnapshot(ref, PUBLIC_API_FROM_SERVER, read);
  if (source === undefined) return undefined;
  const unreadable = (what: string, problem: string): never => {
    throw new ContractReadError(
      `${what} at ${ref} ${problem}, so the breaks already there could not be told apart from this change's.`,
    );
  };
  let document: PublicApiDocument;
  try {
    document = JSON.parse(source) as PublicApiDocument;
  } catch (error) {
    return unreadable(PUBLIC_API_SNAPSHOT_PATH, `is not valid JSON (${(error as Error).message})`);
  }
  const acceptedSource = readBaseSnapshot(ref, 'cloud-api-accepted-breaks.json', read);
  const accepted = acceptedSource === undefined ? {} : parseAcceptedBreaks(acceptedSource);
  if (typeof accepted === 'string')
    return unreadable(ACCEPTED_BREAKS_PATH, `is unreadable: ${accepted}`);
  const approvalSource = readBaseSnapshot(ref, 'cloud-greenfield-approval.json', read);
  if (approvalSource === undefined) return { ref, document, accepted };
  try {
    const { releaseTag, apiBreaks } = parseGreenfieldApproval(approvalSource);
    return { ref, document, accepted, approval: { releaseTag, apiBreaks } };
  } catch (error) {
    return unreadable(
      'packages/server/cloud-greenfield-approval.json',
      `is unreadable: ${(error as Error).message}`,
    );
  }
}

export function pullRequestBase(
  env: Readonly<Record<string, string | undefined>>,
  git: Git,
): string | undefined {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'pull_request') return undefined;
  const head = git(['cat-file', '-p', 'HEAD']);
  if (!head.ok) return undefined;
  const parents = head.stdout
    .split('\n')
    .filter((line) => line.startsWith('parent '))
    .map((line) => line.slice('parent '.length));
  const base = parents.length === 2 ? parents[0] : undefined;
  if (base === undefined || git(['cat-file', '-e', `${base}^{commit}`]).ok) return base;
  const fetched = withRetries(git, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', base]);
  if (!fetched.ok)
    throw new ContractReadError(
      `Could not fetch ${base}, the base of this pull request, to tell the /v1 breaks already there from this change's: ${fetched.stderr}`,
    );
  return base;
}

function publicApiBaseFor(ref: string | undefined): PublicApiBase | undefined {
  const base = ref ?? pullRequestBase(process.env, runGit);
  return base === undefined ? undefined : readBasePublicApi(base);
}

const GH_RETRY_DELAYS_MS = [2_000, 5_000] as const;
const GH_RETRY_TIMEOUT_MS = 15_000;
const GH_INVOCATION_RETRY_BUDGET_MS = 40_000;

interface ReleaseListingBudget {
  firstPassDeadline: number;
  retriesUsed: number;
  page: string;
  nextPage?: string;
}

type GitHubRead = (args: readonly string[], what: string, listing?: ReleaseListingBudget) => string;

function describeGitHubFailure(result: CheckerRead, listing?: ReleaseListingBudget): string {
  const cause = describeFailure('gh', result);
  if (!listing) return cause;
  const status = /^HTTP\/\S+ (\d{3})[^\r\n]*/.exec(result.stdout ?? '');
  return status === null || new RegExp(`\\bHTTP(?:/\\S+)? ${status[1]}\\b`).test(cause)
    ? cause
    : `${status[0]}: ${cause}`;
}

function isRetryableGitHubReadError(result: CheckerRead, listing?: ReleaseListingBudget): boolean {
  if (result.kind === 'completed' && result.status === 0) return false;
  if (listing) {
    const clientError = /^HTTP\/\S+ (4\d{2})\b/.exec(result.stdout ?? '')?.[1];
    return clientError === undefined || clientError === '408';
  }
  if (result.kind === 'failed') return false;
  const message = result.stderr.trim();
  return (
    message === 'unexpected end of JSON input' ||
    message === 'unexpected EOF' ||
    /^gh: (?:HTTP 5\d{2}|[\s\S]* \(HTTP 5\d{2}\))$/.test(message)
  );
}

function readGitHubAttempt(
  args: readonly string[],
  timeoutMs: number,
  listing?: ReleaseListingBudget,
): CheckerRead {
  const result = runCheckerRead('gh', args, { timeoutMs });
  if (!listing || result.kind === 'failed' || result.status !== 0) return result;
  const { stdout } = result;
  const separator = /\r?\n\r?\n/.exec(stdout);
  const status = /^HTTP\/\S+ \d{3}\b/.exec(stdout)?.[0];
  if (!separator || !status?.endsWith(' 200'))
    return {
      kind: 'failed',
      stdout,
      message: `gh api returned ${status ?? 'no readable HTTP status'} without a usable HTTP 200 response.`,
    };
  const headers = stripVTControlCharacters(stdout.slice(0, separator.index))
    .split(/\r?\n/)
    .slice(1);
  if (headers.some((line) => !/^[^:\s]+:/.test(line)))
    return { kind: 'failed', message: 'gh api returned an unreadable HTTP header.' };
  const link = headers.find((line) => /^link:/i.test(line)) ?? '';
  listing.nextPage = [...link.matchAll(/<([^>]+)>;\s*rel="([^"]+)"/g)].find(
    (relation) => relation[2] === 'next',
  )?.[1];
  return { ...result, stdout: stdout.slice(separator.index + separator[0].length) };
}

function createGitHubReader(note: (line: string) => void): GitHubRead {
  let remainingRetryMs = GH_INVOCATION_RETRY_BUDGET_MS;
  return (args, what, listing) => {
    const ghArgs = ['api', ...args];
    const firstReadMs = listing
      ? Math.floor(listing.firstPassDeadline - performance.now())
      : CHECKER_READ_TIMEOUT_MS;
    if (listing && firstReadMs < 1)
      throw new ContractReadError(
        `Could not ${what}: gh api listing did not complete (first-pass allowance ${CHECKER_READ_TIMEOUT_MS}ms); no time left to read page ${listing.page}.`,
      );
    let result = readGitHubAttempt(ghArgs, firstReadMs, listing);
    let requests = 1;
    const retriedErrors: string[] = [];
    let stoppedBy: 'budget' | 'deadline' | undefined;
    for (const delayMs of GH_RETRY_DELAYS_MS.slice(listing?.retriesUsed ?? 0)) {
      if (!isRetryableGitHubReadError(result, listing)) break;
      const retryStarted = performance.now();
      if (callerDeadline - retryStarted <= delayMs) {
        stoppedBy = 'deadline';
        break;
      }
      if (remainingRetryMs <= delayMs) {
        stoppedBy = 'budget';
        break;
      }

      const retryDeadline = retryStarted + remainingRetryMs;
      const cause = describeGitHubFailure(result, listing);
      retriedErrors.push(cause);
      if (listing)
        note(
          workflowCommandData(
            `Cloud contract GitHub read retrying page ${listing.page} (attempt ${requests + 1}): ${cause}`,
          ),
        );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      const attemptStarted = performance.now();
      if (attemptStarted >= callerDeadline) {
        stoppedBy = 'deadline';
        break;
      }
      const timeoutMs = Math.min(GH_RETRY_TIMEOUT_MS, Math.floor(retryDeadline - attemptStarted));
      if (timeoutMs < 1) {
        stoppedBy = 'budget';
        break;
      }
      const deadlineMs = Math.floor(callerDeadline - attemptStarted);

      result = readGitHubAttempt(ghArgs, timeoutMs, listing);
      const finished = performance.now();
      remainingRetryMs = Math.max(0, retryDeadline - finished);
      if (listing) {
        listing.firstPassDeadline += finished - retryStarted;
        listing.retriesUsed++;
      }
      requests++;
      stoppedBy =
        result.kind !== 'failed' || finished - attemptStarted < Math.min(timeoutMs, deadlineMs)
          ? undefined
          : deadlineMs <= timeoutMs
            ? 'deadline'
            : timeoutMs < GH_RETRY_TIMEOUT_MS
              ? 'budget'
              : undefined;
    }
    if (result.kind === 'completed' && result.status === 0) {
      if (retriedErrors.length > 0)
        note(
          workflowCommandData(
            `Cloud contract GitHub read recovered after ${requests} ${listing ? `requests for page ${listing.page}` : 'attempts'} (${what}): ${retriedErrors.join(' | ')}`,
          ),
        );
      return result.stdout;
    }
    stoppedBy ??=
      remainingRetryMs < 1 && isRetryableGitHubReadError(result, listing) ? 'budget' : undefined;
    const after = listing
      ? `: gh api page ${listing.page} failed after ${requests} ${requests === 1 ? 'request' : 'requests'} (${listing.retriesUsed} of ${GH_RETRY_DELAYS_MS.length} listing retries used)`
      : requests > 1 || stoppedBy !== undefined
        ? ` after ${requests} ${requests === 1 ? 'attempt' : 'attempts'}`
        : '';
    const lastError = describeGitHubFailure(result, listing);
    const stop =
      stoppedBy === 'budget'
        ? ' (invocation retry budget exhausted)'
        : stoppedBy === 'deadline'
          ? ' (caller deadline left no time to retry)'
          : '';
    throw new ContractReadError(`Could not ${what}${after}: ${lastError}${stop}`);
  };
}

function readReleasePages(
  readGitHub: GitHubRead,
  repository: string,
  jq: string,
  what: string,
): string {
  const listing: ReleaseListingBudget = {
    firstPassDeadline: performance.now() + CHECKER_READ_TIMEOUT_MS,
    retriesUsed: 0,
    page: `${repository}/releases?per_page=100`,
  };
  const bodies: string[] = [];
  for (;;) {
    bodies.push(readGitHub(['--include', listing.page, '--jq', jq], what, listing));
    if (!listing.nextPage) return bodies.join('');
    listing.page = listing.nextPage;
  }
}

function readCloudReleases(readGitHub: GitHubRead): string {
  return readReleasePages(
    readGitHub,
    'repos/{owner}/{repo}',
    '.[] | select(.draft | not) | [.tag_name, .published_at // ""] | @tsv',
    'list the Cloud app releases',
  );
}

const CLOUD_UPDATE_FEED = 'inkeep/openknowledge';

export function releasesOnUpdateFeed(listing: string, feedListing: string): string {
  const firstField = (line: string) => (line.split('\t')[0] ?? '').trim();
  const onFeed = new Set(feedListing.split('\n').map(firstField));
  return listing
    .split('\n')
    .filter((line) => onFeed.has(firstField(line)))
    .join('\n');
}

function readUpdateFeedReleases(readGitHub: GitHubRead): string {
  return readReleasePages(
    readGitHub,
    `repos/${CLOUD_UPDATE_FEED}`,
    '.[] | select(.draft | not) | .tag_name',
    `list the Cloud app releases on ${CLOUD_UPDATE_FEED}`,
  );
}

function readUpdatableCloudReleases(readGitHub: GitHubRead): string {
  return releasesOnUpdateFeed(readCloudReleases(readGitHub), readUpdateFeedReleases(readGitHub));
}

function readFloorReleases(readGitHub: GitHubRead, note: (line: string) => void): string {
  const listing = readCloudReleases(readGitHub);
  const updatable = releasesOnUpdateFeed(listing, readUpdateFeedReleases(readGitHub));
  const published = cloudReleaseListing(listing);
  const onFeed = cloudReleaseListing(updatable);
  if (onFeed.length === 0 && published.length > 0)
    throw new ContractReadError(
      `Cloud releases are published in this repository, but none of them is on the update feed, ${CLOUD_UPDATE_FEED}, so the floor cannot be read.`,
    );
  const withheld = cloudAppFloor(published);
  if (withheld !== cloudAppFloor(onFeed))
    note(
      `Cloud release ${withheld} is not on the update feed, ${CLOUD_UPDATE_FEED}, yet; the floor moves to it at the first deploy after its public copy lands there.`,
    );
  return updatable;
}

const FULL_COMMIT = /^[0-9a-f]{40}$/;

export interface ChangeReads {
  readonly head: () => string;
  readonly compare: (base: string, head: string) => string;
  readonly protocolHistory: (from: string) => string;
  readonly protocolVersionAt: (ref: string) => string;
}

const PROTOCOL_VERSION_PATH = 'packages/core/src/protocol-version.ts';
const PROTOCOL_VERSION_SOURCE = fileURLToPath(
  new URL('../../core/src/protocol-version.ts', import.meta.url),
);
const FRAGMENT_FORMAT_DECLARATION =
  /^export const FRAGMENT_FORMAT_VERSION = (\d+)(?: as const)?;$/m;

export function fragmentFormatIn(source: string, where: string): number {
  const format = Number(FRAGMENT_FORMAT_DECLARATION.exec(source)?.[1]);
  if (!Number.isSafeInteger(format) || format < 1)
    throw new ContractReadError(
      `${PROTOCOL_VERSION_PATH} ${where} does not declare FRAGMENT_FORMAT_VERSION as a whole number in the form \`export const FRAGMENT_FORMAT_VERSION = <n> as const;\`, so the fragment format it reads is unknown.`,
    );
  return format;
}

function repositoryPathOf(source: string, shown: string): () => string {
  let located: string | undefined;
  return () => {
    if (located !== undefined) return located;
    const top = runGit(['rev-parse', '--show-toplevel']);
    if (!top.ok)
      throw new ContractReadError(
        `Could not read where ${shown} is in the repository: ${top.stderr}`,
      );
    located = relative(top.stdout.trim(), source);
    return located;
  };
}

function githubFileReads(readGitHub: GitHubRead, path: () => string, shown: string) {
  return {
    history: (from: string) =>
      readGitHub(
        [
          `repos/{owner}/{repo}/commits?sha=${from}&path=${path()}&per_page=${HISTORY_PAGE}`,
          '--jq',
          '.[].sha',
        ],
        `list the commits that changed ${shown} up to ${from}`,
      ),
    at: (ref: string) =>
      readGitHub(
        [
          '-H',
          'Accept: application/vnd.github.raw+json',
          `repos/{owner}/{repo}/contents/${path()}?ref=${ref}`,
        ],
        `read ${shown} at ${ref}`,
      ),
  };
}

const HISTORY_PAGE = 100;

function githubChangeReads(readGitHub: GitHubRead): ChangeReads {
  const protocol = githubFileReads(
    readGitHub,
    repositoryPathOf(PROTOCOL_VERSION_SOURCE, PROTOCOL_VERSION_PATH),
    PROTOCOL_VERSION_PATH,
  );
  return {
    head: () => {
      const head = runGit(['rev-parse', '--verify', 'HEAD^{commit}']);
      if (!head.ok)
        throw new ContractReadError(
          `Could not read the commit this checkout is on: ${head.stderr}`,
        );
      return head.stdout.trim();
    },
    compare: (base, head) =>
      readGitHub(
        [
          `repos/{owner}/{repo}/compare/${base}...${head}`,
          '--jq',
          '[.status, .base_commit.commit.committer.date] | @tsv',
        ],
        `compare ${base} with ${head}`,
      ),
    protocolHistory: protocol.history,
    protocolVersionAt: protocol.at,
  };
}

interface PublishedCloudRelease {
  readonly version: string;
  readonly tag: string;
  readonly publishedAt: number;
}

const BREAK_GLASS_RELEASE = /-cloud\.\d+\.\d+$/;

function cloudReleaseListing(listing: string): readonly PublishedCloudRelease[] {
  const published: PublishedCloudRelease[] = [];
  for (const line of listing.split('\n')) {
    const [listedTag = '', listedAt = ''] = line.split('\t');
    const tag = listedTag.trim();
    const version = /^v(.+-cloud\..+)$/.exec(tag)?.[1];
    if (version !== undefined && BREAK_GLASS_RELEASE.test(version)) continue;
    if (version === undefined || appVersionMajor(version) === null) continue;
    const publishedAt = Date.parse(listedAt.trim());
    if (Number.isNaN(publishedAt))
      throw new ContractReadError(`Release ${tag} has no publication date.`);
    published.push({ version, tag, publishedAt });
  }
  return published.toSorted((left, right) => compareAppVersions(left.version, right.version) ?? 0);
}

const CONTAINS = new Set(['ahead', 'identical']);
const LACKS = new Set(['behind', 'diverged']);

function compared(
  reads: ChangeReads,
  base: string,
  head: string,
): { readonly contains: boolean; readonly baseCommittedAt: number } {
  const answer = reads.compare(base, head).trim();
  const [status = '', committed = ''] = answer.split('\t');
  const baseCommittedAt = Date.parse(committed);
  if ((!CONTAINS.has(status) && !LACKS.has(status)) || Number.isNaN(baseCommittedAt))
    throw new ContractReadError(
      `Comparing ${base} with ${head} answered ${JSON.stringify(answer)}, not ahead, identical, behind or diverged followed by the commit's date, so whether it contains the change is unknown.`,
    );
  return { contains: CONTAINS.has(status), baseCommittedAt };
}

function firstContaining(
  commit: string,
  landed: { readonly baseCommittedAt: number },
  releases: readonly PublishedCloudRelease[],
  reads: ChangeReads,
): PublishedCloudRelease | undefined {
  return releases.find(
    (release) =>
      release.publishedAt >= landed.baseCommittedAt &&
      compared(reads, commit, release.tag).contains,
  );
}

function inAnyRelease(
  commit: string,
  releases: readonly PublishedCloudRelease[],
  reads: ChangeReads,
): boolean {
  const landed = compared(reads, commit, LIVE_BRANCH);
  return landed.contains && firstContaining(commit, landed, releases, reads) !== undefined;
}

export interface CloudAppFloorInputs {
  readonly readReleases?: () => string;
  readonly note?: (line: string) => void;
}

export function resolveCloudAppFloor(inputs: CloudAppFloorInputs = {}): string | null {
  const { note = () => {} } = inputs;
  const { readReleases = () => readFloorReleases(createGitHubReader(note), note) } = inputs;
  const floor = cloudAppFloor(cloudReleaseListing(readReleases()));
  note(
    floor === null
      ? 'No Cloud release is published on the update feed, so there is no floor.'
      : `The floor is ${floor}, the first Cloud release of the newest breaking version on the update feed.`,
  );
  return floor;
}

export interface FragmentFormatInputs {
  readonly readReleases?: () => string;
  readonly readProtocolVersion?: () => string;
  readonly reads?: ChangeReads;
  readonly note?: (line: string) => void;
}

export function resolveServedFragmentFormat(inputs: FragmentFormatInputs = {}): number {
  const {
    readProtocolVersion = () => readFileSync(PROTOCOL_VERSION_SOURCE, 'utf8'),
    note = () => {},
  } = inputs;
  const readGitHub = createGitHubReader(note);
  const {
    readReleases = () => readUpdatableCloudReleases(readGitHub),
    reads = githubChangeReads(readGitHub),
  } = inputs;
  const built = fragmentFormatIn(readProtocolVersion(), 'in this checkout');
  const released = cloudReleaseListing(readReleases());
  const head = reads.head();
  const history = reads
    .protocolHistory(head)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  let format = built;
  let raisedBy: string | undefined;
  let reachedUndeclared = false;
  for (const commit of history) {
    if (!FULL_COMMIT.test(commit))
      throw new ContractReadError(
        `The history of ${PROTOCOL_VERSION_PATH} lists ${JSON.stringify(commit)}, which is not a commit.`,
      );
    const source = reads.protocolVersionAt(commit);
    if (raisedBy !== undefined && !source.includes('FRAGMENT_FORMAT_VERSION')) {
      reachedUndeclared = true;
      break;
    }
    const at = fragmentFormatIn(source, `at ${commit}`);
    if (raisedBy === undefined && at !== built)
      throw new ContractReadError(
        `${PROTOCOL_VERSION_PATH} reads fragment format ${built} in this checkout but ${at} at ${commit}, the newest commit that changed it up to ${head}, so the commit that raised it cannot be found.`,
      );
    if (at !== format && raisedBy !== undefined) {
      if (inAnyRelease(raisedBy, released, reads)) {
        note(
          `Fragment format ${format}, from ${raisedBy}, is in a Cloud release on ${CLOUD_UPDATE_FEED}, so the Worker serves it.`,
        );
        return format;
      }
      note(
        `Fragment format ${format}, from ${raisedBy}, is in no Cloud release on ${CLOUD_UPDATE_FEED} yet, so the Worker serves an earlier one.`,
      );
      format = at;
    }
    raisedBy = commit;
  }
  if (!reachedUndeclared && history.length >= HISTORY_PAGE)
    throw new ContractReadError(
      `${PROTOCOL_VERSION_PATH} reads fragment format ${format} at each of the ${history.length} newest commits that changed it up to ${head}, the most this check reads, so the commit that raised it to ${format} is older than the history it read.`,
    );
  if (raisedBy === undefined)
    throw new ContractReadError(
      `GitHub lists no commit that changed ${PROTOCOL_VERSION_PATH} up to ${head}, so the fragment format a Cloud release reads is unknown.`,
    );
  note(
    `Fragment format ${format} is the first ${PROTOCOL_VERSION_PATH} declared, so the Worker serves it.`,
  );
  return format;
}

function printCloudReleaseBaseline(remote: string): void {
  const release = readLatestCloudRelease(remote);
  if (release.kind === 'none')
    throw new ContractReadError(
      `Could not establish the OpenKnowledge Cloud release baseline from ${remote}: no matching Cloud release tag was found.`,
    );
  if (release.kind === 'failed')
    throw new ContractReadError(
      `Could not establish the OpenKnowledge Cloud release baseline from ${remote}: ${release.message}`,
    );
  const resolved = runGit([
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/tags/${release.tag}^{commit}`,
  ]);
  const commit = resolved.stdout.trim();
  if (!resolved.ok || !/^[0-9a-f]{40,64}$/.test(commit))
    throw new ContractReadError(
      `Could not resolve the commit for the OpenKnowledge Cloud release baseline ${release.tag}: ${resolved.stderr || 'git returned no commit'}`,
    );
  process.stdout.write(`tag=${release.tag}\ncommit=${commit}\n`);
}

function printServedCloudReleaseBaseline(remote: string): void {
  const release = readServedToolContract(remote);
  if (release.kind === 'none')
    throw new ContractReadError(
      `Could not establish the OpenKnowledge Cloud served baseline from ${remote}: no matching Cloud release tag was found.`,
    );
  if (release.kind === 'failed')
    throw new ContractReadError(
      `Could not establish the OpenKnowledge Cloud served baseline from ${remote}: ${release.message}`,
    );
  const resolved = runGit([
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/tags/${release.tag}^{commit}`,
  ]);
  const commit = resolved.stdout.trim();
  if (!resolved.ok || !/^[0-9a-f]{40,64}$/.test(commit))
    throw new ContractReadError(
      `Could not resolve the commit for the OpenKnowledge Cloud served baseline ${release.tag}: ${resolved.stderr || 'git returned no commit'}`,
    );
  process.stdout.write(`tag=${release.tag}\ncommit=${commit}\n`);
}

function main(): 0 | 1 {
  const checking = argv.includes('--check');
  const freshnessOnly = argv.includes('--freshness-only');
  if (
    freshnessOnly &&
    (!checking ||
      argv.some(
        (arg) =>
          arg === '--base' ||
          arg.startsWith('--base=') ||
          arg === '--print' ||
          arg.startsWith('--print-'),
      ))
  ) {
    process.stderr.write(
      'Usage: --check --freshness-only\n--freshness-only requires --check and cannot be combined with --base or --print-*.\n',
    );
    return 1;
  }
  if (argv.includes('--print-floor')) {
    const floor = resolveCloudAppFloor({ note: (line) => process.stderr.write(`${line}\n`) });
    process.stdout.write(floor ?? '');
    return 0;
  }
  timeLeftFor('cloud-tool-contract', argv.slice(2));
  if (argv.includes('--print-fragment-format')) {
    const format = resolveServedFragmentFormat({
      note: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(String(format));
    return 0;
  }
  if (argv.includes('--print-release-baseline')) {
    printCloudReleaseBaseline(process.env.OK_CLOUD_RELEASE_REMOTE || 'origin');
    return 0;
  }
  if (argv.includes('--print-served-release-baseline')) {
    printServedCloudReleaseBaseline(process.env.OK_CLOUD_RELEASE_REMOTE || 'origin');
    return 0;
  }
  const committed = existsSync(SNAPSHOT) ? readFileSync(SNAPSHOT, 'utf8') : undefined;
  const current = buildCloudToolContract();
  const closed = closedOutputs(current);
  if (closed.length > 0) {
    process.stderr.write(
      `These advertised tool outputs are closed, so a field or value added later breaks clients that validate them:\n${bullet(closed)}\nWrap the output schema in openedOutput() (src/mcp/brain/shared/open-output.ts).` +
        '\n',
    );
    return 1;
  }
  if (freshnessOnly) {
    if (committed !== undefined) {
      try {
        JSON.parse(committed);
      } catch (error) {
        throw new ContractReadError(
          `${CLOUD_SNAPSHOT.file} is not valid JSON (${(error as Error).message}).`,
        );
      }
    }
    if (committed !== serializeContract(current)) {
      const message =
        committed === undefined
          ? `${CLOUD_SNAPSHOT.file} is missing. Run: ${CLOUD_SNAPSHOT.regenerate}`
          : staleSnapshot(CLOUD_SNAPSHOT);
      process.stderr.write(`${message}\n`);
      return 1;
    }
    process.stdout.write(
      'Cloud tool snapshot freshness checked; Cloud release compatibility omitted (--freshness-only).\n',
    );
    return 0;
  }
  const policy = releaseBreakPolicy({
    env: process.env,
    readFile: (path) => readFileSync(path, 'utf8'),
    git: runGit,
  });
  const streams: OutputStreams = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    githubActions: process.env.GITHUB_ACTIONS === 'true',
  };
  const ref = argv.find((arg) => arg.startsWith('--base='))?.slice('--base='.length) || undefined;
  const base = ref ? { ref, snapshot: readBaseSnapshot(ref) } : undefined;
  const remote = process.env.OK_CLOUD_RELEASE_REMOTE || 'origin';
  const approvalPath = fileURLToPath(new URL('../cloud-greenfield-approval.json', import.meta.url));
  const approvalExists = existsSync(approvalPath);
  let stableRead: NewestStable | undefined;
  const newestStable = () => (stableRead ??= readNewestStable());
  const release = needsLatestCloudRelease(checking, approvalExists, policy.mode)
    ? readPublicApiBaseline(newestStable, () =>
        readLatestCloudRelease(
          remote,
          runGit,
          process.env.OK_CLOUD_RELEASE_BASELINE_TAG,
          OFFLINE_RELEASE_INPUTS,
        ),
      )
    : undefined;
  const currentApi =
    release === undefined
      ? undefined
      : (JSON.parse(readFileSync(PUBLIC_API_SNAPSHOT, 'utf8')) as PublicApiDocument);
  const accepted =
    release === undefined ? undefined : parseAcceptedBreaks(readFileSync(ACCEPTED_BREAKS, 'utf8'));
  if (release?.kind === 'found')
    process.stdout.write(`Breaks against ${release.tag} are checked because ${policy.because}.\n`);
  else if (release === undefined && checking)
    process.stdout.write(
      `Breaks against the /v1 baseline release are not checked because ${policy.because}.\n`,
    );
  let approval: GreenfieldApproval | undefined;
  if (
    approvalExists &&
    release !== undefined &&
    currentApi !== undefined &&
    accepted !== undefined
  ) {
    const resolved = resolveGreenfieldApproval({
      approvalPath,
      readRecord: () => readFileSync(approvalPath, 'utf8'),
      readToolBaseline: (tag) => showAtRevision(runGit, tag, 'cloud-tool-contract.json'),
      release,
      tools: current,
      api: currentApi,
      accepted,
    });
    if (resolved.notice !== undefined) process.stdout.write(`${resolved.notice}\n`);
    if (resolved.kind === 'refused') {
      process.stderr.write(`${resolved.refusal}\n`);
      return 1;
    }
    approval = resolved.approval;
  }
  const readMajors = (): AppMajors => ({
    ...appMajorsAt(ref ?? 'HEAD', (line: string) => process.stdout.write(`${line}\n`)),
    countsCommittedChangesets: ref !== undefined,
  });
  const { result, report } = gateResult(
    committed,
    current,
    readMajors,
    base,
    approval?.toolBreaks,
    policy.mode,
  );
  if (report?.status === 'reported') writeReport(streams, report.message);
  else if (report !== null) process.stdout.write(`${report.message}\n`);
  const api =
    release === undefined || currentApi === undefined || accepted === undefined
      ? undefined
      : checkPublicApi(
          release,
          currentApi,
          accepted,
          approval?.apiBreaks,
          newestStable,
          release.kind === 'found' ? publicApiBaseFor(ref) : undefined,
          { launchWindow: V1_BETA_LAUNCH_WINDOW },
        );
  if (approval)
    process.stdout.write(
      `Intentional greenfield breaking changes authorized: ${approval.review}. Existing clients may be incompatible; production activation remains a separate decision.\n`,
    );
  if (checking) return writeCheckOutcomes(result, api, streams) ? 0 : 1;
  if (result.status === 'reported') writeReport(streams, result.message);
  if (api?.status === 'reported') writeReport(streams, api.message);
  if (api?.status === 'breaking') {
    process.stderr.write(`${api.message}\n`);
    return 1;
  }
  if (result.status === 'breaking') {
    process.stderr.write(`${result.message}\n`);
    return 1;
  }
  writeFileSync(SNAPSHOT, serializeContract(current));
  process.stdout.write(`Wrote ${SNAPSHOT}\n`);
  return 0;
}

export function workflowCommandData(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

if (fileURLToPath(import.meta.url) === argv[1]) {
  try {
    callerDeadline = readCallerDeadline(process.env.OK_STEP_DEADLINE_EPOCH_MS);
    process.exitCode = main();
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    const stack =
      failure instanceof Error &&
      !(failure instanceof ContractReadError || failure instanceof AppMajorReadError)
        ? `${failure.stack}\n`
        : '';
    process.stderr.write(`::error::${workflowCommandData(message)}\n${stack}`);
    process.exitCode = 1;
  }
}
