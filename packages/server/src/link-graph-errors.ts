import type { LinkIndexUnavailable } from '@inkeep/openknowledge-core/public-api';

export class LinkIndexUnavailableError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LinkIndexUnavailableError';
    this.retryable = retryable;
  }
}

export class LinkIndexBuildingError extends LinkIndexUnavailableError {
  readonly building: LinkIndexUnavailable;

  constructor(retryAfterSeconds: number) {
    super('Link index is building', true);
    this.name = 'LinkIndexBuildingError';
    this.building = { reason: 'index_building', retryAfterSeconds };
  }
}

export class InvalidLinkQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidLinkQueryError';
  }
}

export class LinkListChangedError extends Error {
  constructor() {
    super(
      'The entry this cursor continues after is gone and its name is too long to carry in the cursor. List again from the first page.',
    );
    this.name = 'LinkListChangedError';
  }
}
