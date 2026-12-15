import { ControlError, type ControlHandler } from './control.ts';

export type RelayRequest = (kind: string, params: Record<string, unknown>) => Promise<unknown>;

export function serveMethodRelay(target: object, methods: readonly string[]): ControlHandler {
  const allowed = new Set(methods);
  return async (params) => {
    const method = params.method;
    if (typeof method !== 'string' || !allowed.has(method))
      throw new ControlError('unsupported', `Method ${String(method)} is not relayed.`);
    const args = Array.isArray(params.args) ? params.args : [];
    const fn = (target as Record<string, unknown>)[method];
    if (typeof fn !== 'function')
      throw new ControlError('unsupported', `${method} is unavailable.`);
    return { value: (await fn.apply(target, args)) ?? null };
  };
}

export function relayMethod(request: RelayRequest, kind: string) {
  return async (method: string, ...args: unknown[]): Promise<unknown> => {
    while (args.length > 0 && args.at(-1) === undefined) args.pop();
    const answer = (await request(kind, { method, args })) as { value?: unknown } | null;
    return answer?.value ?? null;
  };
}
