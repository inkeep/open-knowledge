/**
 * The subscription lives in a `useEffect` so React tears it down on unmount and when an enclosing
 * `<Activity>` flips to hidden — a Y.js observer attached off the effect lifecycle (a ref, a module
 * singleton) would keep processing remote updates for every hidden document (precedent #activity-suspense-use-promise(bounded-activity-mounts)).
 */

import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  bindFrontmatterDoc,
  type FrontmatterSnapshot,
  readFrontmatterSnapshot,
} from '@inkeep/openknowledge-core/bridge';
import { useEffect, useState } from 'react';
import { registerBrainScopeReset } from './brain-scope';

interface FlagReading {
  provider: HocuspocusProvider | null;
  key: string;
  enabled: boolean;
}

let lastParsed = new WeakMap<HocuspocusProvider, Map<string, boolean>>();

registerBrainScopeReset(() => {
  lastParsed = new WeakMap();
});

function readFlag(
  provider: HocuspocusProvider,
  key: string,
  snapshot: FrontmatterSnapshot,
): boolean {
  const fields = lastParsed.get(provider);
  if (snapshot.parseError !== undefined || snapshot.unclosedFence) return fields?.get(key) ?? false;
  const enabled = snapshot.map[key] === true;
  if (fields) fields.set(key, enabled);
  else lastParsed.set(provider, new Map([[key, enabled]]));
  return enabled;
}

function currentReading(provider: HocuspocusProvider | null, key: string): FlagReading {
  if (provider === null) return { provider, key, enabled: false };
  const snapshot = readFrontmatterSnapshot(provider.document.getText('source').toString());
  return { provider, key, enabled: readFlag(provider, key, snapshot) };
}

export function useBooleanFrontmatterField(
  provider: HocuspocusProvider | null,
  key: string,
  active = true,
): boolean {
  const field = active ? provider : null;
  const [reading, setReading] = useState<FlagReading>(() => currentReading(field, key));
  let current = reading;
  if (reading.provider !== field || reading.key !== key) {
    current = currentReading(field, key);
    setReading(current);
  }

  useEffect(() => {
    if (field === null) return;
    const binding = bindFrontmatterDoc(field);
    const apply = (snapshot: FrontmatterSnapshot) => {
      const enabled = readFlag(field, key, snapshot);
      setReading((previous) =>
        previous.provider === field && previous.key === key && previous.enabled === enabled
          ? previous
          : { provider: field, key, enabled },
      );
    };
    apply(binding.current());
    const unsub = binding.subscribe(apply);
    return () => {
      unsub();
      binding.dispose();
    };
  }, [field, key]);

  return current.enabled;
}
