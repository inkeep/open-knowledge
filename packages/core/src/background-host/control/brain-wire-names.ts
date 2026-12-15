import { recordOf } from '../../cloud-token-protocol.ts';

type WireRecord = Record<string, unknown>;

interface KindNames {
  readonly brain: string;
  readonly params?: (params: WireRecord, toBrain: boolean) => WireRecord;
  readonly result?: (result: unknown, toBrain: boolean) => unknown;
  readonly progress?: (progress: WireRecord, toBrain: boolean) => WireRecord;
}

export class EarlierBrainNameError extends Error {
  constructor(earlier: string, brain: string) {
    super(`${earlier} is the earlier name of ${brain}; send ${brain}.`);
    this.name = 'EarlierBrainNameError';
  }
}

const BRAIN_FAILURE_SUFFIXES = [
  'database-missing',
  'folder-copy',
  'open-elsewhere',
  'open-refused',
  'not-found',
  'folder-missing',
  'folder-changed',
  'converted',
] as const;

function renameKey(record: WireRecord, from: string, to: string): WireRecord {
  if (!Object.hasOwn(record, from)) return record;
  const { [from]: value, ...rest } = record;
  return { ...rest, [to]: value };
}

function brainKey(
  record: WireRecord,
  earlier: string,
  brain: string,
  toBrain: boolean,
  strict = false,
): WireRecord {
  if (strict && !toBrain && Object.hasOwn(record, earlier))
    throw new EarlierBrainNameError(earlier, brain);
  return toBrain ? renameKey(record, earlier, brain) : renameKey(record, brain, earlier);
}

function brainKeyOf(value: unknown, earlier: string, brain: string, toBrain: boolean): unknown {
  return recordOf(value) ? brainKey(value, earlier, brain, toBrain) : value;
}

function failureKind(kind: unknown, toBrain: boolean): unknown {
  if (typeof kind !== 'string') return kind;
  for (const suffix of BRAIN_FAILURE_SUFFIXES) {
    if (toBrain && kind === `project-${suffix}`) return `brain-${suffix}`;
    if (!toBrain && kind === `brain-${suffix}`) return `project-${suffix}`;
  }
  return kind;
}

function startReply(result: unknown, toBrain: boolean): unknown {
  if (!recordOf(result)) return result;
  if (result.kind === 'ready') return brainKey(result, 'projectId', 'brainId', toBrain);
  if (result.kind !== 'failed' || !recordOf(result.failure)) return result;
  const failure: WireRecord = {
    ...result.failure,
    kind: failureKind(result.failure.kind, toBrain),
  };
  if (failure.conversion !== undefined)
    failure.conversion = brainKeyOf(failure.conversion, 'projectUrl', 'brainUrl', toBrain);
  return { ...result, failure };
}

function startParams(params: WireRecord, toBrain: boolean): WireRecord {
  if (!recordOf(params.target) || params.target.kind !== 'id') return params;
  return {
    ...params,
    target: brainKey(params.target, 'projectId', 'brainId', toBrain, !toBrain),
  };
}

function processes(result: unknown, toBrain: boolean): unknown {
  if (!Array.isArray(result)) return result;
  return result.map((entry: unknown) => {
    if (!recordOf(entry)) return entry;
    const renamed = brainKey(entry, 'project', 'brain', toBrain);
    if (toBrain && renamed.kind === 'project-server') return { ...renamed, kind: 'brain-server' };
    if (!toBrain && renamed.kind === 'brain-server') return { ...renamed, kind: 'project-server' };
    return renamed;
  });
}

function menuView(result: unknown, toBrain: boolean): unknown {
  if (!recordOf(result)) return result;
  const view = brainKey(result, 'openProjects', 'openBrains', toBrain);
  if (!Array.isArray(view.agents)) return view;
  return {
    ...view,
    agents: view.agents.map((agent: unknown) =>
      brainKeyOf(agent, 'projectName', 'brainName', toBrain),
    ),
  };
}

function folderSnapshot(value: unknown, toBrain: boolean, strict = false): unknown {
  return recordOf(value) ? brainKey(value, 'projectUrl', 'brainUrl', toBrain, strict) : value;
}

function binding(value: unknown, toBrain: boolean, strict = false): unknown {
  if (!recordOf(value)) return value;
  const renamed = brainKey(
    brainKey(value, 'projectUrl', 'brainUrl', toBrain, strict),
    'projectDir',
    'brainDir',
    toBrain,
    strict,
  );
  return renamed.state === undefined
    ? renamed
    : { ...renamed, state: folderSnapshot(renamed.state, toBrain, strict) };
}

function bindings(value: unknown, toBrain: boolean, strict = false): unknown {
  return Array.isArray(value)
    ? value.map((entry: unknown) => binding(entry, toBrain, strict))
    : value;
}

const KINDS: ReadonlyMap<string, KindNames> = new Map<string, KindNames>([
  [
    'start-project-server',
    {
      brain: 'start-brain-server',
      params: startParams,
      result: startReply,
      progress: (progress, toBrain) => brainKey(progress, 'projectId', 'brainId', toBrain),
    },
  ],
  ['cancel-project-server-start', { brain: 'cancel-brain-server-start' }],
  ['leave-project-server-start', { brain: 'leave-brain-server-start' }],
  [
    'locate-project',
    {
      brain: 'locate-brain',
      params: (params, toBrain) => brainKey(params, 'projectId', 'brainId', toBrain, !toBrain),
    },
  ],
  ['stop-project', { brain: 'stop-brain' }],
  [
    'app-windows',
    {
      brain: 'app-windows',
      params: (params, toBrain) => brainKey(params, 'projects', 'brains', toBrain, !toBrain),
    },
  ],
  ['processes', { brain: 'processes', result: processes }],
  ['menu-view', { brain: 'menu-view', result: menuView }],
  ['folder-states', { brain: 'folder-states', result: bindings }],
  [
    'import-bindings',
    {
      brain: 'import-bindings',
      params: (params, toBrain) =>
        params.bindings === undefined
          ? params
          : { ...params, bindings: bindings(params.bindings, toBrain, !toBrain) },
    },
  ],
]);

const EARLIER_KIND_OF_BRAIN: ReadonlyMap<string, string> = new Map(
  [...KINDS].map(([earlier, names]) => [names.brain, earlier]),
);

const BRAIN_OPERATION_WORDS: readonly (readonly [RegExp, string])[] = [...KINDS]
  .filter(([earlier, names]) => earlier !== names.brain)
  .map(([earlier, names]) => [new RegExp(`\\b${earlier}\\b`, 'g'), names.brain] as const);

const BRAIN_FIELD_WORDS: readonly (readonly [RegExp, string, string])[] = [
  [/\bprojectId\b/g, 'brainId', 'projectId'],
  [/\bapp-windows needs projects\b/g, 'app-windows needs brains', 'projects'],
];

function sentKey(params: WireRecord, key: string): boolean {
  return (
    Object.hasOwn(params, key) || (recordOf(params.target) && Object.hasOwn(params.target, key))
  );
}

export interface WireRequest {
  readonly kind: string;
  readonly params: WireRecord;
}

export function toBrainRequest(kind: string, params: WireRecord): WireRequest {
  const names = KINDS.get(kind);
  if (names === undefined) return { kind, params };
  return { kind: names.brain, params: names.params?.(params, true) ?? params };
}

export function canonicalKind(kind: string): string | undefined {
  const earlier = EARLIER_KIND_OF_BRAIN.get(kind);
  if (earlier !== undefined) return earlier;
  return KINDS.has(kind) ? undefined : kind;
}

export function fromBrainParams(kind: string, params: WireRecord): WireRecord {
  return KINDS.get(kind)?.params?.(params, false) ?? params;
}

export function brainReply(kind: string, result: unknown, toBrain: boolean): unknown {
  return KINDS.get(kind)?.result?.(result, toBrain) ?? result;
}

export function brainProgress(kind: string, progress: WireRecord, toBrain: boolean): WireRecord {
  return KINDS.get(kind)?.progress?.(progress, toBrain) ?? progress;
}

export function brainEvent(topic: string, event: WireRecord, toBrain: boolean): WireRecord {
  if (topic !== 'folders') return event;
  const renamed = brainKey(event, 'projectUrl', 'brainUrl', toBrain);
  return renamed.kind === 'state' && renamed.state !== undefined
    ? { ...renamed, state: folderSnapshot(renamed.state, toBrain) }
    : renamed;
}

export function brainMessage(kind: string, message: string, sent: WireRecord): string {
  if (!KINDS.has(kind)) return message;
  const named = BRAIN_OPERATION_WORDS.reduce(
    (text, [word, brain]) => text.replace(word, brain),
    message,
  );
  return BRAIN_FIELD_WORDS.reduce(
    (text, [word, brain, earlier]) => (sentKey(sent, earlier) ? text : text.replace(word, brain)),
    named,
  );
}
