function configuredInteger(name: string, value: string | undefined, fallback: number, min: number) {
  const parsed = Number(value ?? fallback);
  if (value?.trim() === '' || !Number.isSafeInteger(parsed) || parsed < min)
    throw new Error(`${name} must be a safe integer greater than or equal to ${min}`);
  return parsed;
}

export function overlapConfig(env: Readonly<Record<string, string | undefined>>) {
  return {
    runs: configuredInteger('EXEC_OVERLAP_RUNS', env.EXEC_OVERLAP_RUNS, 3, 1),
    seed: configuredInteger('EXEC_OVERLAP_SEED', env.EXEC_OVERLAP_SEED, 9557, 0),
  };
}
