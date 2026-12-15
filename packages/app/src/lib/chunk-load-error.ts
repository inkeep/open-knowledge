const CHUNK_LOAD_FAILURE =
  /dynamically imported module|Importing a module script failed|is not a valid JavaScript MIME type|Unable to preload/i;

export function isChunkLoadMessage(message: string): boolean {
  return CHUNK_LOAD_FAILURE.test(message);
}

export function isChunkLoadError(error: unknown): boolean {
  return error instanceof Error && isChunkLoadMessage(error.message);
}
