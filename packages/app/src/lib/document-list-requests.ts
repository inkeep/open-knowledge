let started = 0;

export function startDocumentListRequest(): number {
  started += 1;
  return started;
}

export function latestDocumentListRequest(): number {
  return started;
}
