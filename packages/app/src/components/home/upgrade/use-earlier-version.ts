import { RETIRED_CONFIG_DIR } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { MIGRATION_GUIDE_URL } from './EarlierVersionNotice';

const EARLIER_VERSION_HOME_FOLDERS = [
  RETIRED_CONFIG_DIR,
  `${RETIRED_CONFIG_DIR}-beta`,
  `${RETIRED_CONFIG_DIR}-cloud`,
] as const;

const dismissedItem = localItem('home-earlier-version-dismissed-v1', {
  per: 'app',
  because: 'earlier-version data lives on this computer, not in an account',
});

export async function hasEarlierVersionContent(): Promise<boolean> {
  const desktop = window.okDesktop;
  const home = desktop?.config.homeDirectory;
  if (desktop === undefined || home == null || home === '') return false;
  const separator = desktop.platform === 'win32' ? '\\' : '/';
  const states = await Promise.all(
    EARLIER_VERSION_HOME_FOLDERS.map((folder) =>
      desktop.fs.folderState(`${home}${separator}${folder}`),
    ),
  );
  return states.includes('exists-nonempty');
}

export function useEarlierVersionContent(): boolean | 'checking' {
  const desktop = window.okDesktop !== undefined;
  const found = useQuery({
    queryKey: [DEVICE_ROOT, 'earlier-version-content'],
    queryFn: hasEarlierVersionContent,
    networkMode: 'always',
    staleTime: Number.POSITIVE_INFINITY,
    enabled: desktop,
  });
  if (desktop && found.status === 'pending') return 'checking';
  return found.data === true;
}

export function useHasEarlierVersionContent(): boolean {
  return useEarlierVersionContent() === true;
}

export function useMigrationPrompt(): string {
  const { t } = useLingui();
  const guide = `${MIGRATION_GUIDE_URL}.md`;
  const cli = okCliCommandName();
  return t`Help me migrate from my earlier OpenKnowledge. Read the whole upgrade guide, which is Markdown: ${guide} Run the migration with the \`${cli}\` command, not an OpenKnowledge MCP server. Do every step you can yourself. Ask me only to approve your plan, to sign in, to run a step only the app can do, or before deleting, uploading or overwriting anything the plan didn't cover.`;
}

export function useEarlierVersion(): {
  readonly shown: boolean;
  readonly dismiss: () => void;
  readonly prefill: string | undefined;
} {
  const found = useHasEarlierVersionContent();
  const prompt = useMigrationPrompt();
  const [dismissed, setDismissed] = useState(() => dismissedItem.read() === '1');
  const shown = found && !dismissed;
  return {
    shown,
    prefill: shown ? prompt : undefined,
    dismiss: () => {
      dismissedItem.write('1');
      setDismissed(true);
    },
  };
}
