import type { InferSchemaInput, InferSchemaOutput } from '@orpc/contract';
import * as z from 'zod';
import { defineSetting } from '../settings/entry.ts';
import type { PublicApiHandlerOutputs, PublicApiOutputs } from './client.ts';
import { closedResponseEnum, responseEnum } from './response-enum.ts';

type Trust = 'first-party' | 'verified-domain' | 'unverified';

const TrustSchema = responseEnum(['first-party', 'verified-domain', 'unverified']);

declare const received: InferSchemaOutput<typeof TrustSchema>;

const _knownReceived: InferSchemaOutput<typeof TrustSchema> = 'first-party';
void _knownReceived;

const _unknownReceived: InferSchemaOutput<typeof TrustSchema> = 'vouched-by-admin';
void _unknownReceived;

const _receivedIsString: string = received;
void _receivedIsString;

// @ts-expect-error a client may receive a value it does not know, so it cannot treat one as closed.
const _receivedAsClosed: Trust = received;
void _receivedAsClosed;

const _knownSent: InferSchemaInput<typeof TrustSchema> = 'verified-domain';
void _knownSent;

// @ts-expect-error the server may send only the values it declares.
const _typoSent: InferSchemaInput<typeof TrustSchema> = 'verifed-domain';
void _typoSent;

const Notification = z.object({
  actors: z.array(z.object({ kind: responseEnum(['person', 'agent']) })),
  invitedBy: z.object({ kind: responseEnum(['person', 'agent']) }).nullable(),
  trust: TrustSchema.optional(),
  previousTrust: TrustSchema.nullable(),
});

declare const notification: InferSchemaOutput<typeof Notification>;

const _unknownNested: InferSchemaOutput<typeof Notification> = {
  actors: [{ kind: 'service' }],
  invitedBy: { kind: 'service' },
  trust: 'vouched-by-admin',
  previousTrust: 'vouched-by-admin',
};
void _unknownNested;

// @ts-expect-error a value read from an array of objects is open too.
const _actorKindAsClosed: ('person' | 'agent')[] = notification.actors.map((actor) => actor.kind);
void _actorKindAsClosed;

// @ts-expect-error an optional open value is open when present.
const _optionalAsClosed: Trust | undefined = notification.trust;
void _optionalAsClosed;

// @ts-expect-error a nullable open value is open when present.
const _nullableAsClosed: Trust | null = notification.previousTrust;
void _nullableAsClosed;

const _knownNestedSent: InferSchemaInput<typeof Notification> = {
  actors: [{ kind: 'agent' }],
  invitedBy: null,
  previousTrust: null,
};
void _knownNestedSent;

const _typoInArraySent: InferSchemaInput<typeof Notification> = {
  // @ts-expect-error the server may send only declared values inside an array of objects.
  actors: [{ kind: 'agnet' }],
  invitedBy: null,
  previousTrust: null,
};
void _typoInArraySent;

const _typoInOptionalSent: InferSchemaInput<typeof Notification> = {
  actors: [],
  invitedBy: null,
  // @ts-expect-error the server may send only declared values through an optional field.
  trust: 'unverifed',
  previousTrust: null,
};
void _typoInOptionalSent;

const _typoInNullableSent: InferSchemaInput<typeof Notification> = {
  actors: [],
  invitedBy: null,
  // @ts-expect-error the server may send only declared values through a nullable field.
  previousTrust: 'unverifed',
};
void _typoInNullableSent;

type AppSessionResult = Extract<
  PublicApiHandlerOutputs['me']['sessions']['list']['items'][number],
  { kind: 'app' }
>;
type AppSessionOutput = Extract<
  PublicApiOutputs['me']['sessions']['list']['items'][number],
  { kind: 'app' }
>;

const _unknownTrustReceived: AppSessionOutput['trust'] = 'vouched-by-admin';
void _unknownTrustReceived;

// @ts-expect-error the server lists a session's trust only as a declared value.
const _typoTrustSent: AppSessionResult['trust'] = 'unverifed';
void _typoTrustSent;

type ThemeReadingResult = NonNullable<
  PublicApiHandlerOutputs['me']['settings']['get']['settings']['appearance.theme']
>;
type ThemeReadingOutput = NonNullable<
  PublicApiOutputs['me']['settings']['get']['settings']['appearance.theme']
>;

const _unknownThemeReceived: ThemeReadingOutput['value'] = 'sepia';
void _unknownThemeReceived;

// @ts-expect-error the server answers a setting only with a value the setting declares.
const _typoThemeSent: ThemeReadingResult['value'] = 'drak';
void _typoThemeSent;

type LinkMarksResult = NonNullable<
  PublicApiHandlerOutputs['brains']['settings']['get']['settings']['validation.links']
>;
type LinkMarksOutput = NonNullable<
  PublicApiOutputs['brains']['settings']['get']['settings']['validation.links']
>;

const _unknownLinkMarksReceived: LinkMarksOutput['value'] = 'errors-only';
void _unknownLinkMarksReceived;

// @ts-expect-error the server answers broken link marks only with off or on.
const _retiredLinkMarksSent: LinkMarksResult['value'] = 'warning';
void _retiredLinkMarksSent;

type SnapshotResult = PublicApiHandlerOutputs['brains']['site']['snapshots']['get'];
type SnapshotOutput = PublicApiOutputs['brains']['site']['snapshots']['get'];

const _unknownSnapshotStateReceived: SnapshotOutput['status'] = 'paused';
void _unknownSnapshotStateReceived;

// @ts-expect-error the server answers a snapshot only with a declared state.
const _typoSnapshotStateSent: SnapshotResult['status'] = 'lvie';
void _typoSnapshotStateSent;

type ReimportResult = PublicApiHandlerOutputs['brains']['skills']['reimport'];
type ReimportOutput = PublicApiOutputs['brains']['skills']['reimport'];

const _unknownReimportWarningReceived: NonNullable<ReimportOutput['warnings']>[number]['code'] =
  'skill_icon_missing';
void _unknownReimportWarningReceived;

// @ts-expect-error the server answers a reimport only with declared warning codes.
const _typoReimportWarningSent: NonNullable<ReimportResult['warnings']>[number]['code'] =
  'skill_body_too_lng';
void _typoReimportWarningSent;

const _answersEveryStoredMode = defineSetting({
  name: 'x.mode',
  per: ['device'],
  schema: z.enum(['a', 'b']),
  answer: (meta) => responseEnum(['a', 'b'], meta),
  default: 'a',
  description: 'x',
});
void _answersEveryStoredMode;

const _answersOnlyTrue = defineSetting({
  name: 'x.narrow',
  per: ['device'],
  schema: z.boolean(),
  // @ts-expect-error a setting's answer must read every value the setting stores.
  answer: (meta) => z.literal(true).meta(meta),
  default: false,
  description: 'x',
});
void _answersOnlyTrue;

const ClosedTrustSchema = closedResponseEnum(['first-party', 'verified-domain', 'unverified']);

declare const closedReceived: InferSchemaOutput<typeof ClosedTrustSchema>;

const _closedAsKnown: Trust = closedReceived;
void _closedAsKnown;

// @ts-expect-error a closed value list admits only the values it declares.
const _closedUnknown: InferSchemaOutput<typeof ClosedTrustSchema> = 'vouched-by-admin';
void _closedUnknown;

const SharedTrustSchema = z.enum(['first-party', 'verified-domain', 'unverified']);

const _markedKeepsItsType: typeof SharedTrustSchema = closedResponseEnum(SharedTrustSchema);
void _markedKeepsItsType;
