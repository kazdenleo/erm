/**
 * Глобальные toast и модалки подтверждения/alert — вместо window.alert/confirm.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '../components/common/Modal/Modal';
import { Button } from '../components/common/Button/Button';
import {
  registerUiFeedback,
  appNotify,
  toast as toastFn,
  appConfirm,
  appAlert,
} from '../utils/uiFeedback.js';
import './UiFeedback.css';

const UiFeedbackContext = createContext(null);

const TOAST_MS = 2800;

function guessConfirmTitle(message, options) {
  if (options?.title) return options.title;
  const m = String(message || '');
  if (/удалить/i.test(m)) return 'Подтвердите удаление';
  if (/архив/i.test(m)) return 'Подтвердите действие';
  if (/снять|отмен/i.test(m)) return 'Подтвердите действие';
  return 'Подтверждение';
}

export function UiFeedbackProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const [alertState, setAlertState] = useState(null);
  const [promptState, setPromptState] = useState(null);
  const [promptValue, setPromptValue] = useState('');
  const toastIdRef = useRef(0);
  const confirmResolverRef = useRef(null);
  const alertResolverRef = useRef(null);
  const promptResolverRef = useRef(null);

  const dismissToast = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const toast = useCallback(
    (message, options = {}) => {
      const text = String(message || '').trim();
      if (!text) return;
      const variant = options.variant || 'success';
      const id = ++toastIdRef.current;
      const ms = Number(options.durationMs) > 0 ? Number(options.durationMs) : TOAST_MS;
      setToasts((prev) => [...prev.slice(-4), { id, text, variant }]);
      window.setTimeout(() => dismissToast(id), ms);
    },
    [dismissToast]
  );

  const confirm = useCallback((message, options = {}) => {
    return new Promise((resolve) => {
      if (confirmResolverRef.current) {
        confirmResolverRef.current(false);
        confirmResolverRef.current = null;
      }
      confirmResolverRef.current = resolve;
      setConfirmState({
        message: String(message || ''),
        title: guessConfirmTitle(message, options),
        confirmLabel: options.confirmLabel || 'Да',
        cancelLabel: options.cancelLabel || 'Отмена',
        danger: Boolean(options.danger),
      });
    });
  }, []);

  const alert = useCallback((message, options = {}) => {
    const text = String(message || '').trim();
    if (!text) return Promise.resolve();
    // Короткие статусы — toast; длинные/с переносами — модалка.
    const preferModal =
      options.modal === true || text.length > 180 || text.includes('\n') || options.title;
    if (!preferModal && options.modal !== true) {
      appNotify(text);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      if (alertResolverRef.current) {
        alertResolverRef.current();
        alertResolverRef.current = null;
      }
      alertResolverRef.current = resolve;
      setAlertState({
        message: text,
        title: options.title || 'Сообщение',
      });
    });
  }, []);

  const closeConfirm = useCallback((ok) => {
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    setConfirmState(null);
    if (resolve) resolve(Boolean(ok));
  }, []);

  const closeAlert = useCallback(() => {
    const resolve = alertResolverRef.current;
    alertResolverRef.current = null;
    setAlertState(null);
    if (resolve) resolve();
  }, []);

  const prompt = useCallback((message, defaultValue = '', options = {}) => {
    return new Promise((resolve) => {
      if (promptResolverRef.current) {
        promptResolverRef.current(null);
        promptResolverRef.current = null;
      }
      promptResolverRef.current = resolve;
      setPromptValue(defaultValue == null ? '' : String(defaultValue));
      setPromptState({
        message: String(message || ''),
        title: options.title || 'Ввод',
        confirmLabel: options.confirmLabel || 'ОК',
        cancelLabel: options.cancelLabel || 'Отмена',
      });
    });
  }, []);

  const closePrompt = useCallback((ok) => {
    const resolve = promptResolverRef.current;
    promptResolverRef.current = null;
    const value = promptValue;
    setPromptState(null);
    if (resolve) resolve(ok ? value : null);
  }, [promptValue]);

  useEffect(() => {
    registerUiFeedback({ toast, confirm, alert, prompt });
  }, [toast, confirm, alert, prompt]);

  const api = useMemo(() => ({ toast, confirm, alert, prompt }), [toast, confirm, alert, prompt]);

  return (
    <UiFeedbackContext.Provider value={api}>
      {children}
      {typeof document !== 'undefined'
        ? createPortal(
            <div className="ui-feedback-toasts" aria-live="polite">
              {toasts.map((t) => (
                <div
                  key={t.id}
                  className={`ui-feedback-toast ui-feedback-toast--${t.variant}`}
                  role="status"
                >
                  {t.text}
                </div>
              ))}
            </div>,
            document.body
          )
        : null}
      <Modal
        isOpen={Boolean(confirmState)}
        onClose={() => closeConfirm(false)}
        title={confirmState?.title || 'Подтверждение'}
        size="small"
        closeOnBackdropClick
        closeOnEscape
      >
        <p className="ui-feedback-dialog__text" style={{ whiteSpace: 'pre-wrap', marginTop: 0 }}>
          {confirmState?.message}
        </p>
        <div className="ui-feedback-dialog__actions">
          <Button type="button" variant="secondary" onClick={() => closeConfirm(false)}>
            {confirmState?.cancelLabel || 'Отмена'}
          </Button>
          <Button
            type="button"
            variant={confirmState?.danger ? 'danger' : 'primary'}
            onClick={() => closeConfirm(true)}
          >
            {confirmState?.confirmLabel || 'Да'}
          </Button>
        </div>
      </Modal>
      <Modal
        isOpen={Boolean(alertState)}
        onClose={closeAlert}
        title={alertState?.title || 'Сообщение'}
        size="small"
        closeOnBackdropClick
        closeOnEscape
      >
        <p className="ui-feedback-dialog__text" style={{ whiteSpace: 'pre-wrap', marginTop: 0 }}>
          {alertState?.message}
        </p>
        <div className="ui-feedback-dialog__actions">
          <Button type="button" variant="primary" onClick={closeAlert}>
            ОК
          </Button>
        </div>
      </Modal>
      <Modal
        isOpen={Boolean(promptState)}
        onClose={() => closePrompt(false)}
        title={promptState?.title || 'Ввод'}
        size="small"
        closeOnBackdropClick
        closeOnEscape
      >
        <p className="ui-feedback-dialog__text" style={{ whiteSpace: 'pre-wrap', marginTop: 0 }}>
          {promptState?.message}
        </p>
        <input
          className="form-control"
          style={{ marginTop: 12 }}
          value={promptValue}
          onChange={(e) => setPromptValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              closePrompt(true);
            }
          }}
          autoFocus
        />
        <div className="ui-feedback-dialog__actions">
          <Button type="button" variant="secondary" onClick={() => closePrompt(false)}>
            {promptState?.cancelLabel || 'Отмена'}
          </Button>
          <Button type="button" variant="primary" onClick={() => closePrompt(true)}>
            {promptState?.confirmLabel || 'ОК'}
          </Button>
        </div>
      </Modal>
    </UiFeedbackContext.Provider>
  );
}

/** Показывает текст один раз при смене сообщения. Пустая строка сбрасывает повтор. */
export function useToastMessage(message, variant = 'error') {
  const prev = useRef('');
  useEffect(() => {
    const text = message == null ? '' : String(message).trim();
    if (!text) {
      prev.current = '';
      return;
    }
    if (text === prev.current) return;
    prev.current = text;
    const durationMs = variant === 'success' || variant === 'info' ? 2800 : 5600;
    toastFn(text, { variant, durationMs });
  }, [message, variant]);
}

/** Вместо блока на странице: сообщение уходит в подсказку справа сверху. */
export function ToastOnly({ message, variant = 'error' }) {
  useToastMessage(message, variant);
  return null;
}

export function useUiFeedback() {
  const ctx = useContext(UiFeedbackContext);
  if (!ctx) {
    return {
      toast: toastFn,
      confirm: appConfirm,
      alert: appAlert,
    };
  }
  return ctx;
}
