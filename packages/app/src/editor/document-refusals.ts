export class DocumentNotFoundError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`Document not found: "${documentPath}"`);
    this.name = 'DocumentNotFoundError';
    this.documentPath = documentPath;
  }
}

export class SyncPageOpenError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`The server couldn't open "${documentPath}".`);
    this.name = 'SyncPageOpenError';
    this.documentPath = documentPath;
  }
}

export class SyncCapacityError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`Brain capacity reached while opening "${documentPath}"`);
    this.name = 'SyncCapacityError';
    this.documentPath = documentPath;
  }
}

export class SyncPageSizeError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`Document "${documentPath}" exceeds the cloud page-open limit`);
    this.name = 'SyncPageSizeError';
    this.documentPath = documentPath;
  }
}

export class SyncNotTextError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`File "${documentPath}" holds bytes that are not text`);
    this.name = 'SyncNotTextError';
    this.documentPath = documentPath;
  }
}

export class ClientOutdatedError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`This editor is too old to open "${documentPath}"`);
    this.name = 'ClientOutdatedError';
    this.documentPath = documentPath;
  }
}

export function isExpectedDocumentRefusal(error: unknown): boolean {
  return (
    error instanceof DocumentNotFoundError ||
    error instanceof SyncPageSizeError ||
    error instanceof SyncCapacityError ||
    error instanceof SyncNotTextError ||
    error instanceof ClientOutdatedError
  );
}
