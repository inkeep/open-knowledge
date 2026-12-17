import { ISOLATED } from '@/lib/site';
import 'posthog-js/dist/posthog-recorder';
import posthog from 'posthog-js/dist/module.no-external';
import { config } from 'zod/v4/core';
import { isLegacySharePath } from '@/lib/legacy-share-link';

config({ jitless: true });
const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;

if (!ISOLATED && key && !isLegacySharePath(window.location.pathname)) {
  posthog.init(key, {
    api_host: '/ingest',
    ui_host: process.env.NEXT_PUBLIC_POSTHOG_HOST ?? 'https://us.posthog.com',
    disable_external_dependency_loading: true,
    defaults: '2026-05-30',
  });
}
