/* STOP: prepaint-script-plugin.ts serves this file as written, as a classic <script src>. Keep it a classic script: an import or export statement here is a syntax error that stops every step in the file. */
(() => {
  let mode = 'wysiwyg';
  try {
    const raw = localStorage.getItem('ok-editor-mode-v1');
    if (raw === 'wysiwyg' || raw === 'source') mode = raw;
  } catch {}
  window.__OK_EDITOR_MODE__ = mode;
})();
(() => {
  const isMode = (v) => v === 'light' || v === 'dark' || v === 'system';
  const isThemeId = (v) => typeof v === 'string' && /^[a-z0-9-]{1,32}$/.test(v);
  let pref = 'system';
  try {
    const r = localStorage.getItem('ok-theme-v1');
    if (isMode(r)) pref = r;
  } catch {}
  let slots = null;
  try {
    const raw = localStorage.getItem('ok-color-theme-pair-v1');
    if (raw) {
      const o = JSON.parse(raw);
      if (o?.light && o?.dark) {
        slots = o;
        if (isMode(o.pref)) pref = o.pref;
      }
    }
  } catch {}
  let dark = pref === 'dark';
  if (pref === 'system') {
    try {
      dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {}
  }
  let ct = null;
  let slot = null;
  if (slots) {
    slot = dark ? slots.dark : slots.light;
    if (isThemeId(slot?.id)) {
      dark = !!slot.dark;
      if (slot.id !== 'default') ct = slot.id;
    }
  }
  let runtimeCss = null;
  if (ct?.startsWith('saved-')) {
    if (typeof slot?.css === 'string' && slot.css) runtimeCss = slot.css;
    if (!runtimeCss) ct = null;
  }
  if (dark) document.documentElement.classList.add('dark');
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', dark ? '__OK_CHROME_BG_DARK__' : '__OK_CHROME_BG_LIGHT__');
  if (ct) document.documentElement.setAttribute('data-color-theme', ct);
  if (runtimeCss) {
    const s = document.createElement('style');
    s.id = 'ok-saved-theme';
    s.textContent = runtimeCss;
    document.head.appendChild(s);
  }
  if (window.okDesktop) {
    document.documentElement.classList.add('electron-mode');
    document.documentElement.classList.add(`electron-platform-${window.okDesktop.platform}`);
  }
})();
(() => {
  try {
    const raw = localStorage.getItem('ok-language-v1');
    if (!raw) return;
    const o = JSON.parse(raw);
    if (typeof o?.locale !== 'string' || !/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{2,8})*$/.test(o.locale))
      return;
    document.documentElement.lang = o.locale;
    document.documentElement.dir = o.dir === 'rtl' ? 'rtl' : 'ltr';
  } catch {}
})();
(() => {
  if (window.okDesktop || !document.querySelector('meta[name="ok-shell"][content="cloud-web"]'))
    return;

  const entry = document.currentScript?.dataset.entry;
  if (!entry) return;

  const entryUrl = new URL(entry, document.baseURI).href;
  const onStartupResult = (event) => {
    const script = event.target;
    if (
      !event.isTrusted ||
      !(script instanceof HTMLScriptElement) ||
      script.type !== 'module' ||
      script.src !== entryUrl
    )
      return;

    document.removeEventListener('load', onStartupResult, true);
    document.removeEventListener('error', onStartupResult, true);
    if (event.type === 'load') return;

    const retry = document.createElement('script');
    for (const name of ['type', 'crossorigin', 'integrity', 'referrerpolicy', 'fetchpriority']) {
      const value = script.getAttribute(name);
      if (value !== null) retry.setAttribute(name, value);
    }
    retry.nonce = script.nonce;
    retry.dataset.okStartupRetry = '';
    retry.src = script.src;
    retry.addEventListener('error', (retryError) => {
      if (!retryError.isTrusted || retryError.target !== retry) return;

      const template = document.getElementById('ok-cloud-startup-recovery');
      const panel = document.getElementById('ok-cloud-startup-panel');
      if (template instanceof HTMLTemplateElement && panel) {
        const copy = JSON.parse(template.dataset.messages);
        const { lang, dir } = document.documentElement;
        const locale = Object.hasOwn(copy, lang) ? lang : 'en';
        const reload = template.content.firstElementChild.cloneNode(true);
        panel.className = template.dataset.panelClass;
        panel.lang = locale;
        panel.dir = locale === lang ? dir : 'ltr';
        reload.textContent = copy[locale].reload;
        reload.addEventListener('click', () => window.location.reload());
        panel.append(reload);
        panel.querySelector('[role="status"]').textContent = copy[locale].status;
      }
    });
    document.head.append(retry);
  };

  document.addEventListener('load', onStartupResult, true);
  document.addEventListener('error', onStartupResult, true);
})();
