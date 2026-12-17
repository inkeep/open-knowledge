export type CopyStatus = 'idle' | 'copied' | 'failed';

export const copyLabels: Record<CopyStatus, string> = {
  idle: 'Copy page',
  copied: 'Copied',
  failed: 'Copy failed',
};

async function fetchMarkdownText(markdownPath: string): Promise<string> {
  const res = await fetch(markdownPath);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export function createMarkdownCopy(setStatus: (status: CopyStatus) => void) {
  let latestAttempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function dispose() {
    latestAttempt++;
    clearTimeout(timer);
  }

  async function writeTextFallback(
    clipboard: Clipboard,
    textPromise: Promise<string>,
    attempt: number,
  ): Promise<boolean> {
    const text = await textPromise;
    if (attempt !== latestAttempt) return false;
    await clipboard.writeText(text);
    return attempt === latestAttempt;
  }

  async function copy(markdownPath: string) {
    dispose();
    const attempt = latestAttempt;
    setStatus('idle');
    let result: CopyStatus = 'failed';
    try {
      const clipboard = navigator.clipboard;
      const textPromise = fetchMarkdownText(markdownPath);
      textPromise.catch(() => undefined);

      let wrote = false;
      if (typeof ClipboardItem === 'function' && typeof clipboard.write === 'function') {
        try {
          const blobPromise = textPromise.then((text) => {
            if (attempt !== latestAttempt) throw new Error('stale');
            return new Blob([text], { type: 'text/plain' });
          });
          blobPromise.catch(() => undefined);
          const item = new ClipboardItem({ 'text/plain': blobPromise });
          await clipboard.write([item]);
          wrote = attempt === latestAttempt;
        } catch {
          if (attempt !== latestAttempt) return;
          wrote = await writeTextFallback(clipboard, textPromise, attempt);
        }
      } else {
        wrote = await writeTextFallback(clipboard, textPromise, attempt);
      }

      if (!wrote) return;
      result = 'copied';
    } catch {
      result = 'failed';
    }
    if (attempt !== latestAttempt) return;
    setStatus(result);
    timer = setTimeout(() => setStatus('idle'), 2000);
  }

  return { copy, dispose };
}
