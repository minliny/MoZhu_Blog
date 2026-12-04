/* Progressive enhancement for pre-rendered pages. */
(function initPageRuntime(global) {
  global.BlogChrome?.initPage();

  async function copyText(text) {
    if (navigator.clipboard && global.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }

  document.querySelectorAll('.copy-btn').forEach((button) => {
    const defaultLabel = button.dataset.defaultLabel || button.textContent.trim() || '复制';
    let resetTimer = null;

    button.addEventListener('click', async () => {
      const code = button.parentElement?.querySelector('code');
      if (!code) return;
      global.clearTimeout(resetTimer);
      try {
        await copyText(code.textContent || '');
        button.textContent = '已复制';
        button.classList.remove('is-failed');
        button.classList.add('is-copied');
      } catch (error) {
        button.textContent = '复制失败';
        button.classList.remove('is-copied');
        button.classList.add('is-failed');
        console.error('[copy] failed', error);
      }
      resetTimer = global.setTimeout(() => {
        button.textContent = defaultLabel;
        button.classList.remove('is-copied', 'is-failed');
      }, 1400);
    });
  });
})(window);
