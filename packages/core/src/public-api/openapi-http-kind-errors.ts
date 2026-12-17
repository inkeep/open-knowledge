import { isDeepStrictEqual } from 'node:util';
import { PUBLIC_API_ERROR_CODES } from './error-codes.ts';
import { ERROR_STATUSES } from './errors/causes/index.ts';
import {
  errorCodeComponentName,
  errorMeaning,
  PROBLEM_TYPE_ONLY,
} from './openapi-document-builders.ts';
import { eachSchemaNode, isRecord, referencedName } from './openapi-error-lists.ts';
import { COMPONENT_SCHEMA_REF } from './openapi-unlisted.ts';
import { OPEN_ENUM_KEY } from './response-enum.ts';

type JsonRecord = Record<string, unknown>;

const HTTP_KIND_CODES: ReadonlySet<string> = new Set(PUBLIC_API_ERROR_CODES);

const TYPE_ONLY = {
  required: ['type'],
  description: 'Details that carry only the problem `type`.',
};

interface DataModel {
  readonly name: string;
  readonly description: string;
  readonly fields: Readonly<Record<string, string>>;
}

const DATA_MODELS: Readonly<Record<string, DataModel>> = {
  NOT_FOUND: {
    name: 'MissingResource',
    description: 'What was not found. Each operation narrows `resource` to the values it returns.',
    fields: {
      resource:
        'The kind of resource that is missing or that you cannot access. `brain` also means a brain you cannot reach.',
    },
  },
  BAD_REQUEST: {
    name: 'InvalidRequestDetails',
    description:
      'Why the request is invalid. Validation errors list each problem in `issues`. Other `400` errors may include `type`, `field` or `detail`.',
    fields: {
      field: 'The header or request field that caused the error, when one did.',
      detail: 'How to correct the request, when the server can say.',
    },
  },
  PRECONDITION_FAILED: {
    name: 'CurrentEtag',
    description: 'The current version of what the request named. Read it again before retrying.',
    fields: { etag: 'The current `etag`. Each operation names the version it reports.' },
  },
  PAYLOAD_TOO_LARGE: {
    name: 'SizeLimit',
    description: 'Which size limit refused the request. Byte counts are included when measured.',
    fields: {
      committed: 'Always `false`: the request made no changes.',
      maxBytes: 'The size limit in bytes that the request exceeded.',
    },
  },
};

interface Variant {
  readonly name: string;
  readonly envelope: JsonRecord;
  readonly dataRequired: boolean;
  readonly alternatives: readonly string[];
  readonly typeOnly: boolean;
  readonly dataDescription?: string;
  readonly groups: readonly string[];
}

function propertiesOf(schema: unknown): Record<string, JsonRecord> {
  return isRecord(schema) && isRecord(schema.properties)
    ? (schema.properties as Record<string, JsonRecord>)
    : {};
}

function withoutDescription({ description: _description, ...schema }: JsonRecord): JsonRecord {
  return schema;
}

function dataAlternatives(
  data: unknown,
  schemas: Readonly<Record<string, unknown>>,
  where: string,
): { alternatives: string[]; typeOnly: boolean; dataDescription?: string; groups: string[] } {
  const members =
    isRecord(data) && Array.isArray(data.anyOf) ? data.anyOf : isRecord(data) ? [data] : [];
  let typeOnly = false;
  let dataDescription: string | undefined;
  const alternatives: string[] = [];
  const groups: string[] = [];
  for (const member of members) {
    const name = referencedName(member);
    if (name === PROBLEM_TYPE_ONLY) typeOnly = true;
    else if (name !== undefined && isRecord(schemas[name])) {
      const union = schemas[name];
      if (isRecord(union) && typeof union.description === 'string')
        dataDescription = union.description;
      const branches = isRecord(union) ? (union.anyOf ?? union.oneOf) : undefined;
      if (Array.isArray(branches)) groups.push(name);
      if (Array.isArray(branches))
        for (const branch of branches) {
          const member = referencedName(branch);
          if (member === undefined) throw new Error(`${where} has an inline data alternative`);
          alternatives.push(member);
        }
      else alternatives.push(name);
    } else throw new Error(`${where} has data that is not a named model`);
  }
  return {
    alternatives,
    typeOnly,
    groups,
    ...(dataDescription === undefined ? {} : { dataDescription }),
  };
}

function variantsByCode(schemas: Readonly<Record<string, unknown>>): Map<string, Variant[]> {
  const byCode = new Map<string, Variant[]>();
  for (const [name, envelope] of Object.entries(schemas)) {
    if (!isRecord(envelope)) continue;
    const { defined, code, data } = propertiesOf(envelope);
    if (defined?.const !== true || typeof code?.const !== 'string') continue;
    if (!HTTP_KIND_CODES.has(code.const) || data === undefined) continue;
    const { description: _description, ...shape } = data;
    if (Object.keys(shape).length === 0) continue;
    const required = Array.isArray(envelope.required) ? envelope.required : [];
    byCode.set(code.const, [
      ...(byCode.get(code.const) ?? []),
      {
        name,
        envelope,
        dataRequired: required.includes('data'),
        ...dataAlternatives(shape, schemas, name),
      },
    ]);
  }
  return byCode;
}

function loosestField(fields: readonly JsonRecord[]): JsonRecord | undefined {
  const shapes = fields.map(withoutDescription);
  const [first] = shapes;
  if (first === undefined) return undefined;
  if (shapes.every((shape) => isDeepStrictEqual(shape, first))) return first;
  const literals = shapes.flatMap((shape) => {
    const values = shape.const ?? shape.enum ?? shape[OPEN_ENUM_KEY];
    if (typeof values === 'string') return [values];
    return Array.isArray(values) && values.every((value) => typeof value === 'string')
      ? values
      : [undefined];
  });
  if (literals.every((literal) => typeof literal === 'string')) {
    const values = [...new Set(literals)];
    return shapes.some((shape) => Object.hasOwn(shape, OPEN_ENUM_KEY))
      ? { type: 'string', [OPEN_ENUM_KEY]: values, examples: values }
      : { type: 'string', enum: values };
  }
  const types = new Set(shapes.map((shape) => shape.type));
  const [type] = types;
  return types.size === 1 && typeof type === 'string' ? { type } : undefined;
}

function modelField(
  key: string,
  fields: readonly JsonRecord[],
  model: DataModel,
): JsonRecord | undefined {
  const loosest = loosestField(fields);
  if (loosest === undefined) return undefined;
  const descriptions = new Set(fields.map((field) => field.description));
  const [shared] = descriptions;
  if (descriptions.size === 1)
    return typeof shared === 'string' ? { ...loosest, description: shared } : loosest;
  const description = model.fields[key];
  if (description === undefined)
    throw new Error(`${model.name}.${key} needs a description that fits every operation`);
  return { ...loosest, description };
}

function mergedModel(
  model: DataModel,
  alternatives: readonly string[],
  schemas: Readonly<Record<string, unknown>>,
): JsonRecord {
  const sources = new Map<string, JsonRecord[]>();
  for (const name of alternatives)
    for (const [key, field] of Object.entries(propertiesOf(schemas[name])))
      sources.set(key, [...(sources.get(key) ?? []), field]);
  const passesOtherFields = alternatives.filter((name) => {
    const schema = schemas[name];
    return isRecord(schema) && schema.additionalProperties !== undefined;
  });
  const properties: Record<string, JsonRecord> = {};
  for (const [key, fields] of sources) {
    if (fields.length < 2) continue;
    if (passesOtherFields.some((name) => !Object.hasOwn(propertiesOf(schemas[name]), key)))
      continue;
    const field = modelField(key, fields, model);
    if (field !== undefined) properties[key] = field;
  }
  return { type: 'object', properties, description: model.description };
}

function narrowedField(field: JsonRecord, general: JsonRecord | undefined): JsonRecord | undefined {
  if (general === undefined) return field;
  if (!isDeepStrictEqual(withoutDescription(field), withoutDescription(general))) {
    const { type, ...narrowing } = field;
    return type === general.type ? narrowing : field;
  }
  return field.description !== undefined && field.description !== general.description
    ? { description: field.description }
    : undefined;
}

function requiredOf(schema: unknown): string[] {
  return isRecord(schema) && Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
}

function narrowedData(
  variant: Variant,
  model: JsonRecord,
  schemas: Readonly<Record<string, unknown>>,
): JsonRecord {
  if (variant.alternatives.length > 1)
    return {
      type: 'object',
      anyOf: [
        ...variant.alternatives.map((name) => ({ $ref: `${COMPONENT_SCHEMA_REF}${name}` })),
        ...(variant.typeOnly ? [TYPE_ONLY] : []),
      ],
      ...(variant.dataDescription === undefined ? {} : { description: variant.dataDescription }),
    };
  const [name] = variant.alternatives;
  const alternative = name === undefined ? undefined : schemas[name];
  if (!isRecord(alternative)) throw new Error(`${variant.name} has no data model`);
  const general = propertiesOf(model);
  const properties: Record<string, JsonRecord> = {};
  for (const [key, field] of Object.entries(propertiesOf(alternative))) {
    const narrowing = narrowedField(field, general[key]);
    if (narrowing !== undefined) properties[key] = narrowing;
  }
  const required = requiredOf(alternative);
  const choice =
    variant.typeOnly && required.length > 0
      ? { anyOf: [{ required }, TYPE_ONLY] }
      : !variant.typeOnly && required.length > 0
        ? { required }
        : {};
  return {
    type: 'object',
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
    ...choice,
    ...(typeof alternative.description === 'string'
      ? { description: alternative.description }
      : {}),
  };
}

function replaceReferences(roots: unknown, name: string, replacement: () => JsonRecord): void {
  const found: JsonRecord[] = [];
  eachSchemaNode(roots, (node) => {
    if (referencedName(node) === name) found.push(node);
  });
  for (const node of found) {
    delete node.$ref;
    Object.assign(node, replacement());
  }
}

function referencedComponents(roots: unknown): Set<string> {
  const referenced = new Set<string>();
  eachSchemaNode(roots, (node) => {
    if (typeof node.$ref === 'string' && node.$ref.startsWith(COMPONENT_SCHEMA_REF))
      referenced.add(node.$ref.slice(COMPONENT_SCHEMA_REF.length));
  });
  return referenced;
}

function envelopeFor(code: string, modelName: string, title: string): JsonRecord {
  const meaning = errorMeaning(code);
  if (meaning === undefined) throw new Error(`No meaning for the ${code} error`);
  return {
    title,
    type: 'object',
    properties: {
      defined: { const: true, description: 'Always `true` for an error listed by this operation.' },
      code: {
        const: code,
        description: `\`${code}\` corresponds to HTTP \`${ERROR_STATUSES[code as keyof typeof ERROR_STATUSES]}\`.`,
      },
      message: {
        type: 'string',
        description:
          'A diagnostic message in English. Use the HTTP status, `code` and `data` to handle errors.',
      },
      data: {
        $ref: `${COMPONENT_SCHEMA_REF}${modelName}`,
        description: `Error details for \`${code}\`.`,
      },
    },
    required: ['defined', 'code', 'message'],
    additionalProperties: false,
    description: `${meaning} If present, \`data\` contains \`${modelName}\`. Each operation narrows it to what it returns.`,
  };
}

export function composeHttpKindErrors(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
  meanings: ReadonlyMap<string, string> = new Map(),
  host: 'cloud' | 'local' = 'cloud',
): void {
  const roots = [paths, schemas];
  const retired = new Set<string>();
  for (const [code, variants] of variantsByCode(schemas)) {
    const name = errorCodeComponentName(code);
    const [single] = variants;
    if (single !== undefined && variants.length === 1 && !single.typeOnly) {
      if (Object.hasOwn(schemas, name) && name !== single.name)
        throw new Error(`${name} is already a component`);
      schemas[name] = { ...single.envelope, title: name };
      if (name !== single.name) {
        replaceReferences(roots, single.name, () => ({ $ref: `${COMPONENT_SCHEMA_REF}${name}` }));
        delete schemas[single.name];
      }
      continue;
    }
    const shared = DATA_MODELS[code];
    if (shared === undefined) continue;
    const model =
      host === 'local' && code === 'BAD_REQUEST'
        ? {
            ...shared,
            name: 'LocalInvalidRequestDetails',
            description:
              'Why the request is invalid. Check `issues` for validation failures and `detail` for help correcting the request.',
          }
        : shared;
    const alternatives = [...new Set(variants.flatMap((variant) => variant.alternatives))];
    if (Object.hasOwn(schemas, name)) throw new Error(`${name} is already a component`);
    if (Object.hasOwn(schemas, model.name) && !alternatives.includes(model.name))
      throw new Error(`${model.name} is already a component`);
    const merged = mergedModel(model, alternatives, schemas);
    const generalMeaning = errorMeaning(code);
    const branches = new Map(
      variants.map((variant) => {
        const meaning = meanings.get(variant.name) ?? generalMeaning;
        const narrowing = {
          type: 'object',
          properties: { data: narrowedData(variant, merged, schemas) },
          ...(variant.dataRequired ? { required: ['data'] } : {}),
        };
        return [
          variant.name,
          {
            allOf: [{ $ref: `${COMPONENT_SCHEMA_REF}${name}` }, narrowing],
            ...(meaning !== generalMeaning ? { description: meaning } : {}),
          },
        ] as const;
      }),
    );
    for (const [variant, branch] of branches) {
      replaceReferences(roots, variant, () => structuredClone(branch));
      delete schemas[variant];
    }
    for (const alternative of alternatives) retired.add(alternative);
    for (const group of variants.flatMap((variant) => variant.groups)) retired.add(group);
    retired.add(PROBLEM_TYPE_ONLY);
    schemas[model.name] = merged;
    schemas[name] = envelopeFor(code, model.name, name);
  }
  const referenced = referencedComponents(roots);
  for (const name of retired)
    if (!referenced.has(name) && !Object.values(DATA_MODELS).some((model) => model.name === name))
      delete schemas[name];
}
