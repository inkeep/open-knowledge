import {
  type AnyContractRouter,
  type AnySchema,
  type ErrorMap,
  getProcedureContractOrThrow,
  oc,
  ProcedureContract,
} from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { brainCapabilities } from './capabilities.ts';
import { publicApiContract } from './contract.ts';
import { createContractClient } from './contract-client.ts';
import { CAUSES, isCauseCode } from './errors/causes/index.ts';
import { classifyPublicApiError } from './errors.ts';
import { withForwardCompatibleResponses } from './forward-compatible.ts';
import { guardRefusalsOf, listsGuardRefusal } from './guard-refusals.ts';
import { listPublicApiProcedures } from './procedures.ts';
import { refusalDataSchema } from './refusal-reasons.ts';

function outputOf(router: AnyContractRouter): AnySchema {
  if (!(router instanceof ProcedureContract)) throw new TypeError('Expected a procedure.');
  const [schema] = router['~orpc'].outputSchemas ?? [];
  if (schema === undefined) throw new TypeError('Expected an output schema.');
  return schema;
}

function tolerant(schema: z.ZodType): AnySchema {
  return outputOf(withForwardCompatibleResponses(oc.output(schema), 'full'));
}

const Left = z.strictObject({
  kind: z.string().optional(),
  left: z.strictObject({ at: z.number().default(0) }).optional(),
});
const Right = z.strictObject({ right: z.string().optional() });
const Counter = z.strictObject({ count: z.number() });
const Choice = z.strictObject({
  list: z.array(z.strictObject({ value: z.union([Left, Right]) })),
});

describe('forward-compatible output schemas', () => {
  it.each(['full', 'except-outputs'] as const)(
    'prepares only the requested response and reuses it with %s validation',
    (validation) => {
      const visited = new Set<string>();
      const procedure = (name: string) =>
        oc.output(
          z.lazy(() => {
            visited.add(name);
            return Counter;
          }),
        );
      const contract = {
        documents: { read: procedure('read'), list: procedure('list') },
        settings: { update: procedure('update') },
      };
      const router = withForwardCompatibleResponses(contract, validation);
      expect(Object.keys(router)).toEqual(['documents', 'settings']);
      expect(visited.size).toBe(0);
      const read = getProcedureContractOrThrow(router, ['documents', 'read']);
      expect(visited).toEqual(new Set(['read']));
      expect(getProcedureContractOrThrow(router, ['documents', 'read'])).toBe(read);
      expect(getProcedureContractOrThrow(router, ['documents', 'list'])).not.toBe(read);
      expect(visited).toEqual(new Set(['read', 'list']));
    },
  );

  it('reads an earlier brain write answer that carries no warnings', async () => {
    const client = createContractClient(publicApiContract, {
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://api.example',
      fetch: async () => Response.json({ removed: 1, failed: 0 }),
    });
    expect(await client.brains.trash.empty({ brainId: 'local' })).toStrictEqual({
      removed: 1,
      failed: 0,
    });
  });

  describe('a capability the answer leaves out', () => {
    const brainId = '0195ca00-0000-7000-8000-0000000000a1';
    const { capabilities } = brainCapabilities({
      kind: 'role',
      role: 'editor',
      workspaceReadOnly: false,
    });
    const { createDocuments: _left, ...reported } = capabilities;
    const answer = {
      id: brainId,
      kind: 'cloud',
      workspaceId: 'workspace',
      name: 'One',
      alias: 'one',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      lastOpenedAt: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      owners: [],
    };
    const reading = (body: unknown) =>
      createContractClient(publicApiContract, {
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'https://api.example',
        fetch: async () => Response.json(body),
      });

    it('reads the brain and refuses only the missing action', async () => {
      const brain = await reading({
        ...answer,
        capabilities: { ...reported, createDocumentsRenamed: { allowed: true, reasons: [] } },
      }).workspaces.brains.get({ workspaceId: 'workspace', brainId });
      expect(brain.capabilities.createDocuments).toEqual({
        allowed: false,
        reasons: ['not_reported'],
      });
      expect(brain.capabilities.edit).toEqual(capabilities.edit);
    });

    it('still rejects a reported action that contradicts itself', async () => {
      await expect(
        reading({
          ...answer,
          capabilities: {
            ...capabilities,
            edit: { allowed: true, reasons: ['insufficient_role'] },
          },
        }).workspaces.brains.get({ workspaceId: 'workspace', brainId }),
      ).rejects.toThrow();
    });
  });

  it.each(
    (['full', 'except-outputs'] as const).flatMap((validation) => [
      { validation, name: 'an undeclared conflict', errors: {} satisfies ErrorMap, defined: false },
      {
        validation,
        name: 'an undefined conflict declaration',
        errors: { CONFLICT: undefined } satisfies ErrorMap,
        defined: false,
      },
      {
        validation,
        name: 'a declared conflict without a data schema',
        errors: { CONFLICT: {} } satisfies ErrorMap,
        defined: true,
      },
    ]),
  )('preserves $name with validation $validation', async ({ validation, errors, defined }) => {
    const client = createContractClient(
      {
        read: oc
          .meta(openapi({ method: 'GET', path: '/read' }))
          .errors(errors)
          .output(Counter),
      },
      {
        connection: { connectionType: 'cli' },
        validation,
        origin: 'https://api.example',
        fetch: async () =>
          Response.json(
            {
              code: 'CONFLICT',
              message: 'Busy',
              data: { reason: 'migrating' },
            },
            { status: 409 },
          ),
      },
    );
    const error = await client.read().then(
      () => expect.unreachable('the refused call resolved'),
      (failure: unknown) => failure,
    );

    expect(classifyPublicApiError(error)).toEqual({
      source: 'api',
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      defined,
      ...(defined ? { data: { reason: 'migrating' } } : {}),
    });
  });

  it.each(['full', 'except-outputs'] as const)(
    'recognizes the version refusal despite a declared typed conflict schema with validation %s',
    async (validation) => {
      const data = { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' };
      const client = createContractClient(
        {
          read: oc
            .meta(openapi({ method: 'GET', path: '/read' }))
            .errors({ CONFLICT: { data: z.strictObject({ reason: z.literal('migrating') }) } })
            .output(Counter),
        },
        {
          connection: { connectionType: 'cli' },
          validation,
          origin: 'https://api.example',
          fetch: async () =>
            Response.json(
              {
                code: 'CONFLICT',
                message: 'Update OpenKnowledge',
                data,
              },
              { status: 409 },
            ),
        },
      );
      const error = await client.read().then(
        () => expect.unreachable('the refused call resolved'),
        (failure: unknown) => failure,
      );

      expect(classifyPublicApiError(error)).toEqual({
        source: 'api',
        kind: 'client-outdated',
        code: 'CONFLICT',
        status: 409,
        defined: true,
        data,
      });
    },
  );

  it('drops added keys inside a union member', async () => {
    const value = { list: [{ value: { kind: 'a', left: { extra: 1 }, extra: 2 } }] };

    expect(await tolerant(Choice)['~standard'].validate(value)).toStrictEqual({
      value: { list: [{ value: { kind: 'a', left: { at: 0 } } }] },
    });
  });

  it('follows a union nested inside a union member', async () => {
    const Nested = z.union([
      z.strictObject({ inner: z.union([Left, Right]) }),
      z.strictObject({ other: z.string() }),
    ]);
    const value = { inner: { kind: 'a', extra: 1 } };

    expect(await tolerant(Nested)['~standard'].validate(value)).toStrictEqual({
      value: { inner: { kind: 'a' } },
    });
  });

  it('skips an earlier union member that fails its refinement', async () => {
    const Named = z
      .strictObject({ name: z.string().optional() })
      .refine((value) => value.name !== undefined);
    const Defaulted = z.strictObject({ right: z.string().default('b') });

    expect(
      await tolerant(z.union([Named, Defaulted]))['~standard'].validate({ extra: 1 }),
    ).toStrictEqual({ value: { right: 'b' } });
  });

  it('never lets a union member drop a top-level key another member declares', async () => {
    const value = { right: 'b', extra: 1 };

    expect(await tolerant(z.union([Left, Right]))['~standard'].validate(value)).toStrictEqual({
      value: { right: 'b' },
    });
  });

  it('rejects a malformed field that another union member declares', async () => {
    const Typed = z.union([z.strictObject({ b: z.number() }), Right]);

    const result = await tolerant(Typed)['~standard'].validate({ b: 'one', extra: 1 });

    expect(result.issues).toBeDefined();
  });

  it('drops added keys when union members declare the same fields', async () => {
    const Branches = z.union([
      z.strictObject({ inner: z.strictObject({}).optional() }),
      z.strictObject({ inner: z.object({}).optional() }),
    ]);
    const value = { inner: { deep: 1 }, extra: 2 };

    expect(await tolerant(Branches)['~standard'].validate(value)).toStrictEqual({
      value: { inner: {} },
    });
  });

  it('rejects a value that no union member accepts', async () => {
    const value = { list: [{ value: { kind: 1, right: 2, extra: 3 } }] };

    const result = await tolerant(Choice)['~standard'].validate(value);

    expect(result.issues).toBeDefined();
  });

  it('rejects a malformed known field next to added keys', async () => {
    const Counted = z.strictObject({
      count: z.number(),
      nested: z.strictObject({ at: z.number() }),
    });
    const value = { count: 'one', extra: 1, nested: { at: 1, extra: 2 } };

    const result = await tolerant(Counted)['~standard'].validate(value);

    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'invalid_type', path: ['count'] }),
    );
  });

  describe('refusal reasons', () => {
    const LeaveRefusal = refusalDataSchema({
      id: 'TestLeaveRefusal',
      description: 'Why leaving was refused.',
      reasons: {
        last_owner: 'You are the last Owner.',
        last_brain_owner: 'You are the last Owner of `brains`.',
      },
    });

    async function refused(
      validation: 'full' | 'except-outputs',
      data: unknown,
      refusal: z.ZodType = LeaveRefusal,
    ) {
      const client = createContractClient(
        {
          leave: oc
            .meta(openapi({ method: 'POST', path: '/leave' }))
            .errors({ CONFLICT: { data: refusal.optional() } })
            .output(Counter),
        },
        {
          connection: { connectionType: 'cli' },
          validation,
          origin: 'https://api.example',
          fetch: async () =>
            Response.json({ code: 'CONFLICT', message: 'Refused.', data }, { status: 409 }),
        },
      );
      const error = await client.leave().then(
        () => expect.unreachable('the refused call resolved'),
        (failure: unknown) => failure,
      );
      return classifyPublicApiError(error);
    }

    it.each(['full', 'except-outputs'] as const)(
      'accepts a reason it does not document, so a later value does not fail an older client, with validation %s',
      async (validation) => {
        const data = { reason: 'seats_frozen', retryable: true, seats: 3 };

        expect(await refused(validation, data)).toMatchObject({ defined: true, data });
      },
    );

    it.each([
      [
        'a declared reason with a detail of the wrong type',
        { reason: 'last_brain_owner', retryable: false, brains: 'p1' },
      ],
      [
        'a declared reason with a retryable that contradicts it',
        { reason: 'last_owner', retryable: true },
      ],
      [
        'an undeclared reason with a retryable that is not a boolean',
        { reason: 'seats_frozen', retryable: 'yes' },
      ],
      ['a reason that is not a string', { reason: 7, retryable: false }],
      [
        'an undeclared reason with no retryable, as a principal mismatch sends',
        { reason: 'principal_mismatch' },
      ],
    ])('still refuses %s', async (_, data) => {
      expect(await refused('except-outputs', data)).toMatchObject({ defined: false });
    });

    it('keeps refusing an undeclared reason where the operation answers no refusal cause', async () => {
      const migrating = z.strictObject({ reason: z.literal('migrating'), retryable: z.boolean() });

      expect(
        await refused('except-outputs', { reason: 'seats_frozen', retryable: true }, migrating),
      ).toMatchObject({ defined: false });
    });

    it('keeps a declared reason as declared', async () => {
      const data = {
        reason: 'last_brain_owner',
        retryable: false,
        brains: [{ brainId: 'p1', name: 'Handbook' }],
      };

      expect(await refused('except-outputs', data)).toMatchObject({ defined: true, data });
    });
  });

  it('never lets the type-only fallback hide a malformed etag on a document write 412', async () => {
    const write = listPublicApiProcedures(
      withForwardCompatibleResponses(publicApiContract, 'full'),
    ).find(({ route }) => route.operationId === 'brains_documents_content_write');
    const data = write?.procedure['~orpc'].errorMap.PRECONDITION_FAILED?.data?.['~standard'];
    const type = 'urn:openknowledge:error:precondition-failed';

    expect(await data?.validate({ type, hint: 'Reload first.' })).toStrictEqual({
      value: { type },
    });
    expect((await data?.validate({ type, etag: 34 }))?.issues).toBeDefined();
  });

  it('never changes the value it was given', async () => {
    const value = { list: [{ value: { kind: 'a', extra: 1 } }], extra: 2 };
    const sent = structuredClone(value);

    await tolerant(Choice)['~standard'].validate(value);

    expect(value).toStrictEqual(sent);
  });

  it.each(['full', 'except-outputs'] as const)(
    'applies the same tolerance to declared error data with validation %s',
    async (validation) => {
      const procedure = withForwardCompatibleResponses(
        oc.errors({ CONFLICT: { data: z.strictObject({ at: z.number() }) } }).output(Counter),
        validation,
      );
      if (!(procedure instanceof ProcedureContract)) throw new TypeError('Expected a procedure.');
      const data = procedure['~orpc'].errorMap.CONFLICT?.data;

      await expect(data?.['~standard'].validate({ at: 1, extra: 2 })).resolves.toStrictEqual({
        value: { at: 1 },
      });
      expect((await data?.['~standard'].validate({ at: 'one', extra: 2 }))?.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid_type', path: ['at'] }),
      );
    },
  );

  it.each(['full', 'except-outputs'] as const)(
    'preserves the contract and admits client version refusals and unknown write outcomes with validation %s',
    async (validation) => {
      const asJson = (schema: unknown) =>
        z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'any' });
      const described = (router: AnyContractRouter) =>
        listPublicApiProcedures(router).map(({ path, route, meta, procedure }) => ({
          path,
          route,
          meta,
          inputs: procedure['~orpc'].inputSchemas?.map(asJson),
          errors: Object.fromEntries(
            Object.entries<ErrorMap[string]>(procedure['~orpc'].errorMap).map(([code, entry]) => [
              code,
              {
                message: entry?.message,
                data: entry?.data !== undefined,
              },
            ]),
          ),
        }));
      const transformed = withForwardCompatibleResponses(publicApiContract, validation);
      const guards = [...guardRefusalsOf('cloud'), ...guardRefusalsOf('local')];
      const guardCauses = ({ route, meta }: ReturnType<typeof described>[number]) => {
        const operation = {
          operationId: route.operationId,
          method: route.method,
          path: route.path,
          effect: meta.effect,
        };
        return Object.fromEntries(
          guards.flatMap((guard) =>
            isCauseCode(guard.code) && listsGuardRefusal(operation, guard)
              ? [
                  [
                    guard.code,
                    {
                      message: undefined,
                      data: (guard.data ?? CAUSES[guard.code].data) !== undefined,
                    },
                  ],
                ]
              : [],
          ),
        );
      };

      expect(described(transformed)).toEqual(
        described(publicApiContract).map((entry) => ({
          ...entry,
          errors: {
            ...guardCauses(entry),
            ...(entry.meta.effect === 'read'
              ? {}
              : {
                  GATEWAY_TIMEOUT: { message: undefined, data: true },
                  WRITE_OUTCOME_UNKNOWN: { message: undefined, data: false },
                }),
            ...entry.errors,
            CONFLICT: entry.errors.CONFLICT ?? { message: undefined, data: true },
          },
        })),
      );
      for (const { procedure, route } of listPublicApiProcedures(transformed)) {
        const outputs = procedure['~orpc'].outputSchemas ?? [];
        if (validation === 'full') {
          expect(outputs, route.operationId).toHaveLength(1);
        } else {
          for (const output of outputs)
            expect(
              await output['~standard'].validate({ unexpected: true }),
              route.operationId,
            ).toStrictEqual({ value: { unexpected: true } });
        }
      }
    },
  );

  it('declares the refusals a local or Cloud host answers before a brain read runs', () => {
    const transformed = withForwardCompatibleResponses(publicApiContract, 'full');
    const search = listPublicApiProcedures(transformed).find(
      ({ route }) => route.operationId === 'brains_search',
    );
    expect(Object.keys(search?.procedure['~orpc'].errorMap ?? {})).toEqual(
      expect.arrayContaining([
        'AGENT_HEADER_INVALID',
        'INVALID_ORIGIN',
        'HOST_NOT_ALLOWED',
        'LOOPBACK_REQUIRED',
      ]),
    );
  });

  it('reads an accepted workspace invitation that gains a field document invitations declare', async () => {
    const accepted = {
      kind: 'workspace',
      id: 'inv-1',
      workspaceId: 'wk_00000000000000000000000000',
      workspaceAlias: 'acme',
      workspaceName: 'Acme',
      email: 'sam@example.com',
      role: 'member',
      status: 'accepted',
      invitedBy: { id: 'user-inviter', name: 'Ada', image: null, email: 'ada@example.com' },
      createdAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      brains: [],
      member: true,
      acceptedByYou: true,
    };
    const answering = (answer: unknown) =>
      createContractClient(publicApiContract, {
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'https://api.example',
        fetch: async () => Response.json(answer),
      }).me.invitations.accept({ invitationId: 'inv-1' });

    await expect(answering(accepted)).resolves.toStrictEqual(accepted);
    await expect(
      answering({ ...accepted, url: 'https://app.example/acme' }),
    ).resolves.toStrictEqual(accepted);
    await expect(
      answering({ ...accepted, member: 'yes', url: 'https://app.example/acme' }),
    ).rejects.toThrow();
  });

  it('reads a workspace deletion 404 that gains a field', async () => {
    const type = 'urn:openknowledge:error:not-found';
    const data = { type, resource: 'workspace', subscriptionCanceled: true };
    const deleting = (answer: unknown) =>
      createContractClient(publicApiContract, {
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'https://api.example',
        fetch: async () =>
          Response.json({ code: 'NOT_FOUND', message: 'Gone.', data: answer }, { status: 404 }),
      })
        .workspaces.delete({
          params: { workspaceId: 'wk_00000000000000000000000000' },
          query: { confirmation: 'Acme' },
        })
        .then(
          () => expect.unreachable('the deletion resolved'),
          (failure: unknown) => classifyPublicApiError(failure),
        );

    expect(await deleting(data)).toMatchObject({ defined: true, data });
    expect(await deleting({ ...data, deletedAt: '2026-12-16T00:00:00.000Z' })).toMatchObject({
      defined: true,
      data,
    });
    expect(await deleting({ ...data, subscriptionCanceled: false })).toMatchObject({
      defined: true,
      data: { type, resource: 'workspace' },
    });
  });

  it('preserves an unfamiliar invitation returned by a sender update', async () => {
    const client = createContractClient(publicApiContract, {
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://api.example',
      fetch: async () => Response.json({ kind: 'collection' }),
    });
    await expect(
      client.workspaces.invitations.update({
        workspaceId: 'workspace',
        invitationId: 'inv-1',
        kind: 'workspace',
        role: 'admin',
      }),
    ).resolves.toEqual({ kind: 'unknown', raw: { kind: 'collection' } });
  });

  it.each(['full', 'except-outputs'] as const)(
    'keeps unfamiliar invitation and asset rows in %s',
    async (validation) => {
      const raw = { kind: 'collection', name: 'Design' };
      const unknown = { kind: 'unknown', raw };
      const answering = (answer: unknown) =>
        createContractClient(publicApiContract, {
          connection: { connectionType: 'cli' },
          validation,
          origin: 'https://api.example',
          fetch: async () => Response.json(answer),
        });
      const input = { invitationId: 'inv-1' };
      const invitation = answering(raw).invitations;
      const page = answering({ items: [raw], nextCursor: null });
      expect.soft(await invitation.get(input)).toStrictEqual(unknown);
      expect.soft(await answering(raw).me.invitations.get(input)).toStrictEqual(unknown);
      const sent = answering(raw).workspaces.invitations;
      const target = { ...input, workspaceId: 'wk_00000000000000000000000000' };
      expect(await sent.get(target)).toStrictEqual(unknown);
      expect(await sent.resend(target)).toStrictEqual(unknown);
      expect(
        await sent.create({
          workspaceId: target.workspaceId,
          kind: 'workspace',
          email: 'alex@example.com',
          role: 'member',
          brains: [],
        }),
      ).toStrictEqual(unknown);
      expect((await page.workspaces.list({})).items).toStrictEqual([unknown]);
      expect(await answering(raw).brains.get({ brainId: 'local' })).toStrictEqual(unknown);
      expect(
        (await page.brains.documentShares.list({ brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd' }))
          .items,
      ).toStrictEqual([unknown]);
      const documentId = 'doc_01jd4m0n9p8q7r6s5t4v3w2x1y';
      const access = await answering({
        documentId,
        generalAccess: 'restricted',
        brain: { audience: 'restricted', inheritedCount: 0 },
        items: [raw],
        etag: '"setting-1"',
        nextCursor: null,
      }).brains.documents.access.list({ brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd', documentId });
      expect(access.items).toStrictEqual([unknown]);
      expect.soft((await page.me.invitations.list({ kind: 'all' })).items).toStrictEqual([unknown]);
      expect
        .soft(
          (await page.workspaces.invitations.list({ workspaceId: 'wk_00000000000000000000000000' }))
            .items,
        )
        .toStrictEqual([unknown]);
      const links = await answering({
        items: [],
        assets: [raw],
        nextCursor: null,
      }).brains.links.forward.list({ brainId: 'local', path: 'plan.md' });
      expect(links.assets).toStrictEqual([unknown]);
    },
  );

  it.each(['full', 'except-outputs'] as const)(
    'decodes new link kinds and notification subjects through the public client with %s',
    async (validation) => {
      const raw = { kind: 'tag', name: 'roadmap' };
      const unknown = { kind: 'unknown', raw };
      const answering = (answer: unknown) =>
        createContractClient(publicApiContract, {
          connection: { connectionType: 'cli' },
          validation,
          origin: 'https://api.example',
          fetch: async () => Response.json(answer),
        });

      const brainId = 'local';
      const links = answering({ items: [raw], nextCursor: null }).brains.links;
      const forward = await links.forward.list({ brainId, path: 'plan.md' });
      const hubs = await links.hubs.list({ brainId });
      const graph = await answering({
        nodes: [raw],
        links: [],
        truncated: false,
      }).brains.links.graph.get({ brainId });
      expect(forward.items).toStrictEqual([unknown]);
      expect(hubs.items).toStrictEqual([unknown]);
      expect(graph.nodes).toStrictEqual([unknown]);

      const notification = {
        id: 'notification-1',
        eventName: 'tag_added',
        workspaceId: 'wk_00000000000000000000000000',
        brainId: null,
        title: null,
        createdBy: null,
        actor: null,
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
        readAt: null,
        subject: raw,
      };
      const list = await answering({
        items: [notification],
        nextCursor: null,
      }).me.notifications.list({});
      const item = await answering(notification).me.notifications.get({
        notificationId: notification.id,
      });
      expect(list.items[0]?.subject).toStrictEqual(unknown);
      expect(item.subject).toStrictEqual(unknown);
    },
  );
});
