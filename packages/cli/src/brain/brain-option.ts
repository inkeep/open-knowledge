import { BRAIN_SELECTOR } from '@inkeep/openknowledge-server/brain-forwarding';
import type { Command } from 'commander';

export function addBrainOption(command: Command, description: string): Command {
  return command.option(`--${BRAIN_SELECTOR} <selector>`, description);
}

export function brainOptionValue(command: Command): string | undefined {
  const current: unknown = command.getOptionValue(BRAIN_SELECTOR);
  return typeof current === 'string' ? current : undefined;
}

export function inheritedBrainOptionValue(command: Command): string | undefined {
  for (let current: Command | null = command; current !== null; current = current.parent) {
    const selected = brainOptionValue(current);
    if (selected !== undefined) return selected;
  }
  return undefined;
}
