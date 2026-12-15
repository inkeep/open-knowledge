import { screen, type waitForOptions } from '@testing-library/react';

export function findOpenedBrain(
  brain: {
    readonly name: string;
    readonly alias: string;
  },
  options?: waitForOptions,
): Promise<HTMLElement> {
  return screen.findByRole(
    'heading',
    {
      level: 1,
      name: (heading) => heading === brain.name || heading === brain.alias,
    },
    options,
  );
}
