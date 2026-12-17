import { RECURSIVE_CLIENT_UNWRAP_KEYS } from '@orpc/client';
import type { PublicApiMeta } from './define.ts';

export const OPERATION_VERBS = {
  standard: ['get', 'list', 'create', 'update', 'delete'],
  association: ['add', 'remove'],
  custom: [
    'accept',
    'acknowledge',
    'apply',
    'approve',
    'cleanUp',
    'clear',
    'complete',
    'count',
    'decline',
    'discover',
    'dismiss',
    'duplicate',
    'empty',
    'end',
    'execute',
    'finalize',
    'findReplace',
    'fix',
    'handOff',
    'import',
    'install',
    'join',
    'leave',
    'lint',
    'lookup',
    'merge',
    'mark',
    'move',
    'open',
    'patch',
    'preview',
    'publish',
    'reactivate',
    'refresh',
    'register',
    'reimport',
    'rename',
    'replace',
    'resend',
    'resolve',
    'restore',
    'retire',
    'retry',
    'revert',
    'revoke',
    'rewrite',
    'save',
    'seal',
    'search',
    'stage',
    'submit',
    'switch',
    'sync',
    'test',
    'track',
    'transfer',
    'undo',
    'unlink',
    'unpublish',
    'upload',
    'write',
  ],
} as const satisfies Readonly<Record<'standard' | 'association' | 'custom', readonly string[]>>;

export const RETIRED_VERBS = {
  read: 'get',
  put: 'replace',
  set: 'update on a PATCH, replace on a PUT, or on an action the command verb, such as save',
  edit: 'update, or on an action the command verb, such as patch for a document or configuration file and open for local.skills.openExternal',
  reply: 'create',
} as const satisfies Readonly<Record<string, string>>;

export const NAMING_RULES = [
  'noun-leaf',
  'retired-verb',
  'standard-verb-with-noun',
  'standard-verb-effect',
  'update-verb-method',
  'shared-verb-needs-noun',
  'operation-id-not-derived',
  'operation-id-invalid-characters',
  'operation-id-too-long',
  'router-key-underscore',
  'router-key-reserved-segment',
  'path-segment-not-kebab',
  'namespace-not-in-path',
  'path-effect-shape',
  'action-segment-mismatch',
  'action-under-custom-read',
] as const;

export type NamingRule = (typeof NAMING_RULES)[number];

export type OperationEffect = PublicApiMeta['effect'];

export const OPERATION_ID_MAX_LENGTH = 46;

type StandardVerb = (typeof OPERATION_VERBS.standard)[number];

const STANDARD_VERB_EFFECTS: Readonly<Record<StandardVerb, OperationEffect>> = {
  get: 'read',
  list: 'read',
  create: 'create',
  update: 'update',
  delete: 'delete',
};

function effectMismatchRoutes(effect: OperationEffect): string {
  const verbs = OPERATION_VERBS.standard.filter((verb) => STANDARD_VERB_EFFECTS[verb] === effect);
  if (verbs.length === 0) {
    return 'correct the declared action effect in its own change, since a rename must not change x-openknowledge, or use a custom command verb';
  }
  const named = verbs.map((verb) => `"${verb}"`).join(' or ');
  return `use ${named}, or, if the declared ${effect} effect is wrong, correct it in its own change, since a rename must not change x-openknowledge`;
}

const OPERATION_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
const KEBAB_SEGMENT_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const METHODS_BY_EFFECT: Readonly<Record<OperationEffect, readonly string[]>> = {
  read: ['GET', 'QUERY'],
  create: ['POST'],
  update: ['PATCH', 'PUT'],
  delete: ['DELETE'],
  action: ['POST'],
};

export interface NamedOperation {
  readonly routerKey: readonly string[];
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly effect: OperationEffect;
}

export interface NamingViolation {
  readonly rule: NamingRule;
  readonly expected: string;
}

type LeafVerb =
  | { readonly verb: StandardVerb; readonly kind: 'standard' }
  | { readonly verb: string; readonly kind: 'association' | 'custom' }
  | { readonly verb: string; readonly kind: 'retired'; readonly replacement: string };

const vocabulary: readonly LeafVerb[] = [
  ...OPERATION_VERBS.standard.map((verb) => ({ verb, kind: 'standard' as const })),
  ...OPERATION_VERBS.association.map((verb) => ({ verb, kind: 'association' as const })),
  ...OPERATION_VERBS.custom.map((verb) => ({ verb, kind: 'custom' as const })),
  ...Object.entries(RETIRED_VERBS).map(([verb, replacement]) => ({
    verb,
    kind: 'retired' as const,
    replacement,
  })),
].sort((left, right) => right.verb.length - left.verb.length);

function leafVerb(leaf: string): LeafVerb | undefined {
  return vocabulary.find(
    ({ verb }) => leaf === verb || (leaf.startsWith(verb) && /[A-Z]/.test(leaf[verb.length] ?? '')),
  );
}

function operationVerb(routerKey: readonly string[]): LeafVerb | undefined {
  return leafVerb(routerKey.at(-1) ?? '');
}

function kebabCase(segment: string): string {
  return segment.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function camelCase(segment: string): string {
  return segment.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function isPathParameter(segment: string): boolean {
  return /^\{[^}]*\}$/.test(segment);
}

function staticPathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0 && !isPathParameter(segment));
}

function appearsInOrder(wanted: readonly string[], segments: readonly string[]): boolean {
  let next = 0;
  for (const segment of segments) {
    if (next < wanted.length && segment === wanted[next]) next += 1;
  }
  return next === wanted.length;
}

function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

function customVerbRead(
  operation: NamedOperation,
  contract: readonly NamedOperation[],
): NamedOperation | undefined {
  if (operation.effect === 'read') return undefined;
  const parent = parentPath(operation.path);
  return contract.find(
    (candidate) =>
      candidate.effect === 'read' &&
      candidate.path === parent &&
      operationVerb(candidate.routerKey)?.kind === 'custom',
  );
}

function sameVerbSibling(
  operation: NamedOperation,
  verb: string,
  contract: readonly NamedOperation[],
): NamedOperation | undefined {
  const parent = operation.routerKey.slice(0, -1).join('.');
  return contract.find(
    (candidate) =>
      candidate.routerKey.slice(0, -1).join('.') === parent &&
      candidate.routerKey.at(-1) !== operation.routerKey.at(-1) &&
      operationVerb(candidate.routerKey)?.verb === verb,
  );
}

function pathShapeViolation(
  effect: OperationEffect,
  path: string,
  leaf: string,
  parent: string,
  matched: LeafVerb | undefined,
): NamingViolation | undefined {
  const last = path.split('/').at(-1) ?? '';
  const ownSegment = kebabCase(leaf);
  const parentSegment = kebabCase(parent);
  switch (effect) {
    case 'read':
    case 'update':
    case 'delete': {
      if (isPathParameter(last) || leafVerb(camelCase(last)) === undefined || last === ownSegment)
        return undefined;
      return {
        rule: 'path-effect-shape',
        expected: `a path for this ${effect} operation that does not end in the verb segment /${last}, found ${path}`,
      };
    }
    case 'create': {
      const leafSegmentAllowed = matched?.kind === 'custom';
      if (last === parentSegment || (leafSegmentAllowed && last === ownSegment)) return undefined;
      return {
        rule: 'path-effect-shape',
        expected: `a create path ending in /${parentSegment}${leafSegmentAllowed ? ` or /${ownSegment}` : ''}, found ${path}`,
      };
    }
    case 'action': {
      const parentSegmentAllowed = matched?.kind === 'association';
      if (last === ownSegment || (parentSegmentAllowed && last === parentSegment)) return undefined;
      return {
        rule: 'action-segment-mismatch',
        expected:
          matched === undefined || matched.kind === 'retired'
            ? `an action path ending in the kebab-cased leaf that replaces "${leaf}", found ${path}`
            : `an action path ending in /${ownSegment}${parentSegmentAllowed ? ` or /${parentSegment}` : ''}, found ${path}`,
      };
    }
    default: {
      const unhandled: never = effect;
      throw new Error(`No path rule for the effect ${String(unhandled)}`);
    }
  }
}

export function namingViolations(
  operation: NamedOperation,
  contract: readonly NamedOperation[] = [],
): NamingViolation[] {
  const { routerKey, operationId, path, effect } = operation;
  const leaf = routerKey.at(-1) ?? '';
  const parent = routerKey.at(-2) ?? '';
  const matched = operationVerb(routerKey);
  const derived = routerKey.join('_');
  const segments = staticPathSegments(path);
  const violations: NamingViolation[] = [];

  if (matched === undefined) {
    violations.push({
      rule: 'noun-leaf',
      expected: `a router leaf that starts with a verb from OPERATION_VERBS, found "${leaf}"`,
    });
  } else if (matched.kind === 'retired') {
    violations.push({
      rule: 'retired-verb',
      expected: `the replacement for the retired verb "${matched.verb}" (${matched.replacement}), found "${leaf}"`,
    });
  } else if (matched.kind === 'standard') {
    const noun = leaf.slice(matched.verb.length);
    const resource = `${noun.charAt(0).toLowerCase()}${noun.slice(1)}`;
    const verbEffect = STANDARD_VERB_EFFECTS[matched.verb];
    const effectMatches = verbEffect === effect;
    const routes = effectMismatchRoutes(effect);
    if (noun.length > 0) {
      violations.push({
        rule: 'standard-verb-with-noun',
        expected: effectMatches
          ? `"${matched.verb}" alone, with "${resource}" moved up a level as a resource, found "${leaf}"`
          : `a leaf that also names the declared ${effect} effect, with "${resource}" moved up a level as a resource under a standard verb: ${routes}, found "${leaf}"`,
      });
    }
    if (!effectMatches) {
      violations.push({
        rule: 'standard-verb-effect',
        expected: `a verb for the declared ${effect} effect, not "${matched.verb}", which names the ${verbEffect} effect: ${routes}, found "${leaf}"`,
      });
    }
  }
  if (matched?.verb === 'update' && effect === 'update' && operation.method !== 'PATCH') {
    violations.push({
      rule: 'update-verb-method',
      expected: `replace, or the command verb of an action, on a ${operation.method}, since update names a PATCH, found "${leaf}"`,
    });
  } else if (
    operation.method === 'PATCH' &&
    (matched?.kind === 'custom' || matched?.kind === 'association')
  ) {
    violations.push({
      rule: 'update-verb-method',
      expected: `update on a PATCH, found "${leaf}"`,
    });
  }
  const sibling =
    matched !== undefined && matched.kind !== 'standard' && matched.verb === leaf
      ? sameVerbSibling(operation, matched.verb, contract)
      : undefined;
  if (sibling !== undefined) {
    violations.push({
      rule: 'shared-verb-needs-noun',
      expected: `a noun on the bare leaf, or ${sibling.routerKey.join('.')} moved under a sub-resource with a standard verb, because both start with "${leaf}", found "${leaf}"`,
    });
  }
  if (operationId !== derived) {
    violations.push({
      rule: 'operation-id-not-derived',
      expected: `operationId "${derived}", found "${operationId}"`,
    });
  }
  if (!OPERATION_ID_PATTERN.test(operationId)) {
    violations.push({
      rule: 'operation-id-invalid-characters',
      expected: `an operationId matching ${OPERATION_ID_PATTERN}, found "${operationId}"`,
    });
  }
  if (derived.length > OPERATION_ID_MAX_LENGTH) {
    violations.push({
      rule: 'operation-id-too-long',
      expected: `a derived operationId of at most ${OPERATION_ID_MAX_LENGTH} characters, so a client's tool-name prefix of up to 18 characters fits a 64-character cut, "${derived}" has ${derived.length}`,
    });
  }
  const underscored = routerKey.filter((segment) => segment.includes('_'));
  if (underscored.length > 0) {
    violations.push({
      rule: 'router-key-underscore',
      expected: `router key segments without "_", found ${underscored.join(', ')}`,
    });
  }
  const reserved = routerKey.filter((segment) => RECURSIVE_CLIENT_UNWRAP_KEYS.has(segment));
  if (reserved.length > 0) {
    violations.push({
      rule: 'router-key-reserved-segment',
      expected: `router key segments the typed client can reach, found ${reserved.join(', ')}, which the oRPC client proxy answers itself (${[...RECURSIVE_CLIENT_UNWRAP_KEYS].join(', ')})`,
    });
  }
  const notKebab = segments.filter((segment) => !KEBAB_SEGMENT_PATTERN.test(segment));
  if (notKebab.length > 0) {
    violations.push({
      rule: 'path-segment-not-kebab',
      expected: `kebab-case static path segments, found ${notKebab.join(', ')}`,
    });
  }
  const namespace = routerKey.slice(0, -1).map(kebabCase);
  if (!appearsInOrder(namespace, segments)) {
    violations.push({
      rule: 'namespace-not-in-path',
      expected: `static path segments containing ${namespace.join(', ')} in that order, found ${path}`,
    });
  }
  const shape = pathShapeViolation(effect, path, leaf, parent, matched);
  if (shape !== undefined) violations.push(shape);
  const underRead = customVerbRead(operation, contract);
  if (underRead !== undefined) {
    violations.push({
      rule: 'action-under-custom-read',
      expected: `a path outside ${underRead.path}, the path of the custom-verb read ${underRead.routerKey.join('.')}, found ${path}`,
    });
  }
  return violations;
}

export function tagName(segment: string): string {
  const words = segment.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export function localOperationTag(routerKey: readonly string[]): string {
  return tagName(routerKey[routerKey.length > 2 ? 1 : 0] ?? '');
}

export function operationTagGroup(routerKey: readonly string[]): string {
  return tagName(routerKey[0] ?? '');
}
