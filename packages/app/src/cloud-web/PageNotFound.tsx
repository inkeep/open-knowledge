import { useLingui } from '@lingui/react/macro';
import { FileQuestionMarkIcon } from 'lucide-react';
import { ShellUnavailablePage } from './ShellUnavailablePage';
import { usePresentedRoute } from './use-shell-location';

export function PageNotFound() {
  const { t } = useLingui();
  const { workspaceAlias } = usePresentedRoute();
  return (
    <ShellUnavailablePage
      icon={<FileQuestionMarkIcon aria-hidden="true" />}
      arrivalPath={null}
      title={t`Page not found`}
      workspaceAlias={workspaceAlias}
    />
  );
}
