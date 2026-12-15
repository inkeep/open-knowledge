import type { BrainAuthorizationRefusalReason } from './brain-content-schemas.ts';
import type { BrainActionPermission } from './brain-permissions.ts';
import type { KnownActionRefusalReason } from './capabilities.ts';

export type BrainActionCurrency = Exclude<BrainAuthorizationRefusalReason, 'permission'>;

export class BrainActionDeniedError extends Error {
  readonly permission?: BrainActionPermission;

  readonly reasons?: readonly KnownActionRefusalReason[];

  readonly reason: BrainAuthorizationRefusalReason;

  constructor(
    reason: BrainAuthorizationRefusalReason,
    options?: ErrorOptions & {
      permission?: BrainActionPermission;
      reasons?: readonly KnownActionRefusalReason[];
    },
  ) {
    super('Current project authorization is required for this action', options);
    this.name = 'ProjectActionDeniedError';
    this.reason = reason;
    this.permission = options?.permission;
    this.reasons =
      options?.reasons === undefined || options.reasons.length === 0 ? undefined : options.reasons;
  }
}

export class GrantedDocumentActionDeniedError extends BrainActionDeniedError {
  constructor(reason: 'stale', options?: ErrorOptions & { permission?: BrainActionPermission }) {
    super(reason, options);
    this.name = 'GrantedDocumentActionDeniedError';
  }
}
