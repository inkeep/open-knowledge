import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import type { CloudConvertWaiting, CloudConvertWaitingGroup } from '@/lib/desktop-bridge-types';
import { WAITING_CAUSE_LABELS } from '@/lib/waiting-cause-labels';

const PATHS_SHOWN = 5;

export function PathItems({ items, labelledBy }: { items: readonly string[]; labelledBy: string }) {
  const [showingAll, setShowingAll] = useState(false);
  const focusFirstRevealed = useRef(false);
  const hidden = items.length - PATHS_SHOWN;
  const collapsed = !showingAll && hidden > 1;
  const shown = collapsed ? items.slice(0, PATHS_SHOWN) : items;
  const showMoreId = useId();
  return (
    <>
      <ul
        aria-labelledby={labelledBy}
        className="subtle-scrollbar scroll-fade-mask flex max-h-68 flex-col gap-0.5 overflow-y-auto"
      >
        {shown.map((item, index) => (
          <li
            key={item}
            tabIndex={index === PATHS_SHOWN ? -1 : undefined}
            ref={
              index === PATHS_SHOWN
                ? (node) => {
                    if (node === null || !focusFirstRevealed.current) return;
                    focusFirstRevealed.current = false;
                    node.focus();
                  }
                : undefined
            }
            className="rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          >
            <code className="font-mono text-xs break-all text-foreground">
              {escapeNameForDisplay(item)}
            </code>
          </li>
        ))}
      </ul>
      {collapsed ? (
        <div>
          <Button
            id={showMoreId}
            type="button"
            variant="outline"
            size="sm"
            aria-labelledby={`${showMoreId} ${labelledBy}`}
            onClick={() => {
              focusFirstRevealed.current = true;
              setShowingAll(true);
            }}
          >
            <Plural value={hidden} one="Show # more file" other="Show # more files" />
          </Button>
        </div>
      ) : null}
    </>
  );
}

function WaitingGroupRow({
  group,
  numberFormat,
}: {
  group: CloudConvertWaitingGroup;
  numberFormat: Intl.NumberFormat;
}) {
  const { t } = useLingui();
  const titleId = useId();
  return (
    <li className="flex flex-col gap-1.5 px-3 py-2">
      <div className="flex items-start gap-2.5">
        <span id={titleId} className="flex-1 text-sm font-medium text-foreground">
          {t(WAITING_CAUSE_LABELS[group.cause])}
        </span>
        {group.paths.length > 0 ? (
          <span className="text-sm tabular-nums text-muted-foreground">
            {numberFormat.format(group.paths.length)}
          </span>
        ) : null}
      </div>
      {group.paths.length > 0 ? <PathItems items={group.paths} labelledBy={titleId} /> : null}
    </li>
  );
}

type AddToCloudWaitingProps =
  | { readonly waiting: CloudConvertWaiting; readonly when: 'review'; readonly introId: string }
  | { readonly waiting: CloudConvertWaiting; readonly when: 'done' };

export function AddToCloudWaiting(props: AddToCloudWaitingProps) {
  const { i18n } = useLingui();
  const headingId = useId();
  if (props.waiting.length === 0) return null;
  const numberFormat = new Intl.NumberFormat(i18n.locale || undefined);
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id={headingId} className="text-sm font-medium text-foreground">
          {props.when === 'review' ? (
            <Trans>Pages waiting for their files</Trans>
          ) : (
            <Trans>Files that still need attention</Trans>
          )}
        </h3>
        {props.when === 'review' ? (
          <p id={props.introId} className="text-1sm text-muted-foreground">
            <Trans>
              These don't stop the move, and the move leaves their files as they are. When the move
              finishes, this dialog lists the files that still need attention.
            </Trans>
          </p>
        ) : null}
      </div>
      <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
        {props.waiting.map((group) => (
          <WaitingGroupRow key={group.cause} group={group} numberFormat={numberFormat} />
        ))}
      </ul>
    </section>
  );
}
