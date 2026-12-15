import { BRAIN_ID_QUERY_PARAM } from '@inkeep/openknowledge-core/public-api';
import { escapeRegExp } from './regexp.ts';

export const NAMED_THREAD_SOCKET_URL = new RegExp(
  String.raw`/collab/thread\?${escapeRegExp(BRAIN_ID_QUERY_PARAM)}=[^&#]+$`,
);
