import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createAppShellPolicies } from './app-shell-csp.ts';

const BUNDLE = join('/srv', 'ok', 'dist');
const SHELL_POLICY =
  "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' vscode-webview: vscode-file://vscode-app";
const PREVIEW_FRAME_POLICY = "sandbox allow-scripts; frame-ancestors 'self'";

describe('createAppShellPolicies', () => {
  const policyFor = createAppShellPolicies(BUNDLE);

  test('every app page runs only same-origin scripts and WebAssembly and opens inside only the app itself and VS Code panes', () => {
    for (const page of ['index.html', 'uninstall.html', join('assets', 'late.HTM')]) {
      expect(policyFor(join(BUNDLE, page)), page).toBe(SHELL_POLICY);
    }
  });

  test('the HTML preview frame gets the sandbox policy and nothing else does', () => {
    expect(policyFor(join(BUNDLE, 'assets', 'preview-frame.html'))).toBe(PREVIEW_FRAME_POLICY);
    expect(policyFor(join(BUNDLE, 'assets', '.', 'preview-frame.html'))).toBe(PREVIEW_FRAME_POLICY);
    expect(policyFor(join(BUNDLE, 'preview-frame.html'))).toBe(SHELL_POLICY);
    expect(policyFor(join(BUNDLE, 'other', 'assets', 'preview-frame.html'))).toBe(SHELL_POLICY);
  });

  test('files that are not pages get no policy', () => {
    for (const file of ['assets/app.js', 'assets/app-prepaint-abc.js', 'favicon.svg', 'html']) {
      expect(policyFor(join(BUNDLE, file)), file).toBeUndefined();
    }
  });
});
