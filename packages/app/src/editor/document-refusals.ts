export class DocumentNotFoundError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`Document not found: "${docName}"`);
    this.name = 'DocumentNotFoundError';
    this.docName = docName;
  }
}

export class SyncPageOpenError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`The server couldn't open "${docName}".`);
    this.name = 'SyncPageOpenError';
    this.docName = docName;
  }
}

export class SyncCapacityError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`Project capacity reached while opening "${docName}"`);
    this.name = 'SyncCapacityError';
    this.docName = docName;
  }
}

export class SyncPageSizeError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`Document "${docName}" exceeds the cloud page-open limit`);
    this.name = 'SyncPageSizeError';
    this.docName = docName;
  }
}

export class SyncNotTextError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`File "${docName}" holds bytes that are not text`);
    this.name = 'SyncNotTextError';
    this.docName = docName;
  }
}

export class ClientOutdatedError extends Error {
  readonly docName: string;
  constructor(docName: string) {
    super(`This editor is too old to open "${docName}"`);
    this.name = 'ClientOutdatedError';
    this.docName = docName;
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
