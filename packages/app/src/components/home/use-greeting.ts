import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { renderEntityName } from '@/components/entity-name';
import { renderLocalizedMessage } from '@/lib/render-localized-message';

function firstName(name: string): string | null {
  return name.trim().split(/\s+/)[0] || null;
}

export function useGreeting(name: string) {
  const { t } = useLingui();
  const hour = new Date().getHours();
  const first = firstName(name);
  if (hour < 12)
    return first === null
      ? t`Good morning`
      : renderLocalizedMessage(msg({ message: 'Good morning, {first}' }), {
          first: renderEntityName(first),
        });
  if (hour < 18)
    return first === null
      ? t`Good afternoon`
      : renderLocalizedMessage(msg({ message: 'Good afternoon, {first}' }), {
          first: renderEntityName(first),
        });
  return first === null
    ? t`Good evening`
    : renderLocalizedMessage(msg({ message: 'Good evening, {first}' }), {
        first: renderEntityName(first),
      });
}
