export function asCli(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  if (!headers.has('openknowledge-connection-type'))
    headers.set('openknowledge-connection-type', 'cli');
  return { ...init, headers };
}
