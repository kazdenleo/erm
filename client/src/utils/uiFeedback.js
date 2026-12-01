/**
 * Императивный API уведомлений/подтверждений (наш UI, без window.alert/confirm).
 * Провайдер UiFeedbackProvider регистрирует реализацию при монтировании.
 */

function nativeConfirm(message) {
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    return window.confirm(message == null ? '' : String(message));
  }
  return false;
}

function nativeAlert(message) {
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(message == null ? '' : String(message));
    return;
  }
  if (typeof console !== 'undefined') console.warn('[uiFeedback.alert]', message);
}

function nativePrompt(message, defaultValue = '') {
  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    return window.prompt(
      message == null ? '' : String(message),
      defaultValue == null ? '' : String(defaultValue)
    );
  }
  return null;
}

let impl = {
  toast: (message) => {
    if (typeof console !== 'undefined') console.warn('[uiFeedback]', message);
  },
  // Fallback, если UiFeedbackProvider ещё не смонтирован (старый бандл / ошибка обёртки).
  confirm: async (message) => nativeConfirm(message),
  alert: async (message) => {
    nativeAlert(message);
  },
  prompt: async (message, defaultValue = '') => nativePrompt(message, defaultValue),
};

export function registerUiFeedback(next) {
  impl = {
    toast: typeof next?.toast === 'function' ? next.toast : impl.toast,
    confirm: typeof next?.confirm === 'function' ? next.confirm : impl.confirm,
    alert: typeof next?.alert === 'function' ? next.alert : impl.alert,
    prompt: typeof next?.prompt === 'function' ? next.prompt : impl.prompt,
  };
}

/** Зелёный toast как при сохранении товара; variant: success | error | info */
export function toast(message, options = {}) {
  const text = message == null ? '' : String(message);
  if (!text.trim()) return;
  impl.toast(text, options);
}

export function toastSuccess(message) {
  toast(message, { variant: 'success' });
}

export function toastError(message) {
  toast(message, { variant: 'error' });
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
  if (/ошиб|error|не удалось|нельзя/.test(lower)) {
    toastError(text);
    return;
  }
  if (/сохран|успеш|готово|создан|удалён|удален|принят|обновл/.test(lower)) {
    toastSuccess(text);
    return;
  }
  toast(text, { variant: 'info' });
}

/** Наш prompt (модалка с полем ввода). Promise<string|null>. */
export function appPrompt(message, defaultValue = '', options = {}) {
  return impl.prompt(message == null ? '' : String(message), defaultValue, options);
}
