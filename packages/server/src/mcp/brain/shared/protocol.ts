import {
  CLOUD_BASE_URL as CLOUD_ICON_BASE_URL,
  INTAKE_BASE_URL,
} from '@inkeep/openknowledge-core/constants/product';
import { AGENT_GUIDE_URL, BRAIN_PAGE_GUIDANCE } from '../generated/tools/registry.ts';

export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const SKILLS_HINT_META_KEY = 'ai.openknowledge/skillsHint';
export const BRAIN_NAMES_META_KEY = 'ai.openknowledge/brainNames';
export const FORWARDED_CALL_META_KEY = 'ai.openknowledge/forwarded';

export function isSubscriptionListen(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { method?: unknown }).method === 'subscriptions/listen'
  );
}

export const CLOUD_MCP_AGENT_GUIDE_URL = AGENT_GUIDE_URL;

export const CLOUD_MCP_INSTRUCTIONS = `OpenKnowledge brains hold a team's shared pages. ${BRAIN_PAGE_GUIDANCE} The guide shows Mermaid diagram and HTML preview chart syntax.`;

export function cloudMcpServerInfo(name: string, version: string) {
  return {
    name,
    version,
    title: 'OpenKnowledge',
    websiteUrl: INTAKE_BASE_URL,
    icons: [
      { src: `${CLOUD_ICON_BASE_URL}/app-icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
      { src: `${CLOUD_ICON_BASE_URL}/app-icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
      { src: `${CLOUD_ICON_BASE_URL}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
    ],
  };
}
