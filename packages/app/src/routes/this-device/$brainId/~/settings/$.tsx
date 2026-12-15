import { createFileRoute } from '@tanstack/react-router';
import { redirectOldLocalBrainSettingsAddress } from '@/cloud-web/brain-settings-navigation';

export const Route = createFileRoute('/this-device/$brainId/~/settings/$')({
  beforeLoad: ({ params, preload }) => {
    if (!preload) redirectOldLocalBrainSettingsAddress(params);
  },
});
