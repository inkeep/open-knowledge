import type { BrainActionAuthority, DocumentActionAccess } from './brain-action-authority.ts';
import type { BrainApplicationOptions } from './brain-application.ts';
import type {
  BrainEditingDependencies,
  BrainEditKind,
  BrainEditRequest,
  BrainResidentCapacity,
} from './brain-editing.ts';

const enabled: BrainResidentCapacity = {
  loadingCharge: async () => undefined,
  reserve: () => () => undefined,
  reclaimUntil: async (satisfied) => satisfied(),
  refuseVersionRestore: () => undefined,
};
const capacityEnabled: Pick<BrainApplicationOptions, 'residentCapacity'> = {
  residentCapacity: enabled,
};
const capacityDisabled: Pick<BrainEditingDependencies, 'residentCapacity'> = {
  residentCapacity: undefined,
};
void capacityEnabled;
void capacityDisabled;

// @ts-expect-error Capacity-enabled writers require reclamation with reservation
const reservationOnly: BrainResidentCapacity = {
  loadingCharge: async () => undefined,
  reserve: () => undefined,
  refuseVersionRestore: () => undefined,
};
// @ts-expect-error Capacity-enabled writers require reservation with reclamation
const reclamationOnly: BrainResidentCapacity = {
  loadingCharge: async () => undefined,
  reclaimUntil: async () => true,
  refuseVersionRestore: () => undefined,
};
// @ts-expect-error Capacity-enabled writers must provide a page's loading charge
const unchargedReservation: BrainResidentCapacity = {
  reserve: () => undefined,
  reclaimUntil: async () => true,
  refuseVersionRestore: () => undefined,
};
// @ts-expect-error Capacity-disabled writers must explicitly select undefined
const implicitDisabled: Pick<BrainEditingDependencies, 'residentCapacity'> = {};
// @ts-expect-error Capacity-disabled writers must explicitly select undefined
const implicitApplicationDisabled: Pick<BrainApplicationOptions, 'residentCapacity'> = {};
void reservationOnly;
void reclamationOnly;
void unchargedReservation;
void implicitDisabled;
void implicitApplicationDisabled;

const documentRequestAccess: DocumentActionAccess = {
  assertRequestCurrent: async () => {},
  requireDocument: async (documentId) => ({ documentId, assertCurrent() {} }),
};
// @ts-expect-error Request-wide async checks cannot be used as acquired mutation authority.
const invalidDocumentAuthority: BrainActionAuthority = documentRequestAccess;
void invalidDocumentAuthority;

declare const common: Omit<
  BrainEditRequest<'agent-patch'>,
  'kind' | 'diskIntake' | 'wholeFileWrite'
>;
declare const anyKind: BrainEditKind;
declare function acceptRequest(request: BrainEditRequest): void;

acceptRequest({ ...common, kind: 'agent-write-md', wholeFileWrite: true, diskIntake: 'at-save' });
acceptRequest({ ...common, kind: 'agent-patch', diskIntake: 'at-save' });
acceptRequest({ ...common, kind: anyKind });

// @ts-expect-error Only an agent-write-md request can be a whole-file write
acceptRequest({ ...common, kind: 'agent-patch', wholeFileWrite: true });

// @ts-expect-error Only an agent-write-md request can be a whole-file write
acceptRequest({ ...common, kind: 'frontmatter-patch', wholeFileWrite: true });

// @ts-expect-error A request whose kind is not known to be agent-write-md cannot be a whole-file write
acceptRequest({ ...common, kind: anyKind, wholeFileWrite: true });

// @ts-expect-error Taking the file in before the write is what leaving diskIntake out means
acceptRequest({ ...common, kind: 'agent-write-md', diskIntake: 'before-write' });
