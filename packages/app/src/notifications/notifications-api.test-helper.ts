import {
  brainCapabilities,
  publicApiContract,
  publicApiErrorType,
  type WorkspaceSchema,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { vi } from 'vitest';
import type { z } from 'zod';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import type {
  MarkReadInput,
  NotificationItem,
  NotificationListAnswer,
} from './notifications-client';

export const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
export const WORKSPACE_ID = 'wsp_01jcx3r7m8e9fq2v5w6yz0test';

const procedures = publicApiContract.me.notifications;

const MEMBER_ANSWER = workspaceCapabilities(
  workspaceCapabilityInputs({
    permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
  }),
).capabilities;

interface CatalogWorkspaceFake {
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
}

interface CatalogBrainFake {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly origin?: string;
}

export interface AccountCatalogFake {
  readonly email: string;
  readonly workspaces: readonly CatalogWorkspaceFake[];
  readonly brains: readonly CatalogBrainFake[];
}

interface NotificationsApiOptions {
  readonly account?: AccountCatalogFake;
}

export interface ListRequest {
  readonly workspaceId: string | null;
  readonly unread: boolean;
  readonly cursor: string | null;
  readonly limit: number;
  readonly includeTotalCount: boolean;
}

export interface NotificationsApiFake {
  items: NotificationItem[];
  serverNow: () => number;
  readonly listRequests: ListRequest[];
  readonly countRequests: ListRequest[];
  readonly countAnswers: ListRequest[];
  readonly markReadBodies: unknown[];
  failList: boolean;
  failCount: boolean;
  failMarkRead: boolean;
  markReadFailureCode: string;
  loseMarkReadResponse: boolean;
  failCatalog: boolean;
  failBrainReads: number;
  holdList: (() => Promise<void>) | null;
  holdCount: (() => Promise<void>) | null;
  holdMarkRead: (() => Promise<void>) | null;
  brains: CatalogBrainFake[];
}

const ALEX: WriterCredit = {
  createdBy: {
    userId: 'user_alex_000000000000000000000',
    name: 'Alex',
    image: null,
    email: 'alex@example.com',
  },
  actor: null,
};

export function personCredit(person: {
  readonly userId: string;
  readonly name: string;
  readonly image?: string | null;
}): WriterCredit {
  return {
    createdBy: {
      userId: person.userId,
      name: person.name,
      image: person.image ?? null,
      email: `${person.userId}@example.com`,
    },
    actor: null,
  };
}

export function agentCredit(
  person: { readonly userId: string; readonly name: string; readonly image?: string | null },
  harness = 'Claude',
): WriterCredit {
  return { ...personCredit(person), actor: { name: harness } };
}

type RowSubject = {
  readonly kind: 'comment_thread' | 'invitation' | 'document' | 'brain' | 'workspace' | 'member';
  readonly id: string;
};

export interface InboxRowSpec {
  readonly subject: RowSubject;
  readonly eventName?: NotificationItem['eventName'];
  readonly workspaceId?: string;
  readonly brainId?: string | null;
  readonly title?: string | null;
  readonly latestAt?: number;
  readonly count?: number;
  readonly unreadCount?: number;
  readonly actors?: readonly WriterCredit[];
}

let notificationSequence = 0;

const threadIds = new Map<string, string>();

export function threadIdFor(label: string): string {
  const known = threadIds.get(label);
  if (known !== undefined) return known;
  const id = `00000000-0000-4000-8000-${(threadIds.size + 1).toString(16).padStart(12, '0')}`;
  threadIds.set(label, id);
  return id;
}

function subjectOf({ kind, id }: RowSubject): NotificationItem['subject'] {
  switch (kind) {
    case 'comment_thread':
      return { kind, threadId: id };
    case 'invitation':
      return { kind, invitationId: id };
    case 'document':
      return { kind, documentId: id };
    case 'brain':
      return { kind, brainId: id };
    case 'workspace':
      return { kind, workspaceId: id };
    case 'member':
      return { kind, userId: id };
  }
}

function eventNameOf(spec: InboxRowSpec): NotificationItem['eventName'] {
  switch (spec.subject.kind) {
    case 'comment_thread':
      return spec.eventName === 'comment_mention' ? 'comment_mention' : 'comment_reply';
    case 'invitation':
      return spec.eventName === 'invitation_accepted' ? 'invitation_accepted' : 'invitation_sent';
    case 'document':
      return 'document_shared';
    case 'brain':
    case 'workspace':
      return 'membership_added';
    case 'member':
      return 'membership_joined';
  }
}

function itemAbout(
  spec: InboxRowSpec,
  common: Omit<NotificationItem, 'eventName' | 'subject' | 'brainId'>,
  brainId: string | null,
): NotificationItem {
  const { subject } = spec;
  return {
    ...common,
    eventName: eventNameOf(spec),
    brainId:
      subject.kind === 'brain'
        ? subject.id
        : subject.kind === 'workspace' || subject.kind === 'member'
          ? null
          : brainId,
    subject: subjectOf(subject),
  };
}

export function inboxRow(spec: InboxRowSpec): NotificationItem[] {
  const count = spec.count ?? 1;
  const unreadCount = spec.unreadCount ?? Math.min(count, 1);
  const actors = spec.actors ?? [ALEX];
  const latestAt = spec.latestAt ?? Date.now() - 5 * 60_000;
  return Array.from({ length: count }, (_, index) => {
    notificationSequence += 1;
    const at = latestAt - index * 60_000;
    const iso = new Date(at).toISOString();
    return itemAbout(
      spec,
      {
        id: `${spec.subject.id}:${notificationSequence}`,
        workspaceId: spec.workspaceId ?? WORKSPACE_ID,
        title: spec.title === undefined ? 'Roadmap' : spec.title,
        ...(actors[index % actors.length] ?? ALEX),
        createdAt: iso,
        updatedAt: iso,
        readAt: index < unreadCount ? null : new Date(at + 1_000).toISOString(),
      },
      spec.brainId === undefined ? BRAIN_ID : spec.brainId,
    );
  });
}

export interface NotificationSpec {
  readonly id: string;
  readonly subject: RowSubject;
  readonly eventName?: NotificationItem['eventName'];
  readonly workspaceId?: string;
  readonly brainId?: string | null;
  readonly title?: string | null;
  readonly actor?: WriterCredit;
  readonly at?: number;
}

let notificationTick = 0;

export function notification(spec: NotificationSpec): NotificationItem {
  notificationTick += 1;
  const iso = new Date(spec.at ?? Date.now() + notificationTick).toISOString();
  return itemAbout(
    spec,
    {
      id: spec.id,
      workspaceId: spec.workspaceId ?? WORKSPACE_ID,
      title: spec.title === undefined ? 'Roadmap' : spec.title,
      ...(spec.actor ?? ALEX),
      createdAt: iso,
      updatedAt: iso,
      readAt: null,
    },
    spec.brainId === undefined ? BRAIN_ID : spec.brainId,
  );
}

export function unreadNotifications(
  count: number,
  place: { readonly workspaceId?: string; readonly brainId?: string | null } = {},
): NotificationItem[] {
  return inboxRow({
    subject: { kind: 'comment_thread', id: threadIdFor(`unread-${notificationSequence + 1}`) },
    count,
    unreadCount: count,
    ...place,
  });
}

function readTargetCovers(target: MarkReadInput, candidate: NotificationItem): boolean {
  switch (target.kind) {
    case 'notifications':
      return target.notificationIds.includes(candidate.id);
    case 'thread':
      return (
        candidate.subject.kind === 'comment_thread' &&
        candidate.subject.threadId === target.threadId &&
        candidate.brainId === target.brainId
      );
    case 'workspace':
      return candidate.workspaceId === target.workspaceId;
  }
}

type ValidationResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly unknown[] };

interface ContractProcedure {
  readonly '~orpc': {
    readonly outputSchemas?: readonly {
      readonly '~standard': {
        readonly validate: (value: unknown) => ValidationResult | Promise<ValidationResult>;
      };
    }[];
  };
}

async function asPublished(procedure: ContractProcedure, body: unknown): Promise<unknown> {
  const [schema] = procedure['~orpc'].outputSchemas ?? [];
  if (schema === undefined) throw new Error('the procedure declares no output schema');
  const result = await schema['~standard'].validate(body);
  if (result.issues !== undefined)
    throw new Error(`the fake answered outside the contract: ${JSON.stringify(result.issues)}`);
  return result.value;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function unavailable(code = 'UNAVAILABLE'): Response {
  return json({ code, status: 503, message: 'Try again later.' }, 503);
}

function badRequest(
  issues: readonly { readonly path?: unknown; readonly message: string }[],
): Response {
  return json(
    {
      code: 'BAD_REQUEST',
      message: 'Input validation failed',
      data: {
        issues: issues.map(({ path, message }) => ({ path, message })),
        type: 'urn:openknowledge:error:invalid-request',
      },
    },
    400,
  );
}

function encodeCursor(item: NotificationItem): string {
  return btoa(JSON.stringify([Date.parse(item.updatedAt), item.id]))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function decodeCursor(cursor: string): readonly [number, string] | null {
  try {
    const value: unknown = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')));
    return Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'number' &&
      typeof value[1] === 'string'
      ? [value[0], value[1]]
      : null;
  } catch {
    return null;
  }
}

function newestFirst(left: NotificationItem, right: NotificationItem): number {
  const byTime = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  if (byTime !== 0) return byTime;
  return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
}

function olderThan(item: NotificationItem, [at, id]: readonly [number, string]): boolean {
  const updatedAt = Date.parse(item.updatedAt);
  return updatedAt < at || (updatedAt === at && item.id < id);
}

function wireBrain({ brainId, origin, ...brain }: CatalogBrainFake) {
  return {
    ...brain,
    brainId,
    origin: origin ?? null,
    url: null,
    collabUrl: null,
    description: '',
    audience: 'team',
    owners: [],
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  };
}

function catalogAnswer(account: AccountCatalogFake, url: URL): Promise<unknown> | undefined {
  const workspaceId = url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/brains$/)?.[1];
  if (workspaceId !== undefined) {
    return asPublished(publicApiContract.brains.list, {
      items: account.brains
        .filter((brain) => brain.workspaceId === workspaceId)
        .map((brain) => ({
          ...wireBrain(brain),
          status: 'ready',
          lastOpenedAt: null,
        })),
      nextCursor: null,
    });
  }
  switch (url.pathname) {
    case '/v1/me':
      return asPublished(publicApiContract.me.get, {
        userId: 'user_inbox_reader_000000000000000',
        name: 'Sam',
        email: account.email,
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain: null,
        deactivatedAt: null,
      });
    case '/v1/workspaces':
      return asPublished(publicApiContract.workspaces.list, {
        items: account.workspaces.map(
          (workspace) =>
            ({
              ...workspace,
              id: workspace.workspaceId,
              description: '',
              role: 'member',
              kind: 'team',
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-01T00:00:00.000Z',
              plan: TEAMS_PRO_PLAN,
              trial: null,
              billing: null,
              basePlanId: null,
              capabilities: { ...MEMBER_ANSWER, leave: { allowed: true, reasons: [] } },
            }) satisfies z.infer<typeof WorkspaceSchema>,
        ),
        nextCursor: null,
      });
    default:
      return undefined;
  }
}

export function installNotificationsApi(
  options: NotificationsApiOptions = {},
): NotificationsApiFake {
  const handOn = globalThis.fetch;
  const fake: NotificationsApiFake = {
    items: [],
    serverNow: () => Date.now(),
    listRequests: [],
    countRequests: [],
    countAnswers: [],
    markReadBodies: [],
    failList: false,
    failCount: false,
    failMarkRead: false,
    markReadFailureCode: 'SERVICE_UNAVAILABLE',
    loseMarkReadResponse: false,
    failCatalog: false,
    failBrainReads: 0,
    holdList: null,
    holdCount: null,
    holdMarkRead: null,
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Notes',
        alias: 'notes',
        origin: `https://cloud.example.com/projects/${BRAIN_ID}`,
      },
    ],
  };
  const listAnswer = (
    request: ListRequest,
    after: readonly [number, string] | null,
  ): Promise<unknown> => {
    const matching = fake.items
      .filter(
        (candidate) =>
          (request.workspaceId === null || candidate.workspaceId === request.workspaceId) &&
          (!request.unread || candidate.readAt === null),
      )
      .toSorted(newestFirst);
    const rest = after === null ? matching : matching.filter((item) => olderThan(item, after));
    const items = rest.slice(0, request.limit);
    const last = items.at(-1);
    return asPublished(procedures.list, {
      items,
      nextCursor: rest.length > request.limit && last !== undefined ? encodeCursor(last) : null,
      ...(request.includeTotalCount ? { totalCount: matching.length } : {}),
    } satisfies NotificationListAnswer);
  };
  const [listInput] = procedures.list['~orpc'].inputSchemas ?? [];
  if (listInput === undefined) throw new Error('the list operation declares no input schema');
  const [markReadInput] = procedures.markRead['~orpc'].inputSchemas ?? [];
  if (markReadInput === undefined)
    throw new Error('the mark-read operation declares no input schema');
  const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname === '/v1/me/notifications' && (init?.method ?? 'GET') === 'GET') {
      const parsed = await listInput['~standard'].validate(Object.fromEntries(url.searchParams));
      if (parsed.issues !== undefined) return badRequest(parsed.issues);
      const { value } = parsed;
      const request: ListRequest = {
        workspaceId: value.workspaceId ?? null,
        unread: value.unread,
        cursor: value.cursor ?? null,
        limit: value.limit,
        includeTotalCount: value.includeTotalCount,
      };
      const countOnly = request.limit === 0;
      (countOnly ? fake.countRequests : fake.listRequests).push(request);
      const hold = countOnly ? fake.holdCount : fake.holdList;
      if (hold !== null) await hold();
      if (countOnly ? fake.failCount : fake.failList) return unavailable();
      const after = request.cursor === null ? null : decodeCursor(request.cursor);
      if (request.cursor !== null && after === null)
        return badRequest([{ path: ['cursor'], message: 'Invalid cursor' }]);
      const answered = json(await listAnswer(request, after), 200, {
        date: new Date(fake.serverNow()).toUTCString(),
      });
      if (countOnly) fake.countAnswers.push(request);
      return answered;
    }
    if (url.pathname === '/v1/me/notifications/mark-read' && init?.method === 'POST') {
      const requestedAt = Date.now();
      const parsed = await markReadInput['~standard'].validate(JSON.parse(String(init.body)));
      if (parsed.issues !== undefined) return badRequest(parsed.issues);
      const body: MarkReadInput = parsed.value;
      fake.markReadBodies.push(body);
      const hold = fake.holdMarkRead;
      if (hold !== null) await hold();
      if (fake.failMarkRead) return unavailable(fake.markReadFailureCode);
      const code = 'NOT_FOUND';
      const notFound = (message: string) =>
        json({ code, message, data: { type: publicApiErrorType(code, undefined) } }, 404);
      if (
        body.kind === 'notifications' &&
        body.notificationIds.some((id) => !fake.items.some((candidate) => candidate.id === id))
      )
        return notFound('Notification not found');
      if (body.kind === 'thread' && !fake.items.some((item) => readTargetCovers(body, item)))
        return notFound('Thread not found');
      const readAt = new Date(requestedAt).toISOString();
      const covered = (candidate: NotificationItem) =>
        candidate.readAt === null &&
        readTargetCovers(body, candidate) &&
        Date.parse(candidate.updatedAt) <= requestedAt;
      const marked = fake.items.filter(covered).length;
      fake.items = fake.items.map((candidate) =>
        covered(candidate) ? { ...candidate, readAt } : candidate,
      );
      if (fake.loseMarkReadResponse) throw new TypeError('Failed to fetch');
      return json(
        await asPublished(procedures.markRead, {
          marked,
        }),
      );
    }
    if (fake.failCatalog && url.pathname === '/v1/workspaces') return unavailable();
    const knownBrains = options.account?.brains ?? fake.brains;
    const brainRead = /^\/v1\/brains\/([^/]+)$/.exec(url.pathname);
    if (brainRead !== null && (init?.method ?? 'GET') === 'GET') {
      if (fake.failBrainReads > 0) {
        fake.failBrainReads -= 1;
        return unavailable();
      }
      const brain = knownBrains.find((candidate) => candidate.brainId === brainRead[1]);
      if (brain === undefined) return json({ code: 'NOT_FOUND', message: 'No project.' }, 404);
      return json(
        await asPublished(publicApiContract.brains.get, {
          ...wireBrain(brain),
          status: 'ready',
        }),
      );
    }
    const listedWorkspaceId = url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/brains$/)?.[1];
    if (
      listedWorkspaceId !== undefined &&
      options.account === undefined &&
      (init?.method ?? 'GET') === 'GET'
    ) {
      return json(
        await asPublished(publicApiContract.brains.list, {
          items: knownBrains
            .filter((brain) => brain.workspaceId === listedWorkspaceId)
            .map((brain) => ({
              ...wireBrain(brain),
              status: 'ready',
              lastOpenedAt: null,
            })),
          nextCursor: null,
        }),
      );
    }
    const catalog =
      options.account === undefined || (init?.method ?? 'GET') !== 'GET'
        ? undefined
        : catalogAnswer(options.account, url);
    if (catalog !== undefined) return json(await catalog);
    return handOn(input, init);
  };
  vi.stubGlobal('fetch', vi.fn(answer));
  return fake;
}
