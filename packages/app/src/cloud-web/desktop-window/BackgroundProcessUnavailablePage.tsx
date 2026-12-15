import { CircleAlertIcon } from 'lucide-react';
import { ShellPageState } from '../ShellPageState';
import { BackgroundProcessNeedsYouActions } from './BackgroundProcessNeedsYouActions';
import { backgroundProcessNeedsYouTitle } from './background-process-message';

export function BackgroundProcessUnavailablePage({
  arrivalPath = null,
}: {
  arrivalPath?: string | null;
}) {
  return (
    <ShellPageState
      icon={<CircleAlertIcon aria-hidden="true" />}
      arrivalPath={arrivalPath}
      announcement="alert"
      unopened
      title={backgroundProcessNeedsYouTitle()}
    >
      <div className="flex flex-wrap justify-center gap-2">
        <BackgroundProcessNeedsYouActions />
      </div>
    </ShellPageState>
  );
}
