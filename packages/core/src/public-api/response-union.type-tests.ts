import type { InferSchemaInput, InferSchemaOutput } from '@orpc/contract';
import { expectTypeOf } from 'vitest';
import * as z from 'zod';
import type {
  ForwardLinkEntry,
  ForwardLinksSuccess,
  HubEntry,
  HubsSuccess,
  LinkGraphNode,
  LinkGraphSuccess,
} from '../schemas/api/index.ts';
import type { PublicApiOutputs } from './client.ts';
import { closedResponseUnion, responseUnion, type UnknownVariant } from './response-union.ts';

const Links = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('document'), id: z.string() }),
  z.object({ kind: z.literal('external'), url: z.string() }),
]);

const LinkRow = responseUnion(Links);

type Received = InferSchemaOutput<typeof LinkRow>;
type Sent = InferSchemaInput<typeof LinkRow>;

function assertNever(value: never): never {
  throw new Error(String(value));
}

export function readsEveryKind(row: Received): string {
  switch (row.kind) {
    case 'document':
      return row.id;
    case 'external':
      return row.url;
    case 'unknown':
      return JSON.stringify(row.raw);
    default:
      return assertNever(row);
  }
}

export function forgetsTheUnknownKind(row: Received): string {
  switch (row.kind) {
    case 'document':
      return row.id;
    case 'external':
      return row.url;
    default:
      // @ts-expect-error a client must handle a kind added after it was built.
      return assertNever(row);
  }
}

const _unknownReceived: UnknownVariant = { kind: 'unknown', raw: { kind: 'tag' } };
const _receivedUnknown: Received = _unknownReceived;
void _receivedUnknown;

const _knownSent: Sent = { kind: 'document', id: 'doc-1' };
void _knownSent;

// @ts-expect-error the server may send only the kinds it declares.
const _newKindSent: Sent = { kind: 'tag', tag: 'roadmap' };
void _newKindSent;

// @ts-expect-error the server never sends the client's unknown variant.
const _unknownSent: Sent = { kind: 'unknown', raw: {} };
void _unknownSent;

const ByType = z.discriminatedUnion('type', [
  z.object({ type: z.literal('a') }),
  z.object({ type: z.literal('b') }),
]);

// @ts-expect-error an open union is told apart by kind, the field its readers switch on.
void responseUnion(ByType);

const ClosedRow = closedResponseUnion(Links);

const _closedKeepsItsType: typeof Links = ClosedRow;
void _closedKeepsItsType;

// @ts-expect-error a closed union admits only the kinds it declares.
const _closedUnknown: InferSchemaOutput<typeof ClosedRow> = { kind: 'unknown', raw: {} };
void _closedUnknown;

type LinkResponses = PublicApiOutputs['brains']['links'];

expectTypeOf<LinkResponses['forward']['list']>().toEqualTypeOf<ForwardLinksSuccess>();
expectTypeOf<LinkResponses['forward']['list']['items'][number]>().toEqualTypeOf<ForwardLinkEntry>();
expectTypeOf<LinkResponses['graph']['get']>().toEqualTypeOf<LinkGraphSuccess>();
expectTypeOf<LinkResponses['graph']['get']['nodes'][number]>().toEqualTypeOf<LinkGraphNode>();
expectTypeOf<LinkResponses['hubs']['list']>().toEqualTypeOf<HubsSuccess>();
expectTypeOf<LinkResponses['hubs']['list']['items'][number]>().toEqualTypeOf<HubEntry>();
