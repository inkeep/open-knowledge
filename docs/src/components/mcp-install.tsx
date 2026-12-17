import type { ReactNode } from 'react';
import type { SerializerApi } from '@/lib/mdx-serializer';
import { ISOLATED } from '@/lib/site';

const WEB_APP_GUIDE_HREF = '/docs/get-started/quickstart#ok-install-web-app';
const SKILLS_REPO_URL = 'https://github.com/inkeep/openknowledge-plugins';

interface McpInstallMarkdownApi extends Pick<SerializerApi, 'url'> {
  link(label: string, url: string): string;
}

const SETUP_MENU = 'File → Set up OpenKnowledge integrations…';

export function mcpInstallMarkdown(editor: string, api: McpInstallMarkdownApi): string {
  if (ISOLATED)
    return `In OpenKnowledge Internal ${ISOLATED.id}, choose **${SETUP_MENU}**. Select ${editor} and enable its MCP server.`;
  return [
    `There are two ways to connect ${editor}, depending on how you run OpenKnowledge:`,
    '',
    `- **Desktop app** (macOS, Windows, Linux). On first launch, look for ${editor} in the list of detected tools. Check the MCP server option to connect them. It starts unchecked. To reopen setup, choose **File → Set up OpenKnowledge integrations…**.`,
    `- **Web app / terminal** (any platform, including Intel Macs — see the ${api.link('web app guide', api.url(WEB_APP_GUIDE_HREF))}). Install the \`openknowledge\` skill for ${editor} from ${api.link('inkeep/openknowledge-plugins', SKILLS_REPO_URL)}: it teaches the agent to list brains with \`openknowledge brains\` and read and write them with \`openknowledge exec\`. To connect over MCP as well, add an MCP server to ${editor} that runs \`openknowledge mcp\`.`,
  ].join('\n');
}

export function McpInstall({ editor, children }: { editor: string; children?: ReactNode }) {
  if (ISOLATED) {
    return (
      <>
        <p>
          In OpenKnowledge Internal {ISOLATED.id}, choose <strong>{SETUP_MENU}</strong>. Select{' '}
          {editor} and enable its MCP server.
        </p>
        {children}
      </>
    );
  }
  return (
    <>
      <p>There are two ways to connect {editor}, depending on how you run OpenKnowledge:</p>
      <ul>
        <li>
          <strong>Desktop app</strong> (macOS, Windows, Linux). On first launch, look for {editor}{' '}
          in the list of detected tools. Check the MCP server option to connect them. It starts
          unchecked. To reopen setup, choose{' '}
          {/* oxlint-disable-next-line ok/microcopy-ellipsis -- quoting the literal menu label (menu.ts) */}
          <strong>File → Set up OpenKnowledge integrations…</strong>.
        </li>
        <li>
          <strong>Web app / terminal</strong> (any platform, including Intel Macs — see the{' '}
          <a href={WEB_APP_GUIDE_HREF}>web app guide</a>
          ). Install the <code>openknowledge</code> skill for {editor} from{' '}
          <a href={SKILLS_REPO_URL}>inkeep/openknowledge-plugins</a>: it teaches the agent to list
          brains with <code>openknowledge brains</code> and read and write them with{' '}
          <code>openknowledge exec</code>. To connect over MCP as well, add an MCP server to{' '}
          {editor} that runs <code>openknowledge mcp</code>.
        </li>
      </ul>
      {children}
    </>
  );
}
