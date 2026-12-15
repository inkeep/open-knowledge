export interface Hint<Text extends string> {
  readonly '~hint'?: Text;
}

export interface Fact<Name extends string = string, Value = unknown> {
  readonly name: Name;
  readonly '~value'?: Value;
}

export function factOf<Value>(): { readonly '~value'?: Value } {
  return {};
}

export function defineFacts<
  const Specs extends Readonly<Record<string, { readonly '~value'?: unknown }>>,
>(
  specs: Specs,
): {
  readonly [Name in keyof Specs & string]: Fact<
    Name,
    Specs[Name] extends { readonly '~value'?: infer Value } ? Value : never
  >;
} {
  return Object.fromEntries(Object.keys(specs).map((name) => [name, { name }])) as never;
}

export type FactValue<F> = F extends Fact<string, infer Value> ? Value : never;

export type FactsOf<Needs extends readonly Fact[]> = {
  readonly [Need in Needs[number] as Need['name']]: FactValue<Need>;
};
