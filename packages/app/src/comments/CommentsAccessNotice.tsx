import { Trans, useLingui } from '@lingui/react/macro';
import { useId } from 'react';
import { Panel, PanelBody, PanelHeader, PanelTitle } from '@/components/ui/panel';
import { REASON_COPY } from '@/lib/reason-copy';
import { type CommentsPanelReadiness, useCommentsPanelState } from './machines/panel-readiness';

export function CommentsAccessNotice({
  why,
}: {
  readonly why: Extract<CommentsPanelReadiness, { kind: 'refused' }>['why'];
}) {
  const { t } = useLingui();
  const titleId = useId();
  const state = useCommentsPanelState({ kind: 'refused', why });
  return (
    <Panel aria-labelledby={titleId} tabIndex={-1} data-comments-state={state}>
      <PanelHeader>
        <PanelTitle id={titleId}>
          <Trans>Comments</Trans>
        </PanelTitle>
      </PanelHeader>
      <PanelBody className="flex flex-col gap-2 text-sm text-muted-foreground">
        <p>
          {why === 'workspace-read-only'
            ? t(REASON_COPY.workspace_read_only())
            : t`Comments aren’t available with your current access.`}
        </p>
      </PanelBody>
    </Panel>
  );
}
