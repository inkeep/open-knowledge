import './browser-lazy-preload';
import './browser-globals';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import '@/globals.css';
import '@/lib/i18n';
import './browser-storage-lifecycle';
import './browser-network-check';
import '@/lib/data/unanswered-public-api.test-helper';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { installOwnLinkHandOffInThisPage } from '@/lib/own-link-hand-off';

installOwnLinkHandOffInThisPage(() => {});

afterEach(() => {
  cleanup();
});
