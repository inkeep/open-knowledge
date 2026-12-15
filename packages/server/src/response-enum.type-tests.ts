import { responseEnum } from '@inkeep/openknowledge-core/public-api';
import { oc } from '@orpc/contract';
import { implement } from '@orpc/server';
import * as z from 'zod';

const kind = responseEnum(['person', 'agent']);

const actorContract = oc.output(z.object({ kind }));
const actorsContract = oc.output(z.object({ actors: z.array(z.object({ kind })) }));

const _knownKind = implement(actorContract).handler(() => ({ kind: 'agent' }));
void _knownKind;

const _typoKind = implement(actorContract).handler(() => ({
  // @ts-expect-error a handler may return only the values its response declares.
  kind: 'agnet',
}));
void _typoKind;

const _knownKinds = implement(actorsContract).handler(() => ({
  actors: [{ kind: 'person' }, { kind: 'agent' }],
}));
void _knownKinds;

const _typoInArray = implement(actorsContract).handler(() => ({
  // @ts-expect-error a handler may return only declared values inside an array of objects.
  actors: [{ kind: 'person' }, { kind: 'persn' }],
}));
void _typoInArray;
