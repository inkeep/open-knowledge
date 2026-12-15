/* STOP: prepaint-script-plugin.ts serves this file as written, as a classic <script src>. Keep it a classic script: an import or export statement here is a syntax error that stops every step in the file. */
(() => {
  try {
    if (new URLSearchParams(location.search).get('theme') === 'dark')
      document.documentElement.classList.add('dark');
  } catch {}
})();
