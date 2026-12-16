import { onTestFinished } from 'vitest';
import type { ManagedRuntimeKind } from './managed-runtime.ts';
import { runtimePins } from './runtime-pins.ts';

export function pinRuntimeFixture(kind: ManagedRuntimeKind, sha256: string): void {
  const target = `${process.platform}-${process.arch}`;
  const match = Object.entries(runtimePins[kind].targets).find(([key]) => key === target);
  if (!match) throw new Error(`No ${kind} fixture target for ${target}`);
  const [, pin] = match;
  const original = pin.sha256;
  onTestFinished(() => {
    pin.sha256 = original;
  });
  pin.sha256 = sha256;
}
