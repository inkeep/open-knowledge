export interface Capability {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

export type Capabilities<Action extends string> = { readonly [A in Action]: Capability };

export class MalformedCapabilitiesError extends Error {
  readonly action: string;
  readonly problem = 'inconsistent';

  constructor(action: string) {
    super(`The reply's capability ${action} is allowed with reasons, or refused without any`);
    this.name = 'MalformedCapabilitiesError';
    this.action = action;
  }
}

export function readCapabilities<const Action extends string>(
  actions: readonly Action[],
  capabilities: Capabilities<Action>,
): Capabilities<Action> {
  for (const action of actions) {
    const entry = capabilities[action];
    if (entry.allowed !== (entry.reasons.length === 0))
      throw new MalformedCapabilitiesError(action);
  }
  return Object.fromEntries(
    actions.map((action) => [action, capabilities[action]]),
  ) as Capabilities<Action>;
}

export function can<Action extends string>(
  capabilities: Capabilities<Action>,
  action: NoInfer<Action>,
): boolean {
  return capabilities[action].allowed;
}

export function whyNot<Action extends string>(
  capabilities: Capabilities<Action>,
  action: NoInfer<Action>,
): readonly string[] {
  return capabilities[action].reasons;
}
