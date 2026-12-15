const CREATE_TOP_LEVEL_FILE_EVENT = 'openknowledge:create-top-level-file';

export interface CreateFileRequest {
  initialDir?: string;
  kind?: 'file' | 'folder';
}

export function emitCreateTopLevelFile(detail: CreateFileRequest = {}): void {
  window.dispatchEvent(new CustomEvent<CreateFileRequest>(CREATE_TOP_LEVEL_FILE_EVENT, { detail }));
}

export function subscribeToCreateTopLevelFile(
  onRequest: (request: CreateFileRequest) => void,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<CreateFileRequest | undefined>).detail;
    onRequest(detail ?? {});
  };
  window.addEventListener(CREATE_TOP_LEVEL_FILE_EVENT, listener);
  return () => window.removeEventListener(CREATE_TOP_LEVEL_FILE_EVENT, listener);
}

const CREATE_UNTITLED_FILE_EVENT = 'openknowledge:create-untitled-file';

export interface CreateUntitledFileRequest {
  readonly paneId: string;
}

export function emitCreateUntitledFile(detail: CreateUntitledFileRequest): void {
  window.dispatchEvent(
    new CustomEvent<CreateUntitledFileRequest>(CREATE_UNTITLED_FILE_EVENT, { detail }),
  );
}

export function subscribeToCreateUntitledFile(
  onRequest: (request: CreateUntitledFileRequest) => void,
): () => void {
  const listener = (event: Event) => {
    onRequest((event as CustomEvent<CreateUntitledFileRequest>).detail);
  };
  window.addEventListener(CREATE_UNTITLED_FILE_EVENT, listener);
  return () => window.removeEventListener(CREATE_UNTITLED_FILE_EVENT, listener);
}
