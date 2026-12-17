import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { AtSign, FileText } from 'lucide-react';
import { type ReactNode, useState, useSyncExternalStore } from 'react';
import { pickedValueFilter } from '@/components/command-palette-filters';
import {
  createMentionSearchRetry,
  fetchDocsMentioning,
  MentionSearchStoppedError,
  MentionSearchWaitError,
  mentionPersonQuery,
  mentionSearchRetryDelay,
} from '@/components/command-palette-mention-search';
import type { BrainSearchEntry } from '@/components/command-palette-search';
import { UserText } from '@/components/UserText';
import { CommandEmpty, CommandGroup, CommandItem } from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { mentionPersonMatches } from '@/editor/mentions/mention-discovery';
import { brainDirectoryScope, subscribeBrainDirectoryScope } from '@/lib/brain-directory-scope';
import { cloudUnavailableOfflineCopy } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { queryClient } from '@/lib/data/query-client';
import { useResourceQuery } from '@/lib/data/resource';
import {
  candidatesWithWorkspaceAccess,
  mentionPeople,
  needsWorkspaceCandidates,
  workspaceMentionIds,
} from '@/lib/data/resources/mention-people';
import { hasDistinctPersonDetail } from '@/lib/person-detail';

export function CommandPaletteMentionResults({
  query,
  picked,
  inactive = false,
  onPickPerson,
  onOpenDoc,
}: {
  query: string;
  picked: CommentMentionCandidate | null;
  inactive?: boolean;
  onPickPerson: (person: CommentMentionCandidate) => void;
  onOpenDoc: (entry: BrainSearchEntry) => void;
}) {
  const { t } = useLingui();
  const people = useResourceQuery(mentionPeople, {});
  const needsWorkspace = needsWorkspaceCandidates(people.data);
  const workspace = useResourceQuery(workspaceMentionIds, { enabled: needsWorkspace });
  const candidates =
    people.data === undefined ? [] : candidatesWithWorkspaceAccess(people.data, workspace.data);
  const filter = picked === null ? null : pickedValueFilter(query, mentionPersonQuery(picked));

  if (picked !== null && filter !== null) {
    return (
      <MentionDocs key={picked.userId} person={picked} filter={filter} onOpenDoc={onOpenDoc} />
    );
  }

  const matching = candidates.filter((person) => mentionPersonMatches(person, query));
  let status: ReactNode = null;
  if (people.data === undefined || (needsWorkspace && workspace.data === undefined)) {
    const missing = people.data === undefined ? people : workspace;
    status = missing.isError ? (
      mentionPeopleFailure(missing.error, t`Escape`)
    ) : (
      <Trans>Loading people</Trans>
    );
  } else if (matching.length === 0) {
    status = query ? t`No people match "${query}".` : t`No people to mention yet.`;
  }

  return (
    <CommandGroup heading={query ? t`People matching "${query}"` : t`All people`}>
      {status === null ? null : <CommandEmpty>{status}</CommandEmpty>}
      {matching.map((person) => (
        <CommandItem
          key={`mention:${person.userId}`}
          value={`mention ${person.userId}`}
          disabled={inactive}
          onSelect={() => onPickPerson(person)}
          data-testid={`command-palette-mention-${person.userId}`}
        >
          <AtSign />
          <UserText className="min-w-0 flex-1 truncate font-medium">{person.displayName}</UserText>
          {hasDistinctPersonDetail(person.displayName, person.email) ? (
            <UserText className="truncate text-muted-foreground text-xs">{person.email}</UserText>
          ) : null}
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

function MentionDocs({
  person,
  filter,
  onOpenDoc,
}: {
  person: CommentMentionCandidate;
  filter: string;
  onOpenDoc: (entry: BrainSearchEntry) => void;
}) {
  const { t } = useLingui();
  const scope = useSyncExternalStore(
    subscribeBrainDirectoryScope,
    brainDirectoryScope,
    brainDirectoryScope,
  );
  const [retry] = useState(createMentionSearchRetry);
  const docs = useQuery(
    {
      queryKey: ['command-palette-mention-docs', scope, person.userId],
      queryFn: ({ signal }) => fetchDocsMentioning(person.userId, signal),
      retry,
      retryDelay: mentionSearchRetryDelay,
      networkMode: 'always',
      refetchOnReconnect: true,
      meta: { diagnostic: 'command-palette-mention-docs' },
      staleTime: 0,
      gcTime: 0,
    },
    queryClient,
  );
  const name = person.displayName;

  const needle = filter.trim().toLowerCase();
  const shownDocs = (docs.data ?? []).filter(
    (doc) =>
      needle === '' ||
      (doc.title ?? doc.name).toLowerCase().includes(needle) ||
      doc.path.toLowerCase().includes(needle),
  );
  let status: ReactNode = null;
  if (docs.data === undefined) {
    status = docs.isError ? mentionDocsFailure(docs.error, t`Escape`) : <Trans>Loading docs</Trans>;
  } else if (docs.data.length === 0) {
    status = t`No docs mention ${name}.`;
  } else if (shownDocs.length === 0) {
    status = t`No matches.`;
  }

  return (
    <CommandGroup heading={t`Docs mentioning ${name}`}>
      {status === null ? null : <CommandEmpty>{status}</CommandEmpty>}
      {shownDocs.map((doc) => (
        <CommandItem
          key={`mention-doc:${doc.path}`}
          value={`mention-doc ${doc.path}`}
          onSelect={() => onOpenDoc(doc)}
          data-testid={`command-palette-mention-doc-${doc.path}`}
          className="items-start"
        >
          <FileText className="mt-0.5" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <UserText className="truncate font-medium">{doc.title || doc.name}</UserText>
            <UserText className="truncate text-muted-foreground text-xs">{doc.path}</UserText>
          </div>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

function mentionPeopleFailure(error: unknown, escapeLabel: string): ReactNode {
  if (isCloudNetworkError(error)) return cloudUnavailableOfflineCopy();
  return (
    <Trans>
      Failed to load people. Press <Kbd aria-label={escapeLabel}>Esc</Kbd> and re-open to retry.
    </Trans>
  );
}

function mentionDocsFailure(error: unknown, escapeLabel: string): ReactNode {
  if (isCloudNetworkError(error)) return cloudUnavailableOfflineCopy();
  if (error instanceof MentionSearchWaitError && error.reason === 'not-ready') {
    return <Trans>Search is still being prepared. Try again in a few minutes.</Trans>;
  }
  if (error instanceof MentionSearchStoppedError && error.reason === 'server-outdated') {
    return (
      <Trans>
        This brain's server is older than this app, so search only matches file names, paths, and
        folders. Restart the server to search page contents.
      </Trans>
    );
  }
  if (error instanceof MentionSearchWaitError || error instanceof MentionSearchStoppedError) {
    return <Trans>Try again later.</Trans>;
  }
  return (
    <Trans>
      Failed to load docs. Press <Kbd aria-label={escapeLabel}>Esc</Kbd> and re-open to retry.
    </Trans>
  );
}
