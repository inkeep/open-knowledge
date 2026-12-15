import { os } from '@orpc/server';
import type { LocalCallSemantics } from './local-call-semantics.ts';

export const withoutLocalCallSemantics: LocalCallSemantics = os
  .$context<{ request: Request }>()
  .errors({ BAD_REQUEST: {}, FORBIDDEN: {}, SERVICE_UNAVAILABLE: {} })
  .middleware(async ({ next }) => next());
