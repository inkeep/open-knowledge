interface ListedStatus {
  readonly status: string;
}

export function isReopeningBrain(brain: ListedStatus): boolean {
  return brain.status === 'reopening';
}

export function withoutReopeningBrains<Brain extends ListedStatus>(
  listed: readonly Brain[],
): { readonly items: Brain[]; readonly reopening: boolean } {
  return {
    items: listed.filter((brain) => !isReopeningBrain(brain)),
    reopening: listed.some(isReopeningBrain),
  };
}
