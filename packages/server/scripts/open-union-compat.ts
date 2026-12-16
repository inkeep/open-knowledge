import { isDeepStrictEqual } from 'node:util';
import { CLOSED_RESPONSE_UNION, OPEN_UNION_KEY } from '../../core/src/public-api/response-union.ts';

type Schema = Record<string, unknown>;

function isObject(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function literalKind(kind: unknown): string | undefined {
  if (!isObject(kind)) return undefined;
  if (typeof kind.const === 'string') return kind.const;
  if (Array.isArray(kind.enum) && kind.enum.length === 1 && typeof kind.enum[0] === 'string')
    return kind.enum[0];
  return undefined;
}

export const UNLISTED_KINDS = 'any kind the union does not list';

export function excludesListedKinds(kind: unknown): boolean {
  return (
    isObject(kind) &&
    kind.type === 'string' &&
    kind.const === undefined &&
    kind.enum === undefined &&
    isObject(kind.not) &&
    Array.isArray(kind.not.enum) &&
    kind.not.enum.every((listed) => typeof listed === 'string')
  );
}

function directKind(branch: unknown): string | undefined {
  return isObject(branch) && isObject(branch.properties)
    ? literalKind(branch.properties.kind)
    : undefined;
}

function conjuncts(schema: unknown): Schema[] {
  if (!isObject(schema)) return [];
  return Array.isArray(schema.allOf) ? [schema, ...schema.allOf.flatMap(conjuncts)] : [schema];
}

function nullType(type: unknown) {
  return type === 'null' || (Array.isArray(type) && type.length === 1 && type[0] === 'null');
}

export function branchKind(branch: unknown): string | null | undefined {
  const parts = conjuncts(branch);
  if (parts.some(({ type }) => nullType(type))) return null;
  if (!parts.some(({ required }) => Array.isArray(required) && required.includes('kind')))
    return undefined;
  const kinds = new Set<string>();
  for (const { properties } of parts) {
    if (!isObject(properties)) continue;
    for (const tag of conjuncts(properties.kind)) {
      const kind = literalKind(tag);
      if (kind !== undefined) kinds.add(kind);
      else if (excludesListedKinds(tag)) kinds.add(UNLISTED_KINDS);
    }
  }
  return kinds.size === 1 ? kinds.values().next().value : undefined;
}

const ANNOTATIONS = new Set([
  'description',
  'title',
  'examples',
  'deprecated',
  '$comment',
  'x-openknowledge-omitted-when',
]);

const GROUP_ANNOTATIONS = new Set([
  ...ANNOTATIONS,
  'discriminator',
  OPEN_UNION_KEY,
  CLOSED_RESPONSE_UNION,
]);

const INDEPENDENT = new Set([
  ...GROUP_ANNOTATIONS,
  'type',
  'required',
  'minProperties',
  'maxProperties',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
]);

export function withReplySiblings(target: unknown, { $ref: _ref, ...siblings }: Schema) {
  if (Object.keys(siblings).length === 0) return target;
  const { allOf, ...rest } = siblings;
  return { ...rest, allOf: [target, ...(Array.isArray(allOf) ? allOf : [])] };
}

function combineFields(parts: Schema[]): Schema | undefined {
  const merged: Schema = {};
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      const prior = merged[key];
      if (!Object.hasOwn(merged, key) || GROUP_ANNOTATIONS.has(key)) merged[key] = value;
      else if (key === 'required' && Array.isArray(prior) && Array.isArray(value))
        merged.required = [...new Set([...prior, ...value])];
      else if (key === 'properties' && isObject(prior) && isObject(value)) {
        if (Object.keys(value).some((name) => Object.hasOwn(prior, name))) return undefined;
        merged.properties = { ...prior, ...value };
      } else if (!isDeepStrictEqual(prior, value)) return undefined;
    }
  }
  return merged;
}

const FIELD_KEYWORDS = new Set([
  ...INDEPENDENT,
  'properties',
  'patternProperties',
  'additionalProperties',
  'prefixItems',
  'items',
]);

export function replyFields(schema: Schema): Schema {
  if (!Array.isArray(schema.allOf) || !schema.allOf.every(isObject)) return schema;
  const { allOf, ...own } = schema;
  const parts = [...allOf, own];
  if (!parts.every((part) => Object.keys(part).every((key) => FIELD_KEYWORDS.has(key))))
    return schema;
  return combineFields(parts) ?? schema;
}

function hasFields(schema: Schema) {
  return 'properties' in schema || 'prefixItems' in schema;
}

const PROPERTY_MIXIN_KEYS = new Set(['type', 'properties', 'required', ...ANNOTATIONS]);

function isPropertyMixin(part: Schema): boolean {
  return (
    isObject(part.properties) &&
    (part.type === undefined || part.type === 'object') &&
    Object.keys(part).every((key) => PROPERTY_MIXIN_KEYS.has(key))
  );
}

function withoutAnnotations(part: Schema): Schema {
  return Object.fromEntries(Object.entries(part).filter(([key]) => !ANNOTATIONS.has(key)));
}

function fieldsOnEveryBranch(parts: Schema[]): Schema | undefined {
  const unions = parts.filter((part) => Array.isArray(part.oneOf) || Array.isArray(part.anyOf));
  const [union] = unions;
  if (union === undefined || unions.length > 1) return undefined;
  const fields = parts.filter((part) => part !== union);
  if (fields.length === 0 || !fields.every(isPropertyMixin)) return undefined;
  const keyword = Array.isArray(union.oneOf) ? 'oneOf' : 'anyOf';
  const { [keyword]: branches, ...group } = union;
  if (!Array.isArray(branches) || !branches.every(isObject)) return undefined;
  if (!Object.keys(group).every((key) => GROUP_ANNOTATIONS.has(key))) return undefined;
  const added = fields.map(withoutAnnotations);
  const merged = branches.map((branch) => combineFields([branch, ...added]));
  return merged.every(isObject) ? { ...group, [keyword]: merged } : undefined;
}

export function orderedReplyScope(schema: Schema): Schema {
  if (!Array.isArray(schema.allOf) || !schema.allOf.every(isObject)) return schema;
  const { allOf, ...own } = schema;
  const parts = [...allOf, own];
  const distributed = fieldsOnEveryBranch(parts.filter((part) => Object.keys(part).length > 0));
  if (distributed !== undefined) return distributed;
  const scoped = parts.some(
    (part) => 'additionalProperties' in part || 'unevaluatedProperties' in part,
  );
  const complex = parts.filter((part) =>
    Object.keys(part).some((key) => !INDEPENDENT.has(key) && (scoped || key !== 'properties')),
  );
  if (complex.length <= 1) {
    const merged = combineFields(parts);
    if (merged) return merged;
  }
  return {
    ...schema,
    allOf: allOf.toSorted((a, b) => Number(hasFields(b)) - Number(hasFields(a))),
  };
}

function validation(value: unknown) {
  if (!isObject(value)) return value === false ? false : undefined;
  const rules = Object.entries(value).filter(([key]) => !ANNOTATIONS.has(key));
  return rules.length > 0 ? Object.fromEntries(rules) : undefined;
}

function allowsString(schema: unknown): boolean {
  if (!isObject(schema)) return schema !== false;
  const { type, allOf, oneOf, anyOf } = schema;
  if (Array.isArray(type) ? !type.includes('string') : type !== undefined && type !== 'string')
    return false;
  if (Array.isArray(allOf) && !allOf.every(allowsString)) return false;
  return [oneOf, anyOf].every((choices) => !Array.isArray(choices) || choices.some(allowsString));
}

function retainsLimit(limit: Schema | false, values: unknown[]): boolean {
  if (values.includes(false)) return true;
  if (limit === false) return false;
  const rules = values.flatMap(conjuncts);
  return Object.entries(limit).every(([key, bound]) => {
    if (key === 'maxLength' && typeof bound === 'number')
      return rules.some(
        (rule) =>
          !allowsString(rule) || (typeof rule.maxLength === 'number' && rule.maxLength <= bound),
      );
    return rules.some((rule) => isDeepStrictEqual(rule[key], bound));
  });
}

function propertyRules(part: Schema, map: string, name: string): unknown[] {
  const fields = part[map];
  const rules = isObject(fields) && Object.hasOwn(fields, name) ? [fields[name]] : [];
  if (map === 'properties' && isObject(part.patternProperties))
    for (const [pattern, rule] of Object.entries(part.patternProperties))
      if (new RegExp(pattern, 'u').test(name)) rules.push(rule);
  return rules;
}

function prefix(schema: Schema): unknown[] {
  return Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
}

export function lostReplyScope(before: Schema, after: Schema): string | undefined {
  if (!Array.isArray(before.allOf)) return undefined;
  const previous = conjuncts(before);
  const current = conjuncts(after);
  for (const constraint of previous) {
    const items = validation(constraint.items);
    if (items !== undefined) {
      const start = prefix(constraint).length;
      const end = Math.max(...previous.map((part) => prefix(part).length));
      for (let index = start; index < end; index++) {
        const rules = current.map((part) => prefix(part)[index] ?? part.items);
        if (!retainsLimit(items, rules)) return 'items no longer applies to the same prefix items';
      }
    }
    const limit = validation(constraint.additionalProperties);
    if (limit === undefined) continue;
    for (const map of ['properties', 'patternProperties']) {
      const names = previous.flatMap((part) => (isObject(part[map]) ? Object.keys(part[map]) : []));
      const lost = [...new Set(names)].filter((name) => {
        if (propertyRules(constraint, map, name).length > 0) return false;
        const rules = current.flatMap((part) => {
          const direct = propertyRules(part, map, name);
          return direct.length > 0 ? direct : [part.additionalProperties];
        });
        return !retainsLimit(limit, rules);
      });
      if (lost.length)
        return `additionalProperties no longer applies to ${map} ${JSON.stringify(lost)}`;
    }
  }
  return undefined;
}

type Choice = 'anyOf' | 'oneOf';

function plainNull(branch: unknown) {
  return (
    isObject(branch) &&
    nullType(branch.type) &&
    Object.keys(branch).every((key) => key === 'type' || ANNOTATIONS.has(key))
  );
}

function leaves(branches: readonly unknown[], choice: Choice, response: boolean): unknown[] {
  let nullable = false;
  return branches.flatMap((branch) => {
    let group = [branch];
    if (isObject(branch)) {
      for (const key of ['oneOf', 'anyOf'] as const) {
        const nested = branch[key];
        if (
          Array.isArray(nested) &&
          Object.keys(branch).every((k) => k === key || GROUP_ANNOTATIONS.has(k))
        )
          group = leaves(nested, key, response);
      }
    }
    if (response && choice === 'anyOf') {
      const index = group.findIndex(plainNull);
      if (index !== -1) {
        if (nullable) group.splice(index, 1);
        nullable = true;
      }
    }
    return group;
  });
}

export function compareUnionKinds(
  before: readonly unknown[],
  after: readonly unknown[],
  {
    open,
    choice,
    direction = 'response',
  }: { open: boolean; choice: Choice; direction?: 'response' | 'tool-output' },
) {
  const previous = leaves(before, choice, direction === 'response');
  const current = leaves(after, choice, direction === 'response');
  const identify = direction === 'response' ? branchKind : directKind;
  const breaks: string[] = [];
  const index = (branches: unknown[], missing: string) => {
    const kinds = new Map<string | null, unknown>();
    for (const branch of branches) {
      const kind = identify(branch);
      if (kind === undefined) breaks.push(missing);
      else {
        if (kinds.has(kind))
          breaks.push(
            kind === null ? 'the null variant was reused' : `the kind "${kind}" was reused`,
          );
        kinds.set(kind, branch);
      }
    }
    return kinds;
  };
  const known = index(previous, 'a base variant has no single kind');
  if (!open && breaks.length > 0) return undefined;
  const next = index(current, 'a variant has no single kind');
  const identifiable = breaks.length === 0;
  const retained: unknown[] = [];
  for (const kind of known.keys()) {
    if (next.has(kind)) retained.push(next.get(kind));
    else
      breaks.push(
        kind === null
          ? 'the null variant was removed'
          : `the ${JSON.stringify([['kind', kind]])} variant was removed`,
      );
  }
  const surviving = previous.filter((branch) => {
    const kind = identify(branch);
    return kind === undefined || next.has(kind);
  });
  const added = [...next].flatMap(([kind, branch]) => (known.has(kind) ? [] : [branch]));
  return {
    previous,
    current,
    breaks,
    surviving,
    match: identifiable ? { retained, added } : undefined,
  };
}
