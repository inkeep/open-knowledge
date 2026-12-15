type GcHost = { gc?: () => void };

export function gcAvailable(): boolean {
  return typeof (globalThis as GcHost).gc === 'function';
}

export function collectGarbage(): void {
  (globalThis as GcHost).gc?.();
}
