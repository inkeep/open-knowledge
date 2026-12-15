class DerivedDocumentIndexClosedError extends Error {
  constructor() {
    super('Derived document index is closed');
    this.name = 'DerivedDocumentIndexClosedError';
  }
}

export function isDerivedDocumentIndexClosedError(err: unknown): boolean {
  return err instanceof DerivedDocumentIndexClosedError;
}

class LocalTargetIndexNotReadyError extends Error {
  constructor() {
    super('Local-target index is not ready');
    this.name = 'LocalTargetIndexNotReadyError';
  }
}

export function isLocalTargetIndexNotReadyError(err: unknown): boolean {
  return err instanceof LocalTargetIndexNotReadyError;
}
