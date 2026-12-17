import { parseManagedArtifactName } from '@inkeep/openknowledge-core/constants/cc1';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { MoreHorizontalIcon } from 'lucide-react';
import { Fragment } from 'react';
import { UserText } from '@/components/UserText';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/base-breadcrumb';
import { tabParts } from '@/editor/editor-tabs';
import { pageExtensionOf } from '@/lib/listed-entry';
import { cn } from '@/lib/utils';

interface EditorBreadcrumbProps {
  documentPath: string | null;
  includeCurrentPage?: boolean;
  emphasizeCurrentPage?: boolean;
  showFolders?: boolean;
  prioritizeCurrentPage?: boolean;
  className?: string;
}

const LEADING_VISIBLE = 1;
const TRAILING_VISIBLE = 2;
const COLLAPSE_THRESHOLD = 4;

type BreadcrumbNode =
  | { kind: 'segment'; value: string; key: string }
  | { kind: 'ellipsis'; hidden: readonly string[] };

export function EditorBreadcrumb({
  documentPath,
  includeCurrentPage = false,
  emphasizeCurrentPage = true,
  showFolders = true,
  prioritizeCurrentPage = false,
  className,
}: EditorBreadcrumbProps) {
  if (!documentPath) return null;
  const managed = parseManagedArtifactName(documentPath);
  const folderSegments =
    !showFolders || managed
      ? []
      : tabParts(documentPath, '').prefix.replace(/\/$/, '').split('/').filter(Boolean);
  const segments = (
    includeCurrentPage
      ? [...folderSegments, tabParts(documentPath, pageExtensionOf(documentPath)).baseName]
      : folderSegments
  ).map(escapeNameForDisplay);
  if (segments.length === 0) return null;
  const currentPageKey = includeCurrentPage ? segments.join('/') : null;

  const segmentNode = (value: string, absoluteIndex: number): BreadcrumbNode => ({
    kind: 'segment',
    value,
    key: segments.slice(0, absoluteIndex + 1).join('/'),
  });

  const collapsed = segments.length > COLLAPSE_THRESHOLD;
  const nodes: BreadcrumbNode[] = collapsed
    ? [
        ...segments.slice(0, LEADING_VISIBLE).map((value, i) => segmentNode(value, i)),
        { kind: 'ellipsis', hidden: segments.slice(LEADING_VISIBLE, -TRAILING_VISIBLE) },
        ...segments
          .slice(-TRAILING_VISIBLE)
          .map((value, i) => segmentNode(value, segments.length - TRAILING_VISIBLE + i)),
      ]
    : segments.map((value, i) => segmentNode(value, i));

  return (
    <Breadcrumb className={cn('flex min-w-0 items-center', className)}>
      <BreadcrumbList
        className={cn(
          'min-w-0 flex-nowrap overflow-hidden text-muted-foreground',
          prioritizeCurrentPage ? 'gap-0' : 'gap-1',
          includeCurrentPage && emphasizeCurrentPage ? 'text-sm' : 'text-xs',
        )}
      >
        {nodes.map((node, index) => {
          const key = node.kind === 'segment' ? node.key : 'ellipsis';
          const isCurrentPage = node.kind === 'segment' && node.key === currentPageKey;
          return (
            <Fragment key={key}>
              {index > 0 && (
                <BreadcrumbSeparator
                  className={cn(
                    'text-muted-foreground/70 [&>svg]:size-3',
                    prioritizeCurrentPage
                      ? 'flex min-w-0 basis-5 justify-center overflow-hidden [&>svg]:shrink-0'
                      : 'shrink-0',
                  )}
                />
              )}
              {node.kind === 'ellipsis' ? (
                <BreadcrumbItem
                  className={prioritizeCurrentPage ? 'min-w-0 overflow-hidden' : 'shrink-0'}
                >
                  <span
                    aria-hidden="true"
                    title={node.hidden.join(' / ')}
                    className="flex size-4 items-center justify-center text-muted-foreground"
                  >
                    <MoreHorizontalIcon className="size-3.5" />
                  </span>
                  <span className="sr-only">
                    <UserText>{node.hidden.join(' / ')}</UserText>
                  </span>
                </BreadcrumbItem>
              ) : (
                <BreadcrumbItem
                  className={cn(
                    'min-w-0',
                    prioritizeCurrentPage && isCurrentPage && 'max-w-full shrink-0',
                  )}
                >
                  <BreadcrumbPage
                    current={isCurrentPage}
                    className={cn(
                      'min-w-0 truncate font-normal',
                      isCurrentPage && emphasizeCurrentPage
                        ? 'font-medium text-foreground'
                        : 'text-muted-foreground',
                    )}
                    title={node.value}
                  >
                    <UserText>{node.value}</UserText>
                  </BreadcrumbPage>
                </BreadcrumbItem>
              )}
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
