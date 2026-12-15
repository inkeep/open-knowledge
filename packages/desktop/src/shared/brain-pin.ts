import { BRAIN_PIN_ENV_NAMES, type TerminalLaunchCommand } from '@inkeep/openknowledge-core';

export type BrainPinEnvName = (typeof BRAIN_PIN_ENV_NAMES)[number];

export type BrainPin = Readonly<Partial<Record<BrainPinEnvName, string>>>;

const PIN_NAMES: ReadonlySet<string> = new Set(BRAIN_PIN_ENV_NAMES);
const NUL = String.fromCharCode(0);

function namesBrainPin(name: string): boolean {
  return PIN_NAMES.has(name.toUpperCase());
}

export function isBrainPin(value: unknown): value is BrainPin {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.entries(value).every(
      ([name, pinned]) =>
        PIN_NAMES.has(name) && typeof pinned === 'string' && !pinned.includes(NUL),
    )
  );
}

export function withBrainPin(
  env: Readonly<Record<string, string>>,
  pin: BrainPin,
): Record<string, string> {
  const pinned = Object.fromEntries(Object.entries(env).filter(([name]) => !namesBrainPin(name)));
  return Object.assign(pinned, pin);
}

export function launchWithoutBrainPin<Launch extends string | TerminalLaunchCommand | undefined>(
  launch: Launch,
): Launch {
  if (typeof launch !== 'object' || launch.env === undefined) return launch;
  const names = Object.keys(launch.env);
  if (!names.some(namesBrainPin)) return launch;
  return {
    ...launch,
    env: Object.fromEntries(Object.entries(launch.env).filter(([name]) => !namesBrainPin(name))),
  };
}
