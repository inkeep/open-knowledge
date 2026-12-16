import { Trans, useLingui } from '@lingui/react/macro';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { TextLink } from '@/components/ui/text-link';
import { DOCS_URL } from '@/lib/social-links';

export const MIGRATION_GUIDE_URL = `${DOCS_URL}/migrate/v0-to-v1`;

export function EarlierVersionNotice({ onDismiss }: { onDismiss: () => void }) {
  const { t } = useLingui();
  return (
    <div
      data-testid="earlier-version-notice"
      className="flex w-full max-w-2xl items-center gap-2 self-center rounded-xl border border-border/60 bg-card px-4 py-2 text-muted-foreground text-sm"
    >
      <p className="min-w-0 flex-1">
        <Trans>
          Coming from an earlier OpenKnowledge?{' '}
          <TextLink href={MIGRATION_GUIDE_URL} external>
            Read the upgrade guide
          </TextLink>
        </Trans>
      </p>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t`Dismiss`}
        onClick={(event) => {
          event.currentTarget.closest<HTMLElement>('[data-slot="shell-page"]')?.focus();
          onDismiss();
        }}
      >
        <X aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
