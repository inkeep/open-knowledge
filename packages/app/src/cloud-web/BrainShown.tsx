import { useBrowserBrainName } from '@/lib/brain-capabilities';
import { ArrivalHeading } from './ArrivalHeading';

export function BrainShown({ brainPath, alias }: { brainPath: string; alias: string }) {
  const name = useBrowserBrainName() ?? alias;
  return (
    <ArrivalHeading brainPath={brainPath} arrival={{ kind: 'project', name }} className="sr-only">
      {name}
    </ArrivalHeading>
  );
}
