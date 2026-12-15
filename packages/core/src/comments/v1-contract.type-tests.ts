import type { PublicApiHandlerOutputs, PublicApiOutputs } from '../public-api/client.ts';
import type {
  CommentMessage,
  CommentThread,
  ServedCommentMessage,
  ServedCommentThread,
} from './v1-contract.ts';

const _unknownStatusRead: CommentThread['status'] = 'archived';
void _unknownStatusRead;

const _unknownVisibilityRead: CommentThread['visibility'] = 'team';
void _unknownVisibilityRead;

// @ts-expect-error a server serves a thread only with a declared status.
const _typoStatusServed: ServedCommentThread['status'] = 'resovled';
void _typoStatusServed;

// @ts-expect-error a server serves a thread only with a declared visibility.
const _typoVisibilityServed: ServedCommentThread['visibility'] = 'shraed';
void _typoVisibilityServed;

type ListedThreadOutput = PublicApiOutputs['brains']['comments']['list']['items'][number];
type ListedThreadResult = PublicApiHandlerOutputs['brains']['comments']['list']['items'][number];

const _unknownListedStatus: ListedThreadOutput['status'] = 'archived';
void _unknownListedStatus;

// @ts-expect-error a list handler returns a thread only with a declared status.
const _typoListedStatus: ListedThreadResult['status'] = 'resovled';
void _typoListedStatus;

const _uncreditedRead: CommentMessage['createdBy'] = null;
void _uncreditedRead;

// @ts-expect-error a server credits a message to a person record, never a bare ID.
const _bareIdServed: ServedCommentMessage['createdBy'] = 'usr_vx3nq8rt2blm';
void _bareIdServed;
