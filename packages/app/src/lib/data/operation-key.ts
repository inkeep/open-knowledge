import { createRouterUtils } from '@orpc/tanstack-query';
import type { QueryKey } from '@tanstack/react-query';

export function operationQueryKey(
  path: readonly string[],
  input: unknown,
  prefix?: string,
): QueryKey {
  return createRouterUtils({}, { path: [...path], prefix }).key({ type: 'query', input });
}
