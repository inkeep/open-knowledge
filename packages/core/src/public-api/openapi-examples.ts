import type {
  AnyContractProcedure,
  InferContractRouterInputs,
  InferContractRouterOutputs,
} from '@orpc/contract';
import { brainCapabilities } from './capabilities.ts';
import type { PublicApiHandlerOutputs } from './client.ts';
import { publicApiContract as api } from './contract.ts';

interface ErrorBody {
  readonly defined: boolean;
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

interface ExampleError {
  readonly summary: string;
  readonly value: ErrorBody;
  readonly input?: Readonly<Record<string, unknown>>;
}

export interface PublicApiOperationExample {
  readonly procedure: AnyContractProcedure;
  readonly summary: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly output?: unknown;
  readonly errors?: Readonly<Record<string, ExampleError>>;
}

function example<P extends AnyContractProcedure>(
  procedure: P,
  sample: {
    readonly summary: string;
    readonly input?: InferContractRouterInputs<P>;
    readonly output?: InferContractRouterOutputs<P>;
    readonly errors?: Readonly<Record<string, ExampleError>>;
  },
): PublicApiOperationExample {
  return { procedure, ...sample } as PublicApiOperationExample;
}

type CommentThread = PublicApiHandlerOutputs['brains']['comments']['get'];

export const BRAIN_SEARCH_EXAMPLE_BODY = { query: 'getting started', limit: 5 };

const USER_ID = 'usr_vx3nq8rt2blm';
const TEAMMATE_ID = 'usr_hp4sw9ek2nzq';
const WORKSPACE_ID = 'k2Qm8vX4Tz9LpR7wNc3bHs6dYf1aJe5G';
const WORKSPACE_ALIAS = 'acme';
const BRAIN_ALIAS = 'handbook';
const BRAIN_ID = '3f6c2a1e-8b4d-4c7a-9e2f-5d1b7a0c9e84';
const BRAIN_URL = `https://example.com/brains/${BRAIN_ID}`;
const DOC_ID = 'b7e2c4a9-1f3d-4a86-8c5e-9d0f2a6b3e71';
const THREAD_ID = '5c1e9a7d-3f2b-4b86-9d4a-e8f0c2a6b1d3';
const REPLY_ID = 'a2d6f8b1-7c4e-4a93-b5f0-6e1c9d3a8b27';
const MESSAGE_ID = '5b8e0c3d-9a1f-4f62-8d47-3c2b1a0f9e84';
const COMMENT_BODY = 'Is #it-help still the right channel? I think IT moved to #help-desk.';
const COMMENT_CREATED_AT = new Date(1792150380000).toISOString();
const REPLY_CREATED_AT = new Date(1792152265000).toISOString();

const JORDAN = { userId: USER_ID, name: 'Jordan Lee', image: null, email: 'jordan@example.com' };

const commentThread = {
  id: THREAD_ID,
  brainId: BRAIN_ID,
  documentId: DOC_ID,
  path: 'guides/getting-started.md',
  target: { kind: 'text', quote: 'Ask for access in #it-help' },
  visibility: 'shared',
  createdBy: JORDAN,
  actor: null,
  status: 'open',
  createdAt: COMMENT_CREATED_AT,
  updatedAt: null,
  passage: { kind: 'current', text: 'Ask for access in #it-help' },
} satisfies Omit<CommentThread, 'messages'>;

const firstMessage = {
  id: MESSAGE_ID,
  brainId: BRAIN_ID,
  documentId: DOC_ID,
  threadId: THREAD_ID,
  createdBy: JORDAN,
  actor: null,
  body: COMMENT_BODY,
  resolvedDocuments: [],
  resolvedMentions: [],
  createdAt: COMMENT_CREATED_AT,
  updatedAt: null,
} satisfies CommentThread['messages'][number];

const replyMessage = {
  id: REPLY_ID,
  brainId: BRAIN_ID,
  documentId: DOC_ID,
  threadId: THREAD_ID,
  createdBy: { userId: TEAMMATE_ID, name: 'Sam Rivera', image: null, email: 'sam@example.com' },
  actor: { name: 'Claude Code' },
  body: `It did. <@${USER_ID}> I updated the page.`,
  resolvedDocuments: [],
  resolvedMentions: [JORDAN],
  createdAt: REPLY_CREATED_AT,
  updatedAt: null,
} satisfies CommentThread['messages'][number];

const commentConflict: ExampleError = {
  summary: 'The idempotency key was already used for a different comment',
  value: {
    defined: true,
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: 'The idempotency key was already used for a different comment',
  },
};

const GETTING_STARTED_DOCUMENT = {
  kind: 'document',
  id: DOC_ID,
  brainId: BRAIN_ID,
  path: 'guides/getting-started.md',
  title: 'Getting started',
  documentType: 'markdown',
  size: 145,
  version: 'ep_7f3a.42',
  executable: false,
  createdAt: '2026-09-30T11:05:17.000Z',
  updatedAt: '2026-10-02T16:44:09.000Z',
} as const;

export const PUBLIC_API_OPERATION_EXAMPLES: readonly PublicApiOperationExample[] = [
  example(api.me.get, {
    summary: 'The signed-in account',
    output: {
      userId: USER_ID,
      name: 'Jordan Lee',
      email: 'jordan@acme.com',
      createdAt: '2026-03-02T15:04:05.000Z',
      image: 'https://example.com/avatars/jordan.jpg',
      imageSource: 'sign_in',
      companyDomain: 'acme.com',
      deactivatedAt: null,
    },
  }),
  example(api.me.update, {
    summary: 'Choose the name other people see and hide your picture',
    input: { name: 'Jordan', imageSource: 'default' },
    output: {
      userId: USER_ID,
      name: 'Jordan',
      email: 'jordan@acme.com',
      createdAt: '2026-03-02T15:04:05.000Z',
      image: null,
      imageSource: 'default',
      companyDomain: 'acme.com',
      deactivatedAt: null,
    },
  }),
  example(api.workspaces.list, {
    summary: 'A workspace on a team trial',
    input: { limit: 50 },
    output: {
      items: [
        {
          id: WORKSPACE_ID,
          name: 'Acme',
          alias: WORKSPACE_ALIAS,
          description: 'Product, design and engineering notes for the Acme team',
          role: 'owner',
          kind: 'team',
          createdAt: '2026-11-02T09:30:00.000Z',
          updatedAt: '2026-11-20T16:05:00.000Z',
          plan: {
            id: 'plan_01m7p56r9wf3jtg6dpvx1etd74',
            name: 'Team plan',
            workspaceKind: 'team',
            paid: true,
            perSeat: true,
            limits: [],
            prices: [
              { period: 'month', amount: 1000, currency: 'usd', perSeat: true },
              { period: 'year', amount: 12000, currency: 'usd', perSeat: true },
            ],
            createdAt: '2026-01-01T12:00:00.000Z',
          },
          trial: {
            status: 'active',
            endsAt: '2027-02-01T12:00:00.000Z',
            planId: 'plan_01m7p56r9wf3jtg6dpvx1etd74',
          },
          billing: null,
          basePlanId: null,
          capabilities: {
            inviteMembers: { allowed: true, reasons: [] },
            createBrains: { allowed: true, reasons: [] },
            manageBilling: { allowed: true, reasons: [] },
            update: { allowed: true, reasons: [] },
            delete: { allowed: true, reasons: [] },
            manageMembers: { allowed: true, reasons: [] },
            manageCompanyDomains: { allowed: true, reasons: [] },
            viewAdmin: { allowed: true, reasons: [] },
            leave: { allowed: false, reasons: ['last_owner'] },
          },
        },
      ],
      nextCursor: null,
    },
  }),
  example(api.brains.list, {
    summary: 'The brains you can open in a workspace',
    input: { workspaceId: WORKSPACE_ALIAS, limit: 50 },
    output: {
      items: [
        {
          id: BRAIN_ID,
          kind: 'cloud',
          audience: 'team',
          workspaceId: WORKSPACE_ID,
          name: 'Handbook',
          alias: BRAIN_ALIAS,
          description: 'How Acme works: policies, onboarding and team rituals',
          status: 'ready',
          origin: BRAIN_URL,
          url: null,
          collabUrl: `wss://example.com/brains/${BRAIN_ID}/collab`,
          ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
          lastOpenedAt: '2026-10-16T10:20:00.000Z',
          createdAt: '2026-09-02T14:05:00.000Z',
          updatedAt: '2026-10-09T08:40:00.000Z',
          owners: [],
        },
      ],
      nextCursor: null,
    },
  }),
  example(api.brains.create, {
    summary: 'Create a brain, then poll it until it is ready',
    input: {
      workspaceId: WORKSPACE_ALIAS,
      name: 'Engineering Notes',
      alias: 'engineering-notes',
      description: 'Design notes, runbooks and incident reviews for the engineering team',
      idempotencyKey: 'c8f3a1d6-2b7e-4e49-9a05-71d4e6b2f9c3',
    },
    output: {
      id: '9a41d7c2-5e3b-4f80-b6a9-2c7e1d4f8b03',
      kind: 'cloud',
      audience: 'team',
      workspaceId: WORKSPACE_ID,
      name: 'Engineering Notes',
      alias: 'engineering-notes',
      description: 'Design notes, runbooks and incident reviews for the engineering team',
      status: 'pending',
      origin: null,
      url: null,
      collabUrl: null,
      ...brainCapabilities({ kind: 'setting_up' }),
      createdAt: '2026-10-16T10:20:00.000Z',
      updatedAt: '2026-10-16T10:20:00.000Z',
      lastOpenedAt: null,
      owners: [],
    },
    errors: {
      '409': {
        summary: 'The workspace reached its brain limit',
        value: {
          defined: true,
          code: 'PLAN_LIMIT',
          message:
            'This workspace has reached its plan limit of 3 brains. Ask a workspace owner to upgrade the plan.',
          data: { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] },
        },
      },
    },
  }),
  example(api.brains.documents.get, {
    summary: 'A Markdown document’s metadata',
    input: { brainId: BRAIN_ID, documentId: DOC_ID },
    output: GETTING_STARTED_DOCUMENT,
  }),
  example(api.brains.documents.content.get, {
    summary: 'Document content and frontmatter',
    input: { brainId: BRAIN_ID, documentId: DOC_ID },
    output: {
      document: GETTING_STARTED_DOCUMENT,
      content:
        '---\ntitle: Getting started\ntags: [onboarding]\n---\n\n# Getting started\n\nAsk for access in #it-help, then read the [[guides/release-process]] page.\n',
      etag: '"sha256-3c1d0e6b8f7a92c4d5e1f08a7b6c4d2e9f0a1b3c5d7e9f1a2b4c6d8e0f2a4b6c"',
    },
  }),
  example(api.brains.search, {
    summary: 'A full-text search with one match',
    input: { brainId: BRAIN_ID, ...BRAIN_SEARCH_EXAMPLE_BODY },
    output: {
      items: [
        {
          id: DOC_ID,
          kind: 'document',
          path: 'guides/getting-started.md',
          title: 'Getting started',
          snippet:
            'Getting started Ask for access in #it-help, then read the guides/release-process page.',
        },
      ],
    },
    errors: {
      '400': {
        summary: 'An empty search query',
        input: { brainId: BRAIN_ID, query: '' },
        value: {
          defined: true,
          code: 'BAD_REQUEST',
          message: 'Input validation failed',
          data: {
            issues: [
              {
                path: ['query'],
                message: 'Too small: expected string to have >=1 characters',
              },
            ],
          },
        },
      },
    },
  }),
  example(api.brains.comments.create, {
    summary: 'Comment on a passage of a document',
    input: {
      brainId: BRAIN_ID,
      documentId: DOC_ID,
      target: { kind: 'text', quote: 'Ask for access in #it-help' },
      visibility: 'shared',
      body: COMMENT_BODY,
      idempotencyKey: THREAD_ID,
    },
    output: { ...commentThread, messages: [firstMessage] },
    errors: {
      '400': {
        summary: 'An invalid idempotency key. Use a UUID.',
        input: {
          brainId: BRAIN_ID,
          documentId: DOC_ID,
          target: { kind: 'text', quote: 'Ask for access in #it-help' },
          visibility: 'shared',
          body: COMMENT_BODY,
          idempotencyKey: 'retry-1',
        },
        value: {
          defined: true,
          code: 'BAD_REQUEST',
          message: 'Input validation failed',
          data: {
            issues: [
              {
                path: ['idempotencyKey'],
                message: 'Invalid UUID',
              },
            ],
          },
        },
      },
      '409': commentConflict,
    },
  }),
  example(api.brains.comments.messages.create, {
    summary: 'Reply to a thread and mention its author',
    input: {
      brainId: BRAIN_ID,
      threadId: THREAD_ID,
      body: `It did. <@${USER_ID}> I updated the page.`,
      idempotencyKey: REPLY_ID,
    },
    output: replyMessage,
    errors: { '409': commentConflict },
  }),
  {
    procedure: api.brains.files.list,
    summary: 'The folder changed. Restart from the first page.',
    errors: {
      '412': {
        summary: 'The folder changed. Restart from the first page.',
        value: {
          defined: true,
          code: 'LISTING_CHANGED',
          message: 'The listing changed since its first page; list it again from the first page.',
        },
      },
    },
  },
];
