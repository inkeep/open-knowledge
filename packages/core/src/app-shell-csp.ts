import { extname, resolve } from 'node:path';

// WARN: packages/app ships this page as public/assets/preview-frame.html and loads it from preview-iframe-header.ts; keep the paths in step.
const PREVIEW_FRAME_FILE = 'assets/preview-frame.html';

const PREVIEW_FRAME_CSP = "sandbox allow-scripts; frame-ancestors 'self'";

const APP_SHELL_CSP = [
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self' vscode-webview: vscode-file://vscode-app",
].join('; ');

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

export function createAppShellPolicies(bundleDir: string): (file: string) => string | undefined {
  const previewFrame = resolve(bundleDir, PREVIEW_FRAME_FILE);
  return (file) => {
    if (!HTML_EXTENSIONS.has(extname(file).toLowerCase())) return undefined;
    return resolve(file) === previewFrame ? PREVIEW_FRAME_CSP : APP_SHELL_CSP;
  };
}
