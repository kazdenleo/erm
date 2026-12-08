/**
 * Карточка шага обучения: ссылка на реальный раздел MySell
 * (вместо чужих/фейковых скриншотов).
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { BrandLogo } from '../brand/BrandLogo.jsx';
import { pathForVisual, VISUAL_ROUTES } from '../../pages/Training/content/visualRoutes.js';
import './StepVisual.css';

const LABELS = {
  login: 'Вход',
  password: 'Смена пароля',
  onboarding: 'Онбординг',
  'org-list': 'Организации',
  'warehouse-form': 'Склады',
  integrations: 'Интеграции',
  'api-keys': 'Ключи API',
  sync: 'Синхронизация',
  users: 'Пользователи',
  roles: 'Роли',
  'print-helper': 'Print Helper',
  printers: 'Принтеры',
  'label-types': 'Типы этикеток',
  categories: 'Категории',
  suppliers: 'Поставщики',
  attributes: 'Атрибуты',
  certificates: 'Сертификаты',
  'products-list': 'Товары',
  'product-form': 'Новый товар',
  'product-label': 'Этикетка товара',
  'product-card': 'Карточка товара',
  'bulk-edit': 'Массовое редактирование',
  enrichment: 'Обогащение',
  'card-work': 'Работа с карточками',
  hypotheses: 'Гипотезы',
  'orders-list': 'Заказы',
  'orders-to-assembly': 'К сборке',
  assembly: 'Сборка',
  'assembly-scan': 'Сканирование',
  'assembly-print': 'Печать этикетки',
  shipments: 'Отгрузки',
  customers: 'Клиенты',
  stocks: 'Остатки',
  receipt: 'Приёмка',
  transfer: 'Перемещение',
  inventory: 'Инвентаризация',
  writeoff: 'Списание',
  'return-supplier': 'Возврат поставщику',
  'return-customer': 'Возврат от клиента',
  purchase: 'Закупка',
  'purchase-receipt': 'Приёмка закупки',
  'procurement-forecast': 'Прогноз закупки',
  'address-layout': 'Ячейки',
  'address-move': 'В ячейку',
  'rack-view': 'Стеллаж',
  'fbo-list': 'Поставки FBO',
  'fbo-pack': 'Сборка FBO',
  'fbo-labels': 'Этикетки FBO',
  'fbo-send': 'Отправка FBO',
  prices: 'Цены',
  'price-strategies': 'Стратегии цен',
  'price-history': 'История цен',
  promotions: 'Акции',
  'analytics-sales': 'Аналитика продаж',
  'analytics-ue': 'Юнит-экономика',
  'analytics-ops': 'Операционка',
  'ads-dash': 'Продвижение',
  'ads-campaigns': 'Кампании',
  'ads-auto': 'Автоставки',
  questions: 'Вопросы',
  reviews: 'Отзывы',
  tasks: 'Задачи',
};

export function StepVisual({ id, caption, path: pathProp, image }) {
  const path = pathProp || pathForVisual(id) || VISUAL_ROUTES[id] || null;
  const label = LABELS[id] || caption || 'Раздел MySell';

  if (image) {
    const img = (
      <img src={image} alt={caption || label} className="step-visual__photo" loading="lazy" />
    );
    return (
      <figure className="step-visual step-visual--photo" aria-label={caption || label}>
        {path ? (
          <Link to={path} className="step-visual__photo-link">
            {img}
          </Link>
        ) : (
          img
        )}
        <figcaption className="step-visual__caption">
          {caption || label}
          {path ? (
            <>
              {' · '}
              <Link to={path} className="training-inline-link">
                Открыть раздел
              </Link>
            </>
          ) : null}
        </figcaption>
      </figure>
    );
  }

  const inner = (
    <>
      <div className="step-visual__brand">
        <BrandLogo variant="mark" height={22} />
        <span>MySell</span>
      </div>
      <div className="step-visual__label">{label}</div>
      <div className="step-visual__cta">{path ? 'Открыть раздел →' : 'Раздел в кабинете'}</div>
    </>
  );

  return (
    <figure className="step-visual" aria-label={caption || label}>
      {path ? (
        <Link to={path} className="step-visual__card step-visual__card--link">
          {inner}
        </Link>
      ) : (
        <div className="step-visual__card">{inner}</div>
      )}
      {caption ? <figcaption className="step-visual__caption">{caption}</figcaption> : null}
    </figure>
  );
}
