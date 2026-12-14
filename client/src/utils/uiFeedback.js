/**
 * Императивный API уведомлений и подтверждений.
 * Системные window.alert / confirm / prompt не используем: сразу свой toast и модалка.
 */

const TOAST_MS = 2800;

function ensureHost() {
  if (typeof document === 'undefined') return null;
  let host = document.getElementById('ui-feedback-root');
  if (host) return host;
  host = document.createElement('div');
  host.id = 'ui-feedback-root';
  document.body.appendChild(host);
  if (!document.getElementById('ui-feedback-fallback-style')) {
    const style = document.createElement('style');
    style.id = 'ui-feedback-fallback-style';
    style.textContent = `
      .ui-feedback-toasts{position:fixed;z-index:12000;top:16px;right:16px;display:flex;flex-direction:column;align-items:flex-end;gap:8px;pointer-events:none;max-width:min(420px,calc(100vw - 24px));}
      .ui-feedback-toast{padding:12px 22px;border-radius:10px;color:#fff;font-size:15px;font-weight:600;box-shadow:0 8px 24px rgba(15,23,42,.22);text-align:left;white-space:pre-wrap;pointer-events:auto;max-width:100%;}
      .ui-feedback-toast--success{background:#059669;}
      .ui-feedback-toast--error{background:#dc2626;}
      .ui-feedback-toast--warning{background:#b45309;}
      .ui-feedback-toast--info{background:#334155;}
      .ui-feedback-fallback{position:fixed;inset:0;z-index:12050;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.45);padding:16px;}
      .ui-feedback-fallback__card{width:min(440px,100%);background:#fff;color:#111827;border-radius:12px;box-shadow:0 16px 48px rgba(15,23,42,.28);padding:20px 20px 16px;font:500 15px/1.45 system-ui,sans-serif;}
      .ui-feedback-fallback__title{margin:0 0 10px;font-size:16px;font-weight:650;}
      .ui-feedback-fallback__text{margin:0;white-space:pre-wrap;}
      .ui-feedback-fallback__input{width:100%;margin-top:12px;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font:inherit;}
      .ui-feedback-fallback__actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;}
      .ui-feedback-fallback__actions button{padding:8px 14px;border-radius:8px;border:1px solid transparent;font:inherit;font-weight:600;cursor:pointer;}
      .ui-feedback-fallback__cancel{background:#fff;border-color:#d1d5db;color:#111827;}
      .ui-feedback-fallback__ok{background:#2563eb;color:#fff;}
      .ui-feedback-fallback__ok--danger{background:#dc2626;}
    `;
    document.head.appendChild(style);
  }
  return host;
}

function toastHost() {
  const host = ensureHost();
  if (!host) return null;
  let stack = host.querySelector('.ui-feedback-toasts');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'ui-feedback-toasts';
    stack.setAttribute('aria-live', 'polite');
    host.appendChild(stack);
  }
  return stack;
}

function domToast(message, options = {}) {
  const text = message == null ? '' : String(message).trim();
  if (!text) return;
  const stack = toastHost();
  if (!stack) return;
  const variant = ['error', 'info', 'warning'].includes(options.variant) ? options.variant : 'success';
  const el = document.createElement('div');
  el.className = `ui-feedback-toast ui-feedback-toast--${variant}`;
  el.setAttribute('role', 'status');
  el.textContent = text;
  stack.appendChild(el);
  const ms = Number(options.durationMs) > 0 ? Number(options.durationMs) : TOAST_MS;
  window.setTimeout(() => el.remove(), ms);
}

function domDialog({ title, message, confirmLabel, cancelLabel, danger, withInput, defaultValue }) {
  return new Promise((resolve) => {
    const host = ensureHost();
    if (!host) {
      resolve(withInput ? null : false);
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'ui-feedback-fallback';
    wrap.innerHTML = `
      <div class="ui-feedback-fallback__card" role="dialog" aria-modal="true">
        <h2 class="ui-feedback-fallback__title"></h2>
        <p class="ui-feedback-fallback__text"></p>
        ${withInput ? '<input class="ui-feedback-fallback__input" />' : ''}
        <div class="ui-feedback-fallback__actions">
          ${cancelLabel ? '<button type="button" class="ui-feedback-fallback__cancel"></button>' : ''}
          <button type="button" class="ui-feedback-fallback__ok${danger ? ' ui-feedback-fallback__ok--danger' : ''}"></button>
        </div>
      </div>
    `;
    wrap.querySelector('.ui-feedback-fallback__title').textContent = title || 'Сообщение';
    wrap.querySelector('.ui-feedback-fallback__text').textContent = message == null ? '' : String(message);
    const input = wrap.querySelector('input');
    if (input) input.value = defaultValue == null ? '' : String(defaultValue);
    const okBtn = wrap.querySelector('.ui-feedback-fallback__ok');
    const cancelBtn = wrap.querySelector('.ui-feedback-fallback__cancel');
    okBtn.textContent = confirmLabel || 'ОК';
    if (cancelBtn) cancelBtn.textContent = cancelLabel || 'Отмена';

    const finish = (value) => {
      wrap.remove();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') finish(withInput ? null : false);
      if (e.key === 'Enter') finish(withInput ? input.value : true);
    };
    okBtn.addEventListener('click', () => finish(withInput ? input.value : true));
    if (cancelBtn) cancelBtn.addEventListener('click', () => finish(withInput ? null : false));
    wrap.addEventListener('mousedown', (e) => {
      if (e.target === wrap) finish(withInput ? null : false);
    });
    document.addEventListener('keydown', onKey);
    host.appendChild(wrap);
    (input || okBtn).focus();
  });
}

let impl = {
  toast: (message, options) => domToast(message, options),
  confirm: (message, options = {}) =>
    domDialog({
      title: options.title || 'Подтверждение',
      message,
      confirmLabel: options.confirmLabel || 'Да',
      cancelLabel: options.cancelLabel || 'Отмена',
      danger: options.danger === true || /удал/i.test(String(message || '')),
    }),
  alert: (message, options = {}) =>
    domDialog({
      title: options.title || 'Сообщение',
      message,
      confirmLabel: 'ОК',
    }),
  prompt: (message, defaultValue = '', options = {}) =>
    domDialog({
      title: options.title || 'Ввод',
      message,
      confirmLabel: options.confirmLabel || 'ОК',
      cancelLabel: options.cancelLabel || 'Отмена',
      withInput: true,
      defaultValue,
    }),
};

export function registerUiFeedback(next) {
  impl = {
    toast: typeof next?.toast === 'function' ? next.toast : impl.toast,
    confirm: typeof next?.confirm === 'function' ? next.confirm : impl.confirm,
    alert: typeof next?.alert === 'function' ? next.alert : impl.alert,
    prompt: typeof next?.prompt === 'function' ? next.prompt : impl.prompt,
  };
}

const recentToasts = [];

/** Зелёный toast как при сохранении товара; variant: success | error | warning | info */
export function toast(message, options = {}) {
  const text = message == null ? '' : String(message).trim();
  if (!text) return;
  const now = Date.now();
  const dupMs = Number(options.dedupMs) > 0 ? Number(options.dedupMs) : 8000;
  for (let i = recentToasts.length - 1; i >= 0; i -= 1) {
    if (now - recentToasts[i].at > dupMs) recentToasts.splice(i, 1);
  }
  if (recentToasts.some((item) => item.text === text)) return;
  recentToasts.push({ text, at: now });
  impl.toast(text, options);
}

export function toastSuccess(message) {
  toast(message, { variant: 'success' });
}

export function toastError(message) {
  toast(message, { variant: 'error', durationMs: 5600 });
}

export function toastWarning(message) {
  toast(message, { variant: 'warning', durationMs: 5600 });
}

/** Наше модальное подтверждение. Возвращает Promise<boolean>. */
export function appConfirm(message, options = {}) {
  return impl.confirm(message == null ? '' : String(message), options);
}

/** Наш alert (модалка с «ОК»). Promise<void>. */
export function appAlert(message, options = {}) {
  return impl.alert(message == null ? '' : String(message), options);
}

/** Эвристика: alert с «ошибк» → красный toast, «сохран»/успех → зелёный, иначе info. */
export function appNotify(message) {
  const text = message == null ? '' : String(message);
  const lower = text.toLowerCase();
  if (/ошиб|error|не удалось|нельзя|укажите/.test(lower)) {
    toastError(text);
    return;
  }
  if (/сохран|успеш|готово|создан|удалён|удален|принят|обновл|отправлен/.test(lower)) {
    toastSuccess(text);
    return;
  }
  toast(text, { variant: 'info' });
}

/** Наш prompt (модалка с полем ввода). Promise<string|null>. */
export function appPrompt(message, defaultValue = '', options = {}) {
  return impl.prompt(message == null ? '' : String(message), defaultValue, options);
}

/** Перехват window.alert: короткие статусы — toast, длинные тексты — наша модалка. */
function installBrowserDialogPatch() {
  if (typeof window === 'undefined' || window.__mysellDialogPatch) return;
  window.__mysellDialogPatch = true;

  window.alert = (message) => {
    const text = message == null ? '' : String(message);
    if (!text.trim()) return;
    if (text.length > 180 || text.includes('\n')) {
      void appAlert(text);
      return;
    }
    appNotify(text);
  };
}

installBrowserDialogPatch();
