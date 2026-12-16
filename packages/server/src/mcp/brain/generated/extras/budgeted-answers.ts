import { Buffer } from 'node:buffer';
import {
  RegistryDiscoverSchema,
  RegistrySkillListingSchema,
} from '@inkeep/openknowledge-core/skills-catalog/schema';
import { z } from 'zod';
import { clampText, fitToByteBudget, RESPONSE_BYTE_BUDGET } from '../../shared/budget.ts';

type Answer = Record<string, unknown>;

interface BudgetedAnswer {
  readonly output: z.ZodType;
  readonly fit: (answer: Answer) => Answer;
}

const REGISTRY_DESCRIPTION_MAX_BYTES = 1024;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function clampDescription(description: string | null): string | null {
  return description === null ? null : clampText(description, REGISTRY_DESCRIPTION_MAX_BYTES);
}

function clampJsonText(text: string, maxJsonBytes: number): string {
  if (jsonBytes(text) <= maxJsonBytes) return text;
  const head = clampText(text, Math.max(0, maxJsonBytes));
  let low = 0;
  let high = Buffer.byteLength(head, 'utf8');
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(clampText(head, mid)) <= maxJsonBytes) low = mid;
    else high = mid - 1;
  }
  return clampText(head, low);
}

function fitSkill(answer: Answer): Answer {
  const { files, ...parsed } = RegistrySkillListingSchema.parse(answer);
  const labels = {
    ...parsed,
    title: clampText(parsed.title, REGISTRY_DESCRIPTION_MAX_BYTES),
    description: clampDescription(parsed.description),
  };
  if (files === undefined) return labels;
  const [skillMd, ...others] = files;
  const frame = jsonBytes({
    ...labels,
    truncated: true,
    files: [{ path: skillMd?.path ?? '', text: '' }],
    omittedFileCount: others.length,
  });
  const room = RESPONSE_BYTE_BUDGET - frame + jsonBytes('');
  const whole = skillMd?.text ?? '';
  const text = clampJsonText(whole, room);
  const { kept, omitted } = fitToByteBudget(others, room - jsonBytes(text));
  return {
    ...labels,
    ...(text === whole ? {} : { truncated: true }),
    files: [...(skillMd === undefined ? [] : [{ ...skillMd, text }]), ...kept],
    ...(omitted > 0 ? { omittedFileCount: omitted } : {}),
  };
}

function fitDiscover(answer: Answer): Answer {
  const { items, ...rest } = RegistryDiscoverSchema.parse(answer);
  const bounded = items.map((skill) => ({
    ...skill,
    description: clampDescription(skill.description),
  }));
  const frame = jsonBytes({ ...rest, items: [], omittedResultCount: items.length });
  const { kept, omitted } = fitToByteBudget(bounded, RESPONSE_BYTE_BUDGET - frame);
  return { ...rest, items: [...kept], ...(omitted > 0 ? { omittedResultCount: omitted } : {}) };
}

export const BUDGETED_ANSWERS: Readonly<Partial<Record<string, BudgetedAnswer>>> = {
  'skillRegistry.get': {
    output: RegistrySkillListingSchema.extend({
      truncated: z.literal(true).optional().meta({
        description:
          'The `SKILL.md` text stops at the response byte budget, so no other file fits.',
      }),
      omittedFileCount: z.number().int().optional().meta({
        description:
          'How many of the last files in source order were left out of `files` to keep the response inside its byte budget.',
      }),
    }),
    fit: fitSkill,
  },
  'skillRegistry.discover': {
    output: RegistryDiscoverSchema.extend({
      omittedResultCount: z.number().int().optional().meta({
        description:
          'How many of the last skills in source order were left out of `items` to keep the response inside its byte budget.',
      }),
    }),
    fit: fitDiscover,
  },
};
