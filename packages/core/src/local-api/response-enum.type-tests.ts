import type { DocNoticeWire } from '../schemas/api/doc-notices.ts';
import type { LocalApiHandlerOutputs, LocalApiOutputs } from './client.ts';

type PresenceResult = LocalApiHandlerOutputs['metrics']['agentPresence']['get']['presence'][string];
type PresenceOutput = LocalApiOutputs['metrics']['agentPresence']['get']['presence'][string];

const _unknownModeReceived: PresenceOutput['mode'] = 'reading';
void _unknownModeReceived;

// @ts-expect-error the server reports presence only in a declared mode.
const _typoModeSent: PresenceResult['mode'] = 'writng';
void _typoModeSent;

type CatalogAgentResult = LocalApiHandlerOutputs['agents']['catalog']['get']['agents'][number];
type CatalogAgentOutput = LocalApiOutputs['agents']['catalog']['get']['agents'][number];

const _unknownSourceReceived: CatalogAgentOutput['source'] = 'marketplace';
void _unknownSourceReceived;

// @ts-expect-error the server lists an agent only from a declared source.
const _typoSourceSent: CatalogAgentResult['source'] = 'registy';
void _typoSourceSent;

type HeldNoticeResult = Extract<
  LocalApiHandlerOutputs['docNotices']['list']['items'][number],
  { kind: 'save_held' }
>;
type HeldNoticeOutput = Extract<
  LocalApiOutputs['docNotices']['list']['items'][number],
  { kind: 'save_held' }
>;

const _unknownCauseReceived: HeldNoticeOutput['cause'] = 'disk-quota';
void _unknownCauseReceived;

// @ts-expect-error the server lists a held save only with a declared cause.
const _typoCauseSent: HeldNoticeResult['cause'] = 'unreadble';
void _typoCauseSent;

// @ts-expect-error a stored notice keeps only the declared causes.
const _unknownCauseStored: Extract<DocNoticeWire, { kind: 'save_held' }>['cause'] = 'disk-quota';
void _unknownCauseStored;
