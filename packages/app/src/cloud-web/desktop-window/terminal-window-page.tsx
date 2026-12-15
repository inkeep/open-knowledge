import { TerminalWindowRoot } from '@/components/desktop-root-app';
import { installDesktopWindowClients } from './start-desktop-window';

const bridge = window.okDesktop;
if (bridge === undefined) throw new Error('A terminal window page loaded without its bridge.');

installDesktopWindowClients(bridge, {
  fetch: (url, init) => window.fetch(url, init),
  WebSocket: window.WebSocket,
});

const terminalWindow = <TerminalWindowRoot bridge={bridge} />;

export function TerminalWindowPage() {
  return terminalWindow;
}
