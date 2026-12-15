import { createFileRoute } from '@tanstack/react-router';
import { redirectOldBrainSettingsAddress } from '@/cloud-web/brain-settings-navigation';

export const Route = createFileRoute('/$workspace/$brain/~/settings/$')({
  beforeLoad: ({ params, preload }) => {
    if (!preload) redirectOldBrainSettingsAddress(params);
  },
});
