import type { IncomingMessage } from 'node:http';
import { errnoCodeOf } from '../fs-errno.ts';

export function parseQuery(req: IncomingMessage): URLSearchParams {
  return new URL(req.url ?? '', 'http://localhost').searchParams;
}

export const errnoCode = errnoCodeOf;
