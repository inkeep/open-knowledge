import type { DocNoticeWire } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import { History, X } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { SkillModeBanner } from '@/components/SkillModeBanner';
import { Button } from '@/components/ui/base-button';
import { focusEditorWithin } from '@/editor/utils/focus-editor-within';
import { type KnownDocNotice, useDocNotices } from '@/hooks/use-doc-notices';
import { desktopUpdateGuidance } from '@/lib/public-api-guidance';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { saveHeldMessage } from '@/lib/save-held-message';

const announcedNoticeIds = new Set<string>();

type BackupReason = Extract<KnownDocNotice, { kind: 'moved_to_backup' }>['reason'];
type KnownBackupReason = Extract<DocNoticeWire, { kind: 'moved_to_backup' }>['reason'];

const MERGE_FAILURE_BY_REASON = {
  check_failed: true,
  too_large: true,
  conflict_markers: true,
  no_base: true,
  no_merge_engine: true,
  outside_settings_applied: false,
  outside_settings_invalid: false,
} as const satisfies Record<KnownBackupReason, boolean>;

function isKnownBackupReason(reason: BackupReason): reason is KnownBackupReason {
  return Object.hasOwn(MERGE_FAILURE_BY_REASON, reason);
}

function NoticeMessage({ notice }: { notice: KnownDocNotice }) {
  const file = notice.file.split('/').pop() ?? notice.file;
  const fileName = renderEntityName(file);
  if (notice.kind === 'save_held') {
    return renderLocalizedMessage(saveHeldMessage(notice.cause), { file: fileName });
  }
  if (notice.kind === 'moved_to_backup') {
    const backupPath = (
      <code translate="no" dir="auto" className="font-mono break-all">
        {notice.backup}
      </code>
    );
    const reason = isKnownBackupReason(notice.reason) ? notice.reason : undefined;
    if (reason === 'outside_settings_applied') {
      return (
        <Trans>
          Settings in {fileName} changed outside OpenKnowledge and now apply. A copy of the change
          you were making was saved to {backupPath}.
        </Trans>
      );
    }
    if (reason === 'outside_settings_invalid') {
      return (
        <Trans>
          An outside change to {fileName} was not valid settings, so your settings stayed. A copy of
          the outside version was saved to {backupPath}.
        </Trans>
      );
    }
    if (notice.side === 'theirs' && reason !== undefined && MERGE_FAILURE_BY_REASON[reason]) {
      return (
        <Trans>
          An outside change to {fileName} could not be merged, so this version stayed. The outside
          version was saved to {backupPath}.
        </Trans>
      );
    }
    return (
      <Trans>
        A version of {fileName} was saved to {backupPath}.
      </Trans>
    );
  }
  if (notice.kept.duplicated > 0) {
    return (
      <Trans>
        Both versions were kept in {fileName}. It changed outside OpenKnowledge in the same place as
        here, so the outside version is directly under this one.
      </Trans>
    );
  }
  return (
    <Trans>
      A deletion in {fileName} was undone because the same text was changed on the other side.
    </Trans>
  );
}

interface NoticeSectionProps {
  notice: KnownDocNotice;
  messageRef: (node: HTMLSpanElement | null) => void;
  dismiss: (notice: KnownDocNotice) => void;
}

function NoticeSection({ notice, messageRef, dismiss }: NoticeSectionProps) {
  const { t } = useLingui();
  const sectionRef = useRef<HTMLElement>(null);

  function handleDismiss() {
    const hadFocus = sectionRef.current?.contains(document.activeElement) ?? false;
    const scope = sectionRef.current?.parentElement ?? null;
    dismiss(notice);
    if (!hadFocus) return;
    requestAnimationFrame(() => focusEditorWithin(scope));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    handleDismiss();
  }

  return (
    <section
      ref={sectionRef}
      aria-label={t`File change notice`}
      data-testid="doc-change-notice"
      onKeyDown={handleKeyDown}
      className="shrink-0"
    >
      <SkillModeBanner
        icon={<History className="size-4" aria-hidden />}
        clampLines={false}
        actions={
          <Button
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground"
            aria-label={t`Dismiss notice`}
            onClick={handleDismiss}
          >
            <X className="size-3.5" aria-hidden />
          </Button>
        }
      >
        <span ref={messageRef}>
          <NoticeMessage notice={notice} />
        </span>
      </SkillModeBanner>
    </section>
  );
}

export function DocChangeNotice({ documentPath }: { documentPath: string }) {
  const { t } = useLingui();
  const { notices, hasUnknownNotice, dismiss } = useDocNotices(documentPath);
  const warning = hasUnknownNotice
    ? desktopUpdateGuidance(t`Update OpenKnowledge to read a file change notice.`)
    : '';
  const [warningDoc, setWarningDoc] = useState<string | null>(null);
  const messages = useRef(new Map<string, HTMLSpanElement>());
  const [announcement, setAnnouncement] = useState<{
    readonly ids: readonly string[];
    readonly text: string;
  }>({ ids: [], text: '' });

  useEffect(() => {
    setWarningDoc(hasUnknownNotice ? documentPath : null);
    const fresh = notices.filter((notice) => !announcedNoticeIds.has(notice.id));
    if (fresh.length === 0) return;
    for (const notice of fresh) announcedNoticeIds.add(notice.id);
    setAnnouncement({
      ids: fresh.map((notice) => notice.id),
      text: fresh.map((notice) => messages.current.get(notice.id)?.textContent ?? '').join(' '),
    });
  }, [documentPath, hasUnknownNotice, notices]);
  const announcedStillShown = notices.some((notice) => announcement.ids.includes(notice.id));
  const announcedWarning = warningDoc === documentPath ? warning : '';

  return (
    <>
      <span role="status" className="sr-only">
        {[announcedStillShown ? announcement.text : '', announcedWarning].filter(Boolean).join(' ')}
      </span>
      {notices.map((notice) => (
        <NoticeSection
          key={notice.id}
          notice={notice}
          messageRef={(node) => {
            if (node === null) messages.current.delete(notice.id);
            else messages.current.set(notice.id, node);
          }}
          dismiss={dismiss}
        />
      ))}
      {hasUnknownNotice && (
        <div data-testid="doc-change-notice-unknown">
          <SkillModeBanner icon={<History className="size-4" aria-hidden />} clampLines={false}>
            {warning}
          </SkillModeBanner>
        </div>
      )}
    </>
  );
}
