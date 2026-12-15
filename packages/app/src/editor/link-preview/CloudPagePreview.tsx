import type { CloudAccountRef } from '@inkeep/openknowledge-core/names';
import { extractPageTitle } from '@inkeep/openknowledge-core/page-title';
import {
  classifyPublicApiError,
  createPublicApiClient,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { type ReactElement, useId, useState, useSyncExternalStore } from 'react';
import { Tooltip, TooltipTrigger } from '@/components/ui/base-tooltip';
import { getBrainScopeSignal, subscribeBrainScope } from '@/lib/brain-scope';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { accountRoot } from '@/lib/data/query-roots';
import { pagePathsOfName, readFirstDocument } from '@/lib/document-by-name';
import { isPagePath } from '@/lib/document-paths';
import { useActivePageAccountId } from '@/lib/page-account';
import { publicApiCall, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { cloudPageLinkTarget } from './cloud-page-link-target';
import { InternalDocPreviewCard, InternalDocPreviewTooltipContent } from './InternalDocPreviewCard';
import { deriveContentFields, deriveFolderPath } from './internal-doc-preview';

const READ_DOCUMENT = publicApiCall((api) => api.brains.documents.content.lookup);

type CloudPageTarget = NonNullable<ReturnType<typeof cloudPageLinkTarget>>;

function reportUnreadable(procedure: string) {
  return (error: unknown): never => {
    const { kind, status } = classifyPublicApiError(error);
    if (kind === 'malformed-response') {
      warnUnreadablePublicApiResponse(
        'link-preview',
        procedure,
        status ?? null,
        publicApiResponseIssueFields(error),
      );
    }
    throw error;
  };
}

function linkedPagePreviewOptions({
  account,
  target,
  opening,
  openedIn,
}: {
  account: CloudAccountRef;
  target: CloudPageTarget;
  opening: string;
  openedIn: AbortSignal;
}) {
  const { workspace, brain, lookup, anchor } = target;
  return queryOptions({
    queryKey: [
      accountRoot(account),
      'linked-page-preview',
      workspace,
      brain,
      lookup,
      anchor,
      opening,
    ],
    gcTime: 0,
    staleTime: 'static',
    networkMode: 'offlineFirst',
    retry: false,
    queryFn: async ({ signal }) => {
      const transport = clients().account(account).transport;
      const api = createPublicApiClient({
        connection: { connectionType: APP_CONNECTION_TYPE },
        validation: 'full',
        ...transport,
        projectWorkspace: workspace,
        fetch: (url, init) => transport.fetch(url, { ...init, cache: 'no-store' }),
      });
      const lifetime = AbortSignal.any([signal, openedIn]);
      const read = (path: string) =>
        READ_DOCUMENT.select(api)({ brainId: brain, path }, { signal: lifetime });
      const doc = await ('path' in lookup
        ? read(lookup.path)
        : readFirstDocument(pagePathsOfName(lookup.name), read)
      ).catch(reportUnreadable(READ_DOCUMENT.procedure));
      lifetime.throwIfAborted();
      const { document } = doc;
      if (!isPagePath(document.path)) return null;
      return {
        title: extractPageTitle(doc.content, document.title),
        folderPath: deriveFolderPath(document.path),
        lastEditedAt: null,
        ...deriveContentFields(doc.content, anchor),
      };
    },
  });
}

function DestinationPreview({
  account,
  target,
  tooltip,
}: {
  tooltip: boolean;
  account: CloudAccountRef;
  target: CloudPageTarget;
}) {
  const opening = useId();
  const [openedIn] = useState(getBrainScopeSignal);
  const currentScope = useSyncExternalStore(subscribeBrainScope, getBrainScopeSignal);
  const preview = useQuery(
    {
      ...linkedPagePreviewOptions({ account, target, opening, openedIn }),
      enabled: currentScope === openedIn,
    },
    queryClient,
  );
  if (currentScope !== openedIn || !preview.isSuccess || !preview.data) return null;
  return tooltip ? (
    <InternalDocPreviewTooltipContent preview={preview.data} />
  ) : (
    <InternalDocPreviewCard preview={preview.data} />
  );
}

function PreviewTooltip({ trigger, preview }: { trigger: ReactElement; preview: ReactElement }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger render={trigger} />
      {open ? preview : null}
    </Tooltip>
  );
}

export function CloudPagePreview({ href, children }: { href: string; children?: ReactElement }) {
  const accountId = useActivePageAccountId();
  if (accountId === null) return children ?? null;
  const server = clients().cloudServer;
  const target = cloudPageLinkTarget(href, server);
  if (target === null) return children ?? null;
  const preview = (
    <DestinationPreview
      key={href}
      account={{ server, accountId }}
      target={target}
      tooltip={children !== undefined}
    />
  );
  if (children === undefined) return preview;
  return <PreviewTooltip trigger={children} preview={preview} />;
}
