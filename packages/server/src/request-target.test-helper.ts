import { type OutgoingHttpHeaders, request } from 'node:http';

export function requestTargetStatus(
  base: string,
  path: string,
  headers?: OutgoingHttpHeaders,
): Promise<number | undefined> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, headers, agent: false }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.setTimeout(5_000, () => req.destroy(new Error('HTTP response timed out')));
    req.end();
  });
}
