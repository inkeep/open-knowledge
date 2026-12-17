import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { TextLinkButton } from '@/components/ui/text-link';

type RowDisclosureDetails =
  | { title: string; children: ReactNode }
  | { title?: undefined; children?: undefined };

export function RowDisclosure({
  label,
  summary,
  title,
  testId,
  children,
}: {
  label: string;
  summary: ReactNode;
  testId: string;
} & RowDisclosureDetails) {
  const { t } = useLingui();
  const summaryTitle = t({
    message: 'What this does',
    comment:
      "Heading above the one-sentence summary in a first-launch setup row's Learn more popover",
  });
  return (
    <Popover>
      <PopoverTrigger
        aria-label={label}
        render={
          <TextLinkButton
            underline="dotted"
            className="absolute end-3 top-2 px-1 py-1 text-1sm text-muted-foreground pointer-coarse:min-h-10"
            data-testid={testId}
          />
        }
      >
        <Trans comment="Button on each setup row that opens a short explanation of what that row does, and for some rows the files it writes to">
          Learn more
        </Trans>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={label}
        className="max-h-(--available-height) w-96 max-w-(--available-width) overflow-y-auto p-3 subtle-scrollbar"
      >
        <div className="flex flex-col gap-3 text-xs leading-normal">
          <div className="flex flex-col gap-2">
            <span className="font-mono text-2xs text-muted-foreground uppercase tracking-wide">
              {summaryTitle}
            </span>
            <span>{summary}</span>
          </div>
          {title === undefined ? null : (
            <div className="flex flex-col gap-2">
              <span className="font-mono text-2xs text-muted-foreground uppercase tracking-wide">
                {title}
              </span>
              {children}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
