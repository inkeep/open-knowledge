export const POLLUTING_INPUT_MESSAGE = 'Request blocked by prototype pollution protection.';

function isRecord(value: object): value is Record<string, unknown> {
  const prototype: object | null = Object.getPrototypeOf(value);
  return (
    prototype === null || prototype === Object.prototype || !Reflect.get(prototype, 'constructor')
  );
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' || typeof value === 'function') && value !== null;
}

export function carriesPollutingKey(input: unknown): boolean {
  const visited = new WeakSet<object>();
  const pending: unknown[] = [input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value) || value instanceof Map || value instanceof Set) {
      for (const item of value) pending.push(item);
      continue;
    }
    if (!isRecord(value)) continue;
    if (Object.hasOwn(value, '__proto__')) return true;
    if (
      Object.hasOwn(value, 'constructor') &&
      isObjectLike(value.constructor) &&
      Object.hasOwn(value.constructor, 'prototype')
    )
      return true;
    for (const key of Object.keys(value)) pending.push(value[key]);
  }
  return false;
}
