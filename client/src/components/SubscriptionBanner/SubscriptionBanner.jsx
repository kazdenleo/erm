import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import './SubscriptionBanner.css';

function formatRuDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return String(iso);
  }
}

export function SubscriptionBanner() {
  const { user, isAdmin } = useAuth();
  const sub = user?.profile?.subscription;

  const view = useMemo(() => {
    if (isAdmin || !sub) return null;
    if (sub.status === 'trial' && sub.trialEndsAt) {
      const end = new Date(sub.trialEndsAt).getTime();
      const daysLeft = Math.max(0, Math.ceil((end - Date.now()) / 86400000));
      return {
        tone: 'info',
        text: `Пробный период: ещё ${daysLeft} дн. (до ${formatRuDate(sub.trialEndsAt)})`,
      };
    }
    if (sub.status === 'past_due' || sub.writeAllowed === false) {
      return {
        tone: 'warn',
        text: 'Подписка закончилась — данные доступны для просмотра. Чтобы снова вносить изменения, выберите тариф.',
      };
    }
    if (sub.status === 'suspended') {
      return {
        tone: 'danger',
        text: 'Аккаунт приостановлен. Обратитесь в поддержку.',
      };
    }
    return null;
  }, [sub, isAdmin]);

  if (!view) return null;

  return (
    <div className={`sub-banner sub-banner--${view.tone}`} role="status">
      <span>{view.text}</span>
      <span className="sub-banner__links">
        <Link to="/pricing">Тарифы</Link>
        {view.tone !== 'info' ? <Link to="/support">Поддержка</Link> : null}
      </span>
    </div>
  );
}
