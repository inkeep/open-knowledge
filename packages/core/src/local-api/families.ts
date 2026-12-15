export function mergeOperationFamilies<A extends object, B extends object>(
  first: A,
  second: B & { readonly [K in keyof A & keyof B]: never },
): A & B {
  const repeated = Object.keys(second).filter((key) => Object.hasOwn(first, key));
  if (repeated.length > 0)
    throw new Error(`Operations defined in both families: ${repeated.join(', ')}.`);
  return { ...first, ...second };
}
