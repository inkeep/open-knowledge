export interface PickerRules {
  readonly cooldownMs: number;
  readonly urgent: ReadonlySet<string>;
}

export function createLinePicker<Kind extends string>(
  rules: PickerRules,
  random: () => number = Math.random,
) {
  const bags = new Map<Kind, string[]>();
  let lastSpokeAt = Number.NEGATIVE_INFINITY;

  const refill = (kind: Kind, pool: readonly string[]): string[] => {
    const bag = [...pool];
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [bag[i], bag[j]] = [bag[j] as string, bag[i] as string];
    }
    bags.set(kind, bag);
    return bag;
  };

  return (kind: Kind, pool: readonly string[], now: number, chance = 1): string | null => {
    if (!rules.urgent.has(kind) && now - lastSpokeAt < rules.cooldownMs) return null;
    if (random() >= chance) return null;
    const bag = bags.get(kind);
    const line = (bag !== undefined && bag.length > 0 ? bag : refill(kind, pool)).pop();
    if (line === undefined) return null;
    lastSpokeAt = now;
    return line;
  };
}
