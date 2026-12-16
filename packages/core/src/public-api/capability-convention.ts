export const CAPABILITY_RULES = [
  'capability-object-shape',
  'capability-optional',
  'capability-entry-field',
  'reason-enum',
  'reasons-outside-capabilities',
  'capability-outside-capabilities',
  'role-optional',
] as const;

export type CapabilityRule = (typeof CAPABILITY_RULES)[number];

const CAPABILITY_LIKE = /^can[A-Z]/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const COMPONENT_REF = /^#\/components\/schemas\/([^/]+)$/;

const SUBSCHEMA_KEYWORDS: readonly (readonly [keyword: string, suffix: string])[] = [
  ['items', '[]'],
  ['prefixItems', '[]'],
  ['contains', '[]'],
  ['additionalItems', '[]'],
  ['unevaluatedItems', '[]'],
  ['additionalProperties', '{}'],
  ['unevaluatedProperties', '{}'],
  ['allOf', ''],
  ['anyOf', ''],
  ['oneOf', ''],
  ['not', ''],
  ['if', ''],
  ['then', ''],
  ['else', ''],
  ['propertyNames', ''],
  ['contentSchema', ''],
];

const SUBSCHEMA_MAP_KEYWORDS: readonly (readonly [keyword: string, suffix: string])[] = [
  ['patternProperties', '{}'],
  ['dependentSchemas', ''],
  ['dependencies', ''],
  ['$defs', ''],
  ['definitions', ''],
];

const ANNOTATION_KEYWORDS = [
  'description',
  'title',
  'deprecated',
  'examples',
  'example',
  'default',
  'readOnly',
  'writeOnly',
  '$comment',
  'x-openknowledge-omitted-when',
];
const NARROWING_KEYWORDS = ['const', 'enum', 'x-extensible-enum', 'anyOf', 'oneOf', 'allOf', 'not'];
const ENUM_KEYWORDS = ['enum', 'x-extensible-enum'];
const COMPOSITION_KEYWORDS = ['anyOf', 'oneOf', 'allOf', 'not'];
const ENTRY_FIELDS = ['allowed', 'reasons'] as const;

type Schema = Readonly<Record<string, unknown>>;

export interface CapabilityDocument {
  readonly name: string;
  readonly operations: readonly Readonly<Record<string, unknown>>[];
  readonly schemas: Readonly<Record<string, unknown>>;
}

export interface CapabilityViolation {
  readonly location: string;
  readonly rule: CapabilityRule;
  readonly expected: string;
  readonly operations: readonly string[];
}

export interface CapabilityReport {
  readonly violations: readonly CapabilityViolation[];
  readonly capabilityObjects: readonly string[];
}

interface Walk {
  readonly document: string;
  readonly schemas: Readonly<Record<string, unknown>>;
  readonly visited: Set<string>;
  report(location: string, rule: CapabilityRule, expected: string): void;
  recognize(location: string): void;
}

interface Branch {
  readonly schema: Schema;
  readonly at: string;
  readonly mixed?: string;
}

interface FieldIssue {
  readonly rule: CapabilityRule;
  readonly expected: string;
}

interface Entry {
  readonly branch: Branch;
  readonly properties: Schema;
  readonly required: unknown;
}

function isSchema(node: unknown): node is Schema {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
}

function child(at: string, name: string): string {
  return IDENTIFIER.test(name) ? `${at}.${name}` : `${at}[${JSON.stringify(name)}]`;
}

function referencedComponent(
  node: Schema,
  at: string,
  walk: Walk,
): { readonly name: string; readonly schema: Schema } | undefined {
  const ref = node.$ref;
  if (ref === undefined) return undefined;
  const name = typeof ref === 'string' ? COMPONENT_REF.exec(ref)?.[1] : undefined;
  const schema = name === undefined ? undefined : walk.schemas[name];
  if (name === undefined || !isSchema(schema))
    throw new Error(
      `${at} refers to ${String(ref)}, which is not a schema in the document's components`,
    );
  return { name: `${walk.document} ${name}`, schema };
}

function siblingsOf(node: Schema): Schema {
  return Object.fromEntries(
    Object.entries(node).filter(
      ([keyword]) => keyword !== '$ref' && !ANNOTATION_KEYWORDS.includes(keyword),
    ),
  );
}

function mixedForm(node: Schema): string | undefined {
  if (node.$ref !== undefined) {
    const beside = Object.keys(siblingsOf(node));
    return beside.length > 0 ? `a $ref with ${beside.join(' and ')} beside it` : undefined;
  }
  const composed = COMPOSITION_KEYWORDS.filter((keyword) => node[keyword] !== undefined);
  return composed.length > 0 && node.properties !== undefined
    ? `an object with ${composed.join(' and ')} beside its own properties`
    : undefined;
}

function mixedMessage(subject: string, mixed: string): string {
  return `${subject} written plainly or as one $ref, found ${mixed}, which this check reports rather than evaluates`;
}

function resolveSchema(node: unknown, at: string, walk: Walk): Schema {
  const seen = new Set<string>();
  let current = node;
  let beside: Schema = {};
  while (isSchema(current)) {
    const component = referencedComponent(current, at, walk);
    if (component === undefined || seen.has(component.name)) return { ...current, ...beside };
    seen.add(component.name);
    beside = { ...siblingsOf(current), ...beside };
    current = component.schema;
  }
  return beside;
}

function shapeOf(schema: Schema): string {
  const parts = [
    ...(typeof schema.type === 'string' ? [`type ${schema.type}`] : []),
    ...(Array.isArray(schema.type) ? [`types ${schema.type.join(', ')}`] : []),
    ...(schema.const === undefined ? [] : [`const ${JSON.stringify(schema.const)}`]),
    ...ENUM_KEYWORDS.flatMap((keyword) =>
      schema[keyword] === undefined ? [] : [`${keyword} ${JSON.stringify(schema[keyword])}`],
    ),
    ...COMPOSITION_KEYWORDS.filter((keyword) => schema[keyword] !== undefined),
  ];
  return parts.length > 0 ? parts.join(', ') : 'a schema with no type';
}

function isPlain(schema: Schema, type: string): boolean {
  return (
    schema.type === type && NARROWING_KEYWORDS.every((keyword) => schema[keyword] === undefined)
  );
}

function objectBranches(
  node: unknown,
  at: string,
  walk: Walk,
  seen: ReadonlySet<string> = new Set(),
): Branch[] {
  if (!isSchema(node)) return [{ schema: {}, at }];
  const mixed = mixedForm(node);
  if (mixed !== undefined) return [{ schema: node, at, mixed }];
  const component = referencedComponent(node, at, walk);
  if (component !== undefined)
    return seen.has(component.name)
      ? []
      : objectBranches(component.schema, component.name, walk, new Set([...seen, component.name]));
  const members = [node.anyOf, node.oneOf, node.allOf].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );
  if (members.length > 0)
    return members.flatMap((member) => objectBranches(member, at, walk, seen));
  return node.type === 'null' ? [] : [{ schema: node, at }];
}

function enumeratedValues(item: Schema, at: string, walk: Walk): string | undefined {
  for (const keyword of ['const', ...ENUM_KEYWORDS])
    if (item[keyword] !== undefined) return `${keyword} ${JSON.stringify(item[keyword])}`;
  const members = [item.anyOf, item.oneOf].flatMap((list) => (Array.isArray(list) ? list : []));
  if (
    members.length > 0 &&
    members.every((member) => resolveSchema(member, at, walk).const !== undefined)
  )
    return 'a union of constants';
  return undefined;
}

function reasonsIssue(schema: Schema, at: string, walk: Walk): FieldIssue | undefined {
  if (!isPlain(schema, 'array'))
    return {
      rule: 'capability-entry-field',
      expected: `reasons as an array of reason strings, found ${shapeOf(schema)}`,
    };
  const item = resolveSchema(schema.items, `${at}[]`, walk);
  const closed = enumeratedValues(item, `${at}[]`, walk);
  if (closed !== undefined)
    return {
      rule: 'reason-enum',
      expected: `open reason strings whose known values the description documents, never an enum or a const, found ${closed}`,
    };
  if (!isPlain(item, 'string'))
    return {
      rule: 'capability-entry-field',
      expected: `reasons as an array of reason strings, found an array of ${shapeOf(item)}`,
    };
  return undefined;
}

function fieldIssue(
  field: (typeof ENTRY_FIELDS)[number],
  schema: Schema,
  at: string,
  walk: Walk,
): FieldIssue | undefined {
  if (field === 'reasons') return reasonsIssue(schema, at, walk);
  if (field === 'allowed')
    return isPlain(schema, 'boolean')
      ? undefined
      : {
          rule: 'capability-entry-field',
          expected: `allowed as a plain boolean, with no const or enum, found ${shapeOf(schema)}`,
        };
}

function listTarget(node: unknown, at: string, walk: Walk): Branch {
  const seen = new Set<string>();
  let current = node;
  let location = at;
  while (isSchema(current)) {
    const mixed = mixedForm(current);
    if (mixed !== undefined) return { schema: current, at: location, mixed };
    const component = referencedComponent(current, location, walk);
    if (component === undefined || seen.has(component.name))
      return { schema: current, at: location };
    seen.add(component.name);
    current = component.schema;
    location = component.name;
  }
  return { schema: {}, at: location };
}

function entriesOf(node: unknown, at: string, walk: Walk): Entry[] | undefined {
  const itemsAt = at;
  const branches = objectBranches(node, itemsAt, walk);
  if (branches.length === 0) {
    walk.report(
      itemsAt,
      'capability-object-shape',
      'capability entries as objects, found only null',
    );
    return undefined;
  }
  const entries: Entry[] = [];
  for (const branch of branches) {
    if (branch.mixed !== undefined) {
      walk.report(
        branch.at,
        'capability-object-shape',
        mixedMessage('a capability entry', branch.mixed),
      );
      continue;
    }
    if (branch.schema.type !== 'object' || !isSchema(branch.schema.properties)) {
      walk.report(
        branch.at,
        'capability-object-shape',
        `a capability entry as an object that declares allowed and reasons, found ${branch.schema.type === 'object' ? 'an object with no declared properties' : shapeOf(branch.schema)}`,
      );
      continue;
    }
    entries.push({
      branch,
      properties: branch.schema.properties,
      required: branch.schema.required,
    });
  }
  return entries.length === branches.length ? entries : undefined;
}

function checkEntries(entries: readonly Entry[], walk: Walk): void {
  for (const entry of entries) {
    for (const field of ENTRY_FIELDS) {
      const location = child(entry.branch.at, field);
      if (!Object.hasOwn(entry.properties, field)) {
        walk.report(
          location,
          'capability-entry-field',
          `${field} declared and required on every capability entry, found it undeclared`,
        );
        continue;
      }
      if (!Array.isArray(entry.required) || !entry.required.includes(field))
        walk.report(
          location,
          'capability-entry-field',
          `${field} declared and required on every capability entry, found it optional`,
        );
      const issue = fieldIssue(
        field,
        resolveSchema(entry.properties[field], location, walk),
        location,
        walk,
      );
      if (issue !== undefined) walk.report(location, issue.rule, issue.expected);
    }
    walkProperties(entry.properties, entry.required, entry.branch.at, walk, true);
  }
}

function checkCapabilities(node: unknown, at: string, walk: Walk): void {
  const list = listTarget(node, at, walk);
  if (list.mixed !== undefined) {
    walk.report(list.at, 'capability-object-shape', mixedMessage('capabilities', list.mixed));
    return;
  }
  if (!isPlain(list.schema, 'object') || !isSchema(list.schema.properties)) {
    walk.report(
      list.at,
      'capability-object-shape',
      `capabilities as an object keyed by action, found ${shapeOf(list.schema)}`,
    );
    return;
  }
  if (list.schema.additionalProperties === false) {
    walk.report(list.at, 'capability-object-shape', 'capabilities permit unknown action keys');
  }
  const entries: Entry[] = [];
  for (const [action, schema] of Object.entries(list.schema.properties)) {
    const actionAt = child(list.at, action);
    if (!isRequired(list.schema.required, action))
      walk.report(actionAt, 'capability-optional', 'every known action is required');
    const found = entriesOf(schema, actionAt, walk);
    if (found === undefined) return;
    entries.push(...found);
  }
  walk.recognize(list.at);
  checkEntries(entries, walk);
}

function isRequired(required: unknown, name: string): boolean {
  return Array.isArray(required) && required.includes(name);
}

function walkProperties(
  properties: Schema,
  required: unknown,
  at: string,
  walk: Walk,
  entry = false,
): void {
  const declares = (name: string) => Object.hasOwn(properties, name);
  if (declares('capabilities')) {
    const location = child(at, 'capabilities');
    if (!isRequired(required, 'capabilities'))
      walk.report(
        location,
        'capability-optional',
        'capabilities required wherever an object declares it, found it optional',
      );
    checkCapabilities(properties.capabilities, location, walk);
    if (declares('role') && !isRequired(required, 'role'))
      walk.report(
        child(at, 'role'),
        'role-optional',
        'role required, nullable if need be, wherever it is declared beside capabilities, found it optional',
      );
  }
  for (const [name, property] of Object.entries(properties)) {
    if (name === 'capabilities') continue;
    const location = child(at, name);
    if (name === 'capabilityReasons') {
      walk.report(
        location,
        'reasons-outside-capabilities',
        'no capabilityReasons: each capability entry carries its own reasons, found capabilityReasons',
      );
      continue;
    }
    if (!entry && CAPABILITY_LIKE.test(name))
      walk.report(
        location,
        'capability-outside-capabilities',
        `"${name}" only as a field of an entry in a capabilities object, found it outside one`,
      );
    if (entry && (ENTRY_FIELDS as readonly string[]).includes(name)) continue;
    walkSchema(property, location, walk);
  }
}

function walkSchema(node: unknown, at: string, walk: Walk): void {
  if (Array.isArray(node)) {
    for (const member of node) walkSchema(member, at, walk);
    return;
  }
  if (!isSchema(node)) return;
  const component = referencedComponent(node, at, walk);
  if (component !== undefined && !walk.visited.has(component.name)) {
    walk.visited.add(component.name);
    walkSchema(component.schema, component.name, walk);
  }
  if (isSchema(node.properties)) walkProperties(node.properties, node.required, at, walk);
  for (const [keyword, suffix] of SUBSCHEMA_KEYWORDS)
    walkSchema(node[keyword], `${at}${suffix}`, walk);
  for (const [keyword, suffix] of SUBSCHEMA_MAP_KEYWORDS) {
    const map = node[keyword];
    if (isSchema(map))
      for (const member of Object.values(map)) walkSchema(member, `${at}${suffix}`, walk);
  }
}

export function capabilityConventionReport(document: CapabilityDocument): CapabilityReport {
  const findings = new Map<
    string,
    { location: string; rule: CapabilityRule; expected: string; operations: Set<string> }
  >();
  const recognized = new Set<string>();
  for (const operation of document.operations) {
    const { operationId, responses } = operation;
    if (typeof operationId !== 'string')
      throw new Error(`An operation in the ${document.name} document has no operationId`);
    const walk: Walk = {
      document: document.name,
      schemas: document.schemas,
      visited: new Set(),
      report(location, rule, expected) {
        const key = `${location}\n${rule}`;
        const found = findings.get(key) ?? { location, rule, expected, operations: new Set() };
        found.operations.add(operationId);
        findings.set(key, found);
      },
      recognize(location) {
        recognized.add(location);
      },
    };
    for (const [status, response] of Object.entries(isSchema(responses) ? responses : {})) {
      const at = `${document.name} ${operationId} ${status}`;
      if (!isSchema(response)) continue;
      if (response.$ref !== undefined)
        throw new Error(`${at} refers to a response component, which this check does not read`);
      for (const media of Object.values(isSchema(response.content) ? response.content : {}))
        if (isSchema(media)) walkSchema(media.schema, at, walk);
    }
  }
  const violations = [...findings.values()]
    .map(({ operations, ...violation }) => ({ ...violation, operations: [...operations].sort() }))
    .sort((left, right) =>
      left.location === right.location
        ? CAPABILITY_RULES.indexOf(left.rule) - CAPABILITY_RULES.indexOf(right.rule)
        : left.location < right.location
          ? -1
          : 1,
    );
  return { violations, capabilityObjects: [...recognized].sort() };
}

export function describeCapabilityViolation(violation: CapabilityViolation): string {
  const shown = violation.operations.slice(0, 3).join(', ');
  const more = violation.operations.length - 3;
  return `${violation.location}: ${violation.rule}, expected ${violation.expected} (reached from ${shown}${more > 0 ? ` and ${more} more` : ''})`;
}
