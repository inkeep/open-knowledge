export function propertyAddress(key: string, path: readonly (string | number)[]): string {
  let out = key;
  for (const step of path) out += typeof step === 'number' ? `[${step}]` : `.${step}`;
  return out;
}
