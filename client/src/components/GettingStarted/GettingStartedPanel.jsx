/**
 * Стартовый чеклист на главной для обычных (не demo) кабинетов.
 * Только ссылки + dismiss в localStorage — без новых API, бизнес-логику не трогает.
 */
import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { useDemoUxContext } from '../../context/DemoUxContext.jsx';
import '../DemoGuide/DemoGuide.css';

const STORAGE_KEY = 'mysell.gettingStarted.dismissed';

const STEPS = [
  {
    id: 'products',
    title: 'Добавьте товары',
    hint: 'Каталог или импорт с маркетплейса',
    to: '/products',
  },
  {
    id: 'integrations',
    title: 'Подключите маркетплейсы',
    hint: 'Ozon, Wildberries или Яндекс Маркет',
    to: '/integrations',
  },
  {
    id: 'orders',
    title: 'Проверьте заказы',
    hint: 'Синхронизация и сборка FBS',
    to: '/orders',
  },
];

function readDismissed() {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function GettingStartedPanel() {
  const { user, isAdmin } = useAuth();
  const { ux } = useDemoUxContext();
  const [dismissed, setDismissed] = useState(readDismissed);

  const show = useMemo(() => {
    if (dismissed || isAdmin) return false;
    // Демо уже имеет свой чеклист
    if (ux?.isDemo) return false;
    const sub = user?.profile?.subscription;
    if (!sub) return false;
    // Показываем в trial и в первые дни после оплаты — пока человек «входит» в продукт
    if (sub.status === 'trial') return true;
    if (sub.status === 'active' && sub.trialEndsAt) {
      const ended = new Date(sub.trialEndsAt).getTime();
      // в течение 14 дней после trial ещё можно показать, если не скрыли
      return Date.now() - ended < 14 * 86400000;
    }
    // Оплаченный кабинет без недавнего trial — не держим чеклист бесконечно
    return false;
  }, [dismissed, isAdmin, ux?.isDemo, user?.profile?.subscription]);

  if (!show) return null;

  const onDismiss = () => {
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      /* ignore */
    }
    setDismissed(true);
  };

  return (
    <div className="demo-guide-panel mb-3" role="region" aria-label="С чего начать">
      <div className="demo-guide-header">
        <div>
          <div className="demo-guide-title">С чего начать</div>
          <div className="demo-guide-sub">Товары → маркетплейсы → заказы</div>
        </div>
        <div className="demo-guide-header-actions">
          <button type="button" className="demo-guide-dismiss" onClick={onDismiss}>
            Скрыть
          </button>
        </div>
      </div>
      <ul className="demo-guide-steps">
        {STEPS.map((s, i) => (
          <li key={s.id}>
            <span className="demo-guide-check" aria-hidden="true">
              {i + 1}
            </span>
            <Link to={s.to} className="demo-guide-step-link">
              {s.title}
            </Link>
            <span className="demo-guide-step-hint">{s.hint}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
