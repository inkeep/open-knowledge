import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { use, useRef, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName } from '@/components/entity-name';
import { NoticeActionControl, NoticeFocusAfterRemoval } from '@/components/notice-card';
import type { RecoveryCopyActions, RecoveryVersion } from '@/editor/recovery-copy-offers';
import { pageLabelOf, pageTitleOf } from '@/lib/listed-entry';

function recoveryVersionLabel(version: RecoveryVersion) {
  const number = version.number;
  return msg`Copy ${number}`;
}

export function RecoveryVersionDetail({ version }: { version: RecoveryVersion }) {
  const { t } = useLingui();
  return (
    <span className="block wrap-anywhere">
      {t(recoveryVersionLabel(version))} ·{' '}
      <bdi translate="no" className="whitespace-pre-wrap">
        {version.excerpt}
      </bdi>
    </span>
  );
}

interface DiscardCopyProps {
  readonly documentPath: string;
  readonly label: MessageDescriptor;
  readonly ariaLabel?: (translate: I18n['_']) => string;
  readonly version?: RecoveryVersion;
  readonly onDiscard: RecoveryCopyActions['onDiscard'];
  readonly saving?: boolean;
}

export function DiscardRecoveryCopy({
  documentPath,
  label,
  ariaLabel,
  version,
  saving,
  onDiscard,
}: DiscardCopyProps) {
  const { t } = useLingui();
  const focusAfterRemoval = use(NoticeFocusAfterRemoval);
  const invoker = useRef<HTMLElement | null>(null);
  const [question, setQuestion] = useState<
    'closed' | 'open' | 'discarding' | 'discarded' | 'failed'
  >('closed');
  const confirm = async () => {
    setQuestion('discarding');
    const removed = await onDiscard();
    setQuestion(removed === undefined ? 'open' : removed ? 'discarded' : 'failed');
  };
  const pageName = <EntityName>{pageTitleOf(documentPath)}</EntityName>;
  return (
    <>
      <NoticeActionControl
        variant="ghost"
        action={{
          kind: 'act',
          label,
          ariaLabel,
          onSelect: (button) => {
            invoker.current = button;
            setQuestion('open');
          },
          completion: 'keep',
        }}
      />
      <ConfirmationDialog
        open={question !== 'closed' && question !== 'discarded'}
        portalClassName="relative z-70 [--ok-toast-room:0px]"
        scrollableHeader
        onOpenChange={(open) => {
          if (!open) setQuestion('closed');
        }}
        title={<Trans>Discard the recovery copy of {pageName}?</Trans>}
        description={
          <>
            {version && <RecoveryVersionDetail version={version} />}
            {saving && <span className="block">{t`Saving`}</span>}
            <span>
              <Trans>This recovery copy will be permanently deleted from this device.</Trans>
            </span>
            {documentPath.includes('/') && (
              <code dir="auto" className="mt-2 block wrap-anywhere" translate="no">
                {escapeNameForDisplay(documentPath)}
              </code>
            )}
          </>
        }
        cancel={t`Keep copy`}
        action={t`Discard copy`}
        destructive
        available={!saving}
        pending={question === 'discarding'}
        failure={question === 'failed' ? t`Could not discard the recovery copy. Try again.` : null}
        onConfirm={() => void confirm()}
        finalFocus={
          question === 'discarded' || question === 'discarding'
            ? focusAfterRemoval
            : () => invoker.current
        }
      />
    </>
  );
}

export function recoveredEditActions(copy: RecoveryCopyActions, displayName?: string) {
  const actionName = (message: (name: string) => MessageDescriptor) => {
    if (!copy.version && displayName === undefined) return undefined;
    const page = displayName ?? escapeNameForDisplay(pageLabelOf(copy.documentPath));
    return (translate: I18n['_']) => {
      const name = copy.version
        ? `${page} · ${translate(recoveryVersionLabel(copy.version))}`
        : page;
      return translate(message(name));
    };
  };
  const discard = {
    key: 'discard',
    kind: 'owned',
    control: (
      <DiscardRecoveryCopy
        documentPath={copy.documentPath}
        label={msg`Discard recovery copy`}
        ariaLabel={actionName((name) => msg`Discard recovery copy of ${name}`)}
        version={copy.version}
        saving={copy.saving}
        onDiscard={copy.onDiscard}
      />
    ),
  } as const;
  const download = {
    key: 'download',
    kind: 'act',
    label: msg`Download recovery copy`,
    ariaLabel: actionName((name) => msg`Download recovery copy of ${name}`),
    onSelect: copy.onDownload,
    completion: 'keep',
  } as const;
  if (!copy.onSave) return { main: download, others: [discard] };
  const save = {
    key: 'save',
    kind: 'act',
    label: msg`Save as new document`,
    ariaLabel: actionName((name) => msg`Save as new document from ${name}`),
    busy: copy.saving,
    onSelect: copy.onSave,
    completion: 'keep',
  } as const;
  return copy.preferDownload
    ? { main: download, others: [discard, save] }
    : { main: save, others: [discard, download] };
}
