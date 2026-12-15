import { useQuery } from '@tanstack/react-query';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { brainTrashReadOptions } from './brain-trash';
import { useKnownSettingsPlace } from './settings-root';

export function useBrainTrash() {
  const place = useKnownSettingsPlace();
  const settingUp = usePresentedPendingBrain() !== null;
  return useQuery({ ...brainTrashReadOptions(place), enabled: place !== null && !settingUp });
}
