import { CONNECTION_TYPE_HEADER } from './client-version.ts';
import { CLOUD_STARTUP_ANSWER_WAIT_MS, CLOUD_STARTUP_SUFFIX } from './constants/cloud-startup.ts';

export const LAUNCHER_SHELL_META_NAME = 'ok-shell';
export const LAUNCHER_SHELL_META_CONTENT = 'launcher';
export const CLOUD_WEB_SHELL_META_CONTENT = 'cloud-web';
export const CLOUD_WEB_BUILD_META_NAME = 'ok-build';

const BUILD_SHA = /^[0-9a-f]{7,40}$/;
const CLOUD_STARTUP_PANEL =
  /(<div id="root">)<\/div>\s*<template data-ok-cloud-startup-panel="">(.*?)<\/template>/s;

function withMeta(html: string, name: string, content: string): string {
  const meta = `<meta name="${name}" content="${content}">`;
  const head = /<head(?:\s[^>]*)?>/i;
  return head.test(html) ? html.replace(head, (tag) => tag + meta) : meta + html;
}

function metaContent(
  document: Pick<Document, 'querySelector'>,
  name: string,
): string | null | undefined {
  return document.querySelector(`meta[name="${name}"]`)?.getAttribute('content');
}

export function launcherShellHtml(html: string): string {
  return withMeta(html, LAUNCHER_SHELL_META_NAME, LAUNCHER_SHELL_META_CONTENT);
}

export const CLOUD_STARTUP_GLOBAL = '__okCloudStartup';

const STARTUP_BRAIN_PATH = /^(?:\/[A-Za-z0-9_-]{1,63}){2}$/;

export function cloudStartupScript(brainPath: string | undefined): string | undefined {
  if (brainPath === undefined || !STARTUP_BRAIN_PATH.test(brainPath)) return undefined;
  return `(()=>{try{const startup={};const path=${JSON.stringify(brainPath)};const deadline=AbortSignal.timeout(${CLOUD_STARTUP_ANSWER_WAIT_MS});const answer=fetch(path+${JSON.stringify(CLOUD_STARTUP_SUFFIX)},{signal:deadline,credentials:"same-origin",cache:"no-store",headers:{accept:"application/json",${JSON.stringify(CONNECTION_TYPE_HEADER)}:window.okDesktop!==undefined?"desktop":"browser"}}).then((r)=>{startup.respondedAt=performance.now();return r}).catch(()=>null);let socket=null;try{const hex=(n)=>Array.from(crypto.getRandomValues(new Uint8Array(n)),(b)=>b.toString(16).padStart(2,"0")).join("");const traceparent="00-"+hex(16)+"-"+hex(8)+"-01";const s=new WebSocket(location.origin.replace(/^http/,"ws")+path+"/collab?traceparent="+traceparent);s.binaryType="arraybuffer";const received=[];const keep=(e)=>received.push(e);s.addEventListener("message",keep);socket={socket:s,traceparent,received,stop:()=>s.removeEventListener("message",keep)}}catch{}startup.path=path;startup.answer=answer;startup.deadline=deadline;startup.socket=socket;window.${CLOUD_STARTUP_GLOBAL}=startup}catch{}})();`;
}

function withStartupRequest(html: string, brainPath: string | undefined): string {
  const source = cloudStartupScript(brainPath);
  if (source === undefined) return html;
  const script = `<script>${source}</script>`;
  const head = /<head(?:\s[^>]*)?>/i;
  return head.test(html) ? html.replace(head, (tag) => tag + script) : script + html;
}

export function cloudWebShellHtml(html: string, buildSha?: string, brainPath?: string): string {
  const shell = withMeta(
    withStartupRequest(html.replace(CLOUD_STARTUP_PANEL, '$1$2</div>'), brainPath),
    LAUNCHER_SHELL_META_NAME,
    CLOUD_WEB_SHELL_META_CONTENT,
  );
  const build = buildSha?.trim();
  return build !== undefined && BUILD_SHA.test(build)
    ? withMeta(shell, CLOUD_WEB_BUILD_META_NAME, build)
    : shell;
}

export function isLauncherShell(document: Pick<Document, 'querySelector'>): boolean {
  return metaContent(document, LAUNCHER_SHELL_META_NAME) === LAUNCHER_SHELL_META_CONTENT;
}

export function isCloudWebShell(document: Pick<Document, 'querySelector'>): boolean {
  return metaContent(document, LAUNCHER_SHELL_META_NAME) === CLOUD_WEB_SHELL_META_CONTENT;
}

export function cloudWebShellBuild(document: Pick<Document, 'querySelector'>): string | null {
  return metaContent(document, CLOUD_WEB_BUILD_META_NAME) ?? null;
}
