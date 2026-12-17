import { describe, expect, it } from 'vitest';
import publishedJson from '../../openapi/public-api.v1.json' with { type: 'json' };
import { inlineSharedComponents } from '../openapi-components.ts';
import { publicApiContract } from './contract.ts';
import { listPublicApiProcedures } from './procedures.ts';

const publishedDocument = inlineSharedComponents(publishedJson);

const procedures = listPublicApiProcedures(publicApiContract);

const notificationOperations = procedures
  .map(({ route }) => route.operationId)
  .filter((operationId) => operationId.startsWith('me_notifications_'));

const listProcedure = procedures.find(({ route }) => route.operationId === 'me_notifications_list');
const listInput = listProcedure?.input;
const getProcedure = procedures.find(({ route }) => route.operationId === 'me_notifications_get');

const ITEM_FIELDS = [
  'id',
  'eventName',
  'workspaceId',
  'brainId',
  'title',
  'createdBy',
  'actor',
  'createdAt',
  'updatedAt',
  'readAt',
  'subject',
];

const INBOX_EVENT_NAMES = [
  'comment_mention',
  'comment_reply',
  'document_shared',
  'invitation_accepted',
  'invitation_sent',
  'membership_added',
  'membership_joined',
];

const ID_FIELD_BY_SUBJECT_KIND: Record<string, string> = {
  comment_thread: 'threadId',
  document: 'documentId',
  brain: 'brainId',
  workspace: 'workspaceId',
  invitation: 'invitationId',
  member: 'userId',
};

interface JsonSchema {
  readonly $ref?: string;
  readonly type?: string;
  readonly format?: string;
  readonly const?: string;
  readonly enum?: readonly string[];
  readonly 'x-extensible-enum'?: readonly string[];
  readonly properties?: Record<string, JsonSchema>;
  readonly required?: readonly string[];
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly { readonly $ref: string }[];
  readonly discriminator?: {
    readonly propertyName: string;
    readonly mapping: Record<string, string>;
  };
}

const schemas = publishedDocument.components.schemas as unknown as Record<string, JsonSchema>;

function component(ref: string): JsonSchema {
  const name = ref.replace('#/components/schemas/', '');
  const schema = schemas[name];
  if (schema === undefined) throw new Error(`No component ${name}`);
  return schema;
}

describe('the notifications list contract', () => {
  it('publishes the list and a single read beside mark-read', () => {
    expect(notificationOperations.sort()).toEqual([
      'me_notifications_get',
      'me_notifications_list',
      'me_notifications_markRead',
    ]);
  });

  it('defaults to every notification, 50 per page, without a count', () => {
    expect(listInput?.parse({})).toEqual({ unread: false, limit: 50, includeTotalCount: false });
  });

  it.each([
    ['since', { since: 'eyJ4IjoxfQ' }],
    ['changeToken', { changeToken: 'token' }],
    ['brainId', { brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd' }],
  ])('refuses %s as an unrecognized parameter', (key, input) => {
    const result = listInput?.safeParse(input);
    expect(result?.success).toBe(false);
    expect(result?.error?.issues).toContainEqual(
      expect.objectContaining({ code: 'unrecognized_keys', keys: [key] }),
    );
  });

  it('takes limit=0 only with includeTotalCount=true, as a count-only read', () => {
    expect(listInput?.safeParse({ limit: '0' }).success).toBe(false);
    expect(listInput?.safeParse({ limit: '0', includeTotalCount: 'false' }).success).toBe(false);
    expect(listInput?.parse({ unread: 'true', limit: '0', includeTotalCount: 'true' })).toEqual({
      unread: true,
      limit: 0,
      includeTotalCount: true,
    });
  });

  it('caps limit at 100', () => {
    expect(listInput?.safeParse({ limit: '100' }).success).toBe(true);
    expect(listInput?.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('publishes every item in one shape, with an open snake_case eventName', () => {
    const item = component('#/components/schemas/Notification');
    expect(item.oneOf).toBeUndefined();
    expect(Object.keys(item.properties ?? {}).sort()).toEqual([...ITEM_FIELDS].sort());
    expect([...(item.required ?? [])].sort()).toEqual([...ITEM_FIELDS].sort());
    expect(item.properties?.eventName?.enum).toBeUndefined();
    expect([...(item.properties?.eventName?.['x-extensible-enum'] ?? [])].sort()).toEqual(
      INBOX_EVENT_NAMES,
    );
  });

  it('publishes the subject as one branch per kind, each carrying only its own named id, and a branch for a later kind', () => {
    const subject = component(
      component('#/components/schemas/Notification').properties?.subject?.$ref ?? '',
    );
    const refs = (subject.oneOf ?? []).map(({ $ref }) => $ref);
    expect(refs.at(-1)).toBe('#/components/schemas/UnknownNotificationSubject');
    expect(component(refs.at(-1) ?? '').required).toEqual(['kind']);
    const branches = refs.slice(0, -1).map(component);
    expect(branches.map((branch) => branch.properties?.kind?.const).sort()).toEqual(
      Object.keys(ID_FIELD_BY_SUBJECT_KIND).sort(),
    );
    for (const branch of branches) {
      const kind = branch.properties?.kind?.const ?? '';
      const fields = ['kind', ID_FIELD_BY_SUBJECT_KIND[kind]].sort();
      expect(Object.keys(branch.properties ?? {}).sort(), kind).toEqual(fields);
      expect([...(branch.required ?? [])].sort(), kind).toEqual(fields);
    }
  });

  it('publishes item times as ISO timestamps, with readAt null while unread', () => {
    const properties = component('#/components/schemas/Notification').properties ?? {};
    const field = (name: string) => {
      const schema = properties[name];
      return schema?.$ref === undefined ? schema : component(schema.$ref);
    };
    expect(field('createdAt')?.format).toBe('date-time');
    expect(field('updatedAt')?.format).toBe('date-time');
    expect(field('readAt')?.anyOf).toEqual([
      expect.objectContaining({ type: 'string', format: 'date-time' }),
      { type: 'null' },
    ]);
  });
});

interface PublishedOperation {
  readonly parameters?: readonly {
    readonly name: string;
    readonly in: string;
    readonly required?: boolean;
  }[];
  readonly responses: Record<
    string,
    {
      readonly content?: Record<
        string,
        { readonly schema: JsonSchema & { readonly items?: JsonSchema; readonly $ref?: string } }
      >;
    }
  >;
}

function published(path: string): PublishedOperation {
  const paths = publishedDocument.paths as unknown as Record<string, { get?: PublishedOperation }>;
  const operation = paths[path]?.get;
  if (operation === undefined) throw new Error(`No GET ${path}`);
  return operation;
}

describe('the single notification read contract', () => {
  it('answers one notification as the same component the list answers each item as', () => {
    const answer = published('/v1/me/notifications/{notificationId}').responses['200']?.content?.[
      'application/json'
    ]?.schema;
    const listItems = published('/v1/me/notifications').responses['200']?.content?.[
      'application/json'
    ]?.schema.properties?.items as { readonly items?: JsonSchema } | undefined;
    expect(answer).toEqual({ $ref: '#/components/schemas/Notification' });
    expect(listItems?.items).toEqual(answer);
  });

  it('takes the notification ID in the path and only the optional headers beside it', () => {
    expect(published('/v1/me/notifications/{notificationId}').parameters).toEqual([
      expect.objectContaining({ name: 'notificationId', in: 'path', required: true }),
      expect.objectContaining({
        name: 'openknowledge-connection-type',
        in: 'header',
        required: false,
      }),
      expect.objectContaining({ in: 'header', name: 'If-Match', required: false }),
      expect.objectContaining({
        in: 'header',
        name: 'openknowledge-expected-principal-id',
        required: false,
      }),
      expect.objectContaining({ in: 'header', name: 'x-request-id', required: false }),
      expect.objectContaining({ in: 'header', name: 'traceparent', required: false }),
    ]);
    const id = 'ntf_5anananana9an8nag000000001';
    expect(getProcedure?.input?.parse({ notificationId: id })).toEqual({ notificationId: id });
    expect(getProcedure?.input?.safeParse({ notificationId: id, unread: 'true' }).success).toBe(
      false,
    );
  });

  it('lists 404 for an unreadable notification and the same account errors as the list', () => {
    const item = published('/v1/me/notifications/{notificationId}').responses;
    const list = published('/v1/me/notifications').responses;
    const statuses = [
      '200',
      '400',
      '401',
      '403',
      '404',
      '409',
      '412',
      '429',
      '4XX',
      '500',
      '503',
      '504',
      '5XX',
    ];
    expect(Object.keys(item).sort()).toEqual(statuses);
    expect(Object.keys(list).sort()).toEqual(statuses);
  });

  it('is a stable read under the same permission as the list', () => {
    expect(getProcedure?.meta.stability).toBe('stable');
    expect(getProcedure?.meta.effect).toBe('read');
    expect(getProcedure?.meta.permission).toEqual(listProcedure?.meta.permission);
  });
});
