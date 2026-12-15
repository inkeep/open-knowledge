import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { assert, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { UploadDigestSchema } from '../schemas/api/uploads.ts';
import { createContractClient } from './contract-client.ts';
import { storedAssetDigest } from './folder-sync-spellings.ts';
import type { PublicApiValidation } from './forward-compatible.ts';
import { readingOwnIdFrom } from './own-id.ts';
import { closedResponseUnion, knownRows, responseUnion } from './response-union.ts';

const DocumentLink = z.object({ kind: z.literal('document'), id: z.string() });
const FolderLink = z.object({ kind: z.literal('folder'), id: z.string() });
const ExternalLink = z.object({ kind: z.literal('external'), url: z.string() });

const LinkRow = responseUnion(
  z.discriminatedUnion('kind', [DocumentLink, FolderLink, ExternalLink]),
);

const PersonLink = z.object({ kind: z.literal('person'), id: z.string() });
const LinkOrPerson = z.union([LinkRow, PersonLink]);

const Subject = responseUnion(
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('brain'), brainId: z.string() }),
    z.object({ kind: z.literal('workspace'), workspaceId: z.string() }),
  ]),
);

const Page = z.object({
  items: z.array(LinkRow),
  subject: Subject,
  previous: Subject.nullable(),
});

function clientAnswering(validation: PublicApiValidation, body: unknown) {
  return clientWithOutput(validation, Page, body);
}

function clientWithOutput<S extends z.ZodType>(
  validation: PublicApiValidation,
  schema: S,
  body: unknown,
) {
  return createContractClient(
    { read: oc.meta(openapi({ method: 'GET', path: '/read' })).output(schema) },
    {
      validation,
      connection: { connectionType: 'cli' },
      origin: 'https://api.example',
      fetch: async () => Response.json(body),
    },
  );
}

const known = {
  items: [
    { kind: 'document', id: 'doc-1' },
    { kind: 'external', url: 'https://example.com' },
  ],
  subject: { kind: 'brain', brainId: 'brain-1' },
  previous: null,
};

const later = {
  items: [
    { kind: 'document', id: 'doc-1' },
    { kind: 'tag', tag: 'roadmap' },
    { kind: 'external', url: 'https://example.com' },
  ],
  subject: { kind: 'team', teamId: 'team-1' },
  previous: { kind: 'project', projectId: 'project-1' },
};

const decodedLater = {
  items: [
    { kind: 'document', id: 'doc-1' },
    { kind: 'unknown', raw: { kind: 'tag', tag: 'roadmap' } },
    { kind: 'external', url: 'https://example.com' },
  ],
  subject: { kind: 'unknown', raw: { kind: 'team', teamId: 'team-1' } },
  previous: { kind: 'unknown', raw: { kind: 'project', projectId: 'project-1' } },
};

describe.each(['full', 'except-outputs'] as const)('a client validating %s', (validation) => {
  it('reads a row of a kind it knows unchanged', async () => {
    expect(await clientAnswering(validation, known).read()).toStrictEqual(known);
  });

  it('reads a row of a kind added later as unknown, in place, keeping what the server sent', async () => {
    expect(await clientAnswering(validation, later).read()).toStrictEqual(decodedLater);
  });

  it('recognizes only the kinds declared at each position in a composed reply', async () => {
    const reply = z.object({
      rows: z.preprocess((items) => items, z.union([z.array(LinkOrPerson), z.array(z.string())])),
      pair: z.union([
        z.tuple([z.literal('other'), z.unknown()]),
        z.tuple([z.literal('link'), LinkRow]),
      ]),
      choice: LinkOrPerson,
      standalone: LinkRow,
      aliased: readingOwnIdFrom('linkId', LinkRow),
    });
    const person = { kind: 'person', id: 'person-1' };
    const raw = { kind: 'tag', tag: 'roadmap' };
    const unknown = { kind: 'unknown', raw };
    const body = {
      rows: [person, raw],
      pair: ['link', raw],
      choice: raw,
      standalone: person,
      aliased: raw,
    };
    expect(await clientWithOutput(validation, reply, body).read()).toStrictEqual({
      rows: [person, unknown],
      pair: ['link', unknown],
      choice: unknown,
      standalone: { kind: 'unknown', raw: person },
      aliased: unknown,
    });
  });

  it('decodes tuple entries, rest entries and catchall fields while preserving declared fields', async () => {
    const reply = z.object({
      links: z.tuple([LinkRow], LinkRow),
      members: z.object({ title: z.string() }).catchall(Subject),
    });
    const raw = { kind: 'tag', tag: 'x' };
    const unknown = { kind: 'unknown', raw };
    const answer = { links: [raw, raw], members: { title: 'Team', first: raw } };
    expect(await clientWithOutput(validation, reply, answer).read()).toStrictEqual({
      links: [unknown, unknown],
      members: { title: 'Team', first: unknown },
    });
  });

  it('decodes only the selected branch of an ordinary union', async () => {
    const reply = z.array(
      z.union([
        z.object({ kind: z.literal('links'), item: LinkRow }),
        z.object({ kind: z.literal('subjects'), item: Subject }),
      ]),
    );
    const raw = { kind: 'tag', tag: 'x' };
    const subject = { kind: 'subjects', item: known.subject };
    const link = { kind: 'links', item: raw };
    expect(await clientWithOutput(validation, reply, [subject, link]).read()).toStrictEqual([
      subject,
      { kind: 'links', item: { kind: 'unknown', raw } },
    ]);
  });
});

describe('the server side of an open union', () => {
  it('refuses a kind the union does not declare', () => {
    const parsed = Page.safeParse(later);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(({ path }) => path)).toContainEqual(['items', 1, 'kind']);
  });
});

describe('a fully validating client', () => {
  const TeamLink = z.object({ kind: z.literal('team'), id: z.string() });

  const digest = z.preprocess(
    storedAssetDigest,
    responseUnion(z.discriminatedUnion('kind', UploadDigestSchema.options)),
  );

  it.each([
    { action: 'drops it', reply: z.preprocess(() => undefined, LinkRow) },
    { action: 'returns a scalar', reply: z.preprocess(async () => 0, LinkRow) },
    {
      action: 'reports an issue after a mutation',
      reply: z.preprocess(async (row: { details: { id: string } }, ctx) => {
        row.details.id = 'changed';
        ctx.addIssue('Unsupported link');
        return z.NEVER;
      }, LinkRow),
    },
  ])('keeps the original row when preprocessing $action', async ({ reply }) => {
    const raw = { kind: 'tag', details: { id: 'tag-1' } };
    await expect(clientWithOutput('full', reply, raw).read()).resolves.toStrictEqual({
      kind: 'unknown',
      raw,
    });
  });

  it.each([
    { spelling: 'a declared kind', kind: 'document' },
    { spelling: 'an earlier spelling', kind: 'doc' },
  ])('honors preprocessor issues for $spelling', async ({ kind }) => {
    const reply = z.preprocess((row: { id: string }, ctx) => {
      ctx.addIssue('Invalid link');
      return { kind: 'document', id: row.id };
    }, LinkRow);
    await expect(clientWithOutput('full', reply, { kind, id: 'doc-1' }).read()).rejects.toThrow(
      'Output validation failed',
    );
  });

  it('rejects a preprocessed row without a discriminator', async () => {
    const reply = z.preprocess(() => undefined, LinkRow);
    await expect(clientWithOutput('full', reply, { id: 'doc-1' }).read()).rejects.toThrow(
      'Output validation failed',
    );
  });

  it('reads an earlier spelling of a known digest kind', async () => {
    const body = { kind: 'sha256-parts', value: 'b'.repeat(64), partSize: 8 };
    expect(await clientWithOutput('full', digest, body).read()).toStrictEqual({
      ...body,
      kind: 'sha256_parts',
    });
  });

  it('rejects a malformed digest with an earlier kind spelling', async () => {
    const body = { kind: 'sha256-parts', value: 'b'.repeat(64) };
    await expect(clientWithOutput('full', digest, body).read()).rejects.toThrow(
      'Output validation failed',
    );
  });

  it('fills an alias for a known link and relays a later link exactly as received', async () => {
    const reply = z.array(readingOwnIdFrom('linkId', LinkRow));
    const raw = { kind: 'tag', linkId: 'link-1' };
    const body = [{ kind: 'document', linkId: 'doc-1' }, raw];
    expect(await clientWithOutput('full', reply, body).read()).toStrictEqual([
      { kind: 'document', id: 'doc-1' },
      { kind: 'unknown', raw },
    ]);
  });

  it('ignores additive fields on strict known variants while preserving raw unknown variants', async () => {
    const links = z.array(
      responseUnion(z.discriminatedUnion('kind', [DocumentLink.strict(), FolderLink.strict()])),
    );
    const raw = { kind: 'tag', extra: 1 };
    const body = [{ kind: 'document', id: 'doc-1', extra: 1 }, raw];
    expect(await clientWithOutput('full', links, body).read()).toStrictEqual([
      { kind: 'document', id: 'doc-1' },
      { kind: 'unknown', raw },
    ]);
  });

  it('still refuses a known kind missing a required field', async () => {
    const malformed = { ...known, items: [{ kind: 'external' }] };
    await expect(clientAnswering('full', malformed).read()).rejects.toThrow();
  });

  it.each([
    { position: 'first', reply: LinkOrPerson },
    { position: 'last', reply: z.union([PersonLink, LinkRow]) },
  ])('rejects a malformed sibling when the open union comes $position', async ({ reply }) => {
    const client = clientWithOutput('full', reply, { kind: 'person' });
    await expect(client.read()).rejects.toThrow('Output validation failed');
  });

  it.each([
    { shape: 'a nested open union', reply: z.union([LinkOrPerson, TeamLink]) },
    { shape: 'a nullable open union', reply: z.union([LinkRow.nullable(), TeamLink]) },
    {
      shape: 'a preprocessed open union',
      reply: z.union([z.preprocess((row) => row, LinkRow), TeamLink]),
    },
    {
      shape: 'a preprocessed sibling',
      reply: z.union([LinkRow, z.preprocess((row) => row, TeamLink)]),
    },
    { shape: 'a nested sibling union', reply: z.union([LinkRow, z.union([PersonLink, TeamLink])]) },
  ])('validates known kinds alongside $shape', async ({ reply }) => {
    const team = { kind: 'team', id: 'team-1' };
    expect.soft(await clientWithOutput('full', reply, team).read()).toStrictEqual(team);
    const malformed = clientWithOutput('full', reply, { kind: 'team' });
    await expect(malformed.read()).rejects.toThrow('Output validation failed');
  });

  it('reads an unknown kind inside a known row of another open union', async () => {
    const Outer = responseUnion(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('group'), member: LinkRow }),
        z.object({ kind: z.literal('single'), id: z.string() }),
      ]),
    );
    const client = createContractClient(
      { read: oc.meta(openapi({ method: 'GET', path: '/read' })).output(z.array(Outer)) },
      {
        validation: 'full',
        connection: { connectionType: 'cli' },
        origin: 'https://api.example',
        fetch: async () => Response.json([{ kind: 'group', member: { kind: 'tag', tag: 'x' } }]),
      },
    );
    expect(await client.read()).toStrictEqual([
      { kind: 'group', member: { kind: 'unknown', raw: { kind: 'tag', tag: 'x' } } },
    ]);
  });
});

describe('a client that does not validate outputs', () => {
  const person = readingOwnIdFrom('personId', PersonLink.extend({ link: LinkRow }));
  const details = z.object({ raw: Subject });
  const single = z.tuple([LinkRow]);
  const pair = z.tuple([LinkRow, z.string()]);
  const raw = { kind: 'tag', linkId: 'link-1' };
  const unknown = { kind: 'unknown', raw };

  it.each([
    { position: 'direct', reply: z.union([LinkRow, person]) },
    { position: 'grouped', reply: z.union([LinkRow, z.union([person, Subject])]) },
  ])('decodes a link in a $position person row without applying the alias', async ({ reply }) => {
    const body = { kind: 'person', personId: 'person-1', link: raw };
    expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual({
      ...body,
      link: unknown,
    });
  });

  it.each([
    { shape: 'short tuple', reply: z.union([single, pair]), body: [raw], expected: [unknown] },
    {
      shape: 'long tuple',
      reply: z.union([single, pair]),
      body: [raw, 'a'],
      expected: [unknown, 'a'],
    },
    {
      shape: 'array beside an object intersection',
      reply: z.union([
        z.array(LinkRow),
        z.intersection(PersonLink, z.object({ name: z.string() })),
      ]),
      body: [raw],
      expected: [unknown],
    },
  ])('decodes the link in the only matching $shape', async ({ reply, body, expected }) => {
    expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual(expected);
  });

  it.each([
    { order: 'first', left: LinkRow, right: details },
    { order: 'last', left: details, right: LinkRow },
  ])(
    'preserves unknown rows and decodes known raw fields with the open union $order',
    async ({ left, right }) => {
      const reply = z.object({
        links: z.array(z.intersection(left, right)),
        nested: z.intersection(z.object({ link: left }), z.object({ link: right })),
      });
      const brain = { kind: 'brain', id: 'brain-1', raw: later.subject };
      const lookalike = { kind: 'unknown', raw: later.subject };
      const document = { kind: 'document', id: 'doc-1', raw: later.subject };
      const body = { links: [brain, lookalike, document], nested: { link: brain } };
      expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual({
        links: [
          { kind: 'unknown', raw: brain },
          { kind: 'unknown', raw: lookalike },
          { ...document, raw: decodedLater.subject },
        ],
        nested: { link: { kind: 'unknown', raw: brain } },
      });
    },
  );

  it('keeps ambiguous tuples with optional or rest entries as sent', async () => {
    const reply = z.object({
      optional: z.union([single, z.tuple([LinkRow, z.string().optional()])]),
      rest: z.union([pair, z.tuple([LinkRow], z.string())]),
    });
    const body = { optional: [raw], rest: [raw, 'a'] };
    expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual(body);
  });

  it('decodes a later kind without running the output transform', async () => {
    const reply = LinkRow.transform((row) => ({ ...row, transformed: true }));
    const raw = { kind: 'tag', tag: 'roadmap' };
    const client = clientWithOutput('except-outputs', reply, raw);
    expect(await client.read()).toStrictEqual({ kind: 'unknown', raw });
  });

  it('leaves aliases, malformed siblings and ambiguous rows as sent', async () => {
    const reply = z.object({
      aliased: readingOwnIdFrom('linkId', LinkRow),
      sibling: LinkOrPerson,
      ambiguous: z.union([z.array(LinkRow), z.array(z.looseObject({ kind: z.string() }))]),
    });
    const body = {
      aliased: { kind: 'document', linkId: 'doc-1' },
      sibling: { kind: 'person' },
      ambiguous: [{ kind: 'tag', tag: 'roadmap' }],
    };
    expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual(body);
  });

  it('passes the rest of the answer through as sent', async () => {
    const malformed = { ...known, items: [{ kind: 'external', extra: true }], added: 1 };
    expect(await clientAnswering('except-outputs', malformed).read()).toStrictEqual(malformed);
  });
});

describe('the published schema', () => {
  const converter = new ZodToJsonSchemaConverter();

  it('lists the known branches and marks the union open', () => {
    const [schema] = converter.convert(
      responseUnion(z.discriminatedUnion('kind', [DocumentLink, FolderLink]), {
        description: 'A link row.',
      }),
      'output',
    );
    expect(schema).toStrictEqual({
      oneOf: [
        {
          type: 'object',
          properties: { kind: { type: 'string', const: 'document' }, id: { type: 'string' } },
          required: ['kind', 'id'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { kind: { type: 'string', const: 'folder' }, id: { type: 'string' } },
          required: ['kind', 'id'],
          additionalProperties: false,
        },
      ],
      description: 'A link row.',
      'x-openknowledge-open-union': true,
    });
  });

  it('marks a closed union closed', () => {
    const [schema] = converter.convert(
      closedResponseUnion(z.discriminatedUnion('kind', [DocumentLink, FolderLink])),
      'output',
    );
    expect(schema).toMatchObject({ 'x-openknowledge-closed-union': true });
    expect(schema).not.toHaveProperty('x-openknowledge-open-union');
  });

  it('marks a closed union closed without dropping its component name', () => {
    const named = closedResponseUnion(z.discriminatedUnion('kind', [DocumentLink, FolderLink]), {
      id: 'NamedLink',
    });
    expect(z.globalRegistry.get(named)).toStrictEqual({
      id: 'NamedLink',
      'x-openknowledge-closed-union': true,
    });
  });
});

describe('a closed union', () => {
  const person = PersonLink.extend({ link: LinkRow });
  const raw = { kind: 'tag', linkId: 'link-1' };

  it.each(['ordinary', 'discriminated'])(
    'rejects a later kind alongside an open group in a closed %s union',
    async (shape) => {
      assert(LinkRow instanceof z.ZodDiscriminatedUnion);
      const reply = closedResponseUnion(
        shape === 'ordinary'
          ? z.union([LinkRow, person])
          : z.discriminatedUnion('kind', [LinkRow, person]),
      );
      await expect(clientWithOutput('full', reply, raw).read()).rejects.toThrow(
        'Output validation failed',
      );
    },
  );

  it('decodes an open field in a known intersection when skipping output validation', async () => {
    const labeled = z.intersection(person, z.object({ label: z.string() }));
    const reply = closedResponseUnion(z.union([labeled, LinkRow]));
    const body = { kind: 'person', id: 'person-1', label: 'A', link: raw };
    expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual({
      ...body,
      link: { kind: 'unknown', raw },
    });
  });

  it.each(['first', 'last'])(
    'decodes shared and distinct intersection fields once with the tag %s',
    async (position) => {
      const tagged = person.extend({ previous: z.array(LinkRow) });
      const other = z.object({ link: LinkRow, related: z.record(z.string(), LinkRow) });
      const row =
        position === 'first' ? z.intersection(tagged, other) : z.intersection(other, tagged);
      const reply = z.array(closedResponseUnion(z.union([row, LinkRow])));
      const document = { kind: 'document', id: 'doc-1' };
      const lookalike = { kind: 'unknown', raw };
      const body = [raw, lookalike, document].map((link) => ({
        kind: 'person',
        id: 'person-1',
        link,
        previous: [raw],
        related: { first: raw },
      }));
      const unknown = { kind: 'unknown', raw };
      const expected = [unknown, { kind: 'unknown', raw: lookalike }, document].map((link) => ({
        kind: 'person',
        id: 'person-1',
        link,
        previous: [unknown],
        related: { first: unknown },
      }));
      expect(await clientWithOutput('except-outputs', reply, body).read()).toStrictEqual(expected);
    },
  );

  it('leaves the closed row untouched when skipping output validation', async () => {
    const reply = closedResponseUnion(z.union([LinkRow, person]));
    expect(await clientWithOutput('except-outputs', reply, raw).read()).toStrictEqual(raw);
  });

  it.each(['full', 'except-outputs'] as const)(
    'keeps a field open inside a known row in %s',
    async (validation) => {
      assert(LinkRow instanceof z.ZodDiscriminatedUnion);
      const reply = closedResponseUnion(z.discriminatedUnion('kind', [LinkRow, person]));
      const body = { kind: 'person', id: 'person-1', link: raw };
      expect(await clientWithOutput(validation, reply, body).read()).toStrictEqual({
        ...body,
        link: { kind: 'unknown', raw },
      });
    },
  );

  it('is refused by a validating client when its kind is unknown', async () => {
    const Closed = closedResponseUnion(z.discriminatedUnion('kind', [DocumentLink, FolderLink]));
    const client = createContractClient(
      { read: oc.meta(openapi({ method: 'GET', path: '/read' })).output(Closed) },
      {
        validation: 'full',
        connection: { connectionType: 'cli' },
        origin: 'https://api.example',
        fetch: async () => Response.json({ kind: 'tag', tag: 'x' }),
      },
    );
    await expect(client.read()).rejects.toThrow();
  });
});

describe('knownRows', () => {
  it('keeps the rows of kinds the client knows, in order, and leaves out unknown ones', async () => {
    const answer = await clientAnswering('full', later).read();
    expect(knownRows(answer.items)).toStrictEqual([
      { kind: 'document', id: 'doc-1' },
      { kind: 'external', url: 'https://example.com' },
    ]);
  });
});
