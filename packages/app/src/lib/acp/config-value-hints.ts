import type { SessionConfigOption } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';

type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>;

interface SelectEntry {
  value: string;
  name: string;
  description?: string | null;
}

function flattenEntries(option: SelectConfigOption): SelectEntry[] {
  const flat: SelectEntry[] = [];
  for (const entry of option.options) {
    if ('value' in entry) flat.push(entry);
    else flat.push(...entry.options);
  }
  return flat;
}

const MODEL_ID = /^[\w.:/@[\]-]*\d[\w.:/@[\]-]*$/;

function familyWord(label: string): string {
  return label.trim().toLowerCase().replace(/\s.*$/s, '');
}

function modelNamedByDescription(description: string, others: SelectEntry[]): string | null {
  const separator = description.indexOf(' · ');
  const lead = separator === -1 ? description : description.slice(0, separator);
  const current = /\(currently (.+)\)$/.exec(lead)?.[1];
  if (current !== undefined) return current;
  if (separator !== -1 || lead.includes(',')) return null;
  if (MODEL_ID.test(lead)) return lead;
  const family = familyWord(lead);
  return others.some((entry) => familyWord(entry.name) === family) ? lead : null;
}

export function resolveDefaultOptionLabel(
  agentId: string,
  option: SelectConfigOption,
): string | null {
  const model = resolveDefaultModelName(agentId, option);
  return model === null ? null : t`${model} · default`;
}

export function resolveDefaultModelName(
  agentId: string,
  option: SelectConfigOption,
): string | null {
  const entries = flattenEntries(option);
  const current = entries.find((entry) => entry.value === option.currentValue);
  if (current === undefined || current.value !== 'default' || !current.description) return null;
  const sibling = entries.find(
    (entry) => entry.value !== current.value && entry.description === current.description,
  );
  return (
    sibling?.name ??
    (agentId === 'claude-acp' && option.id === 'model'
      ? modelNamedByDescription(
          current.description,
          entries.filter((entry) => entry !== current),
        )
      : null)
  );
}

export function meansAgentDefault(agentId: string, optionId: string, valueId: string): boolean {
  return agentId === 'claude-acp' && optionId === 'effort' && valueId === 'default';
}

export function withoutAgentDefaults(
  agentId: string,
  values: Readonly<Record<string, string | boolean>>,
): Record<string, string | boolean> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([optionId, value]) =>
        typeof value !== 'string' || !meansAgentDefault(agentId, optionId, value),
    ),
  );
}

export function configValueHint(agentId: string, optionId: string, valueId: string): string | null {
  if (meansAgentDefault(agentId, optionId, valueId)) {
    return t`Model's default effort`;
  }
  if (agentId === 'codex-acp' && optionId === 'collaboration_mode' && valueId === 'default') {
    return t`Work directly, no plan step`;
  }
  return null;
}
