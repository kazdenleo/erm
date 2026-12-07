/**
 * Поднавигация раздела «Поставки FBO»
 */

import React from 'react';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { isProfileFbsToFboEnabled } from '../../utils/profileFlags.js';
import './FboSuppliesSubNav.css';

const TABS = [
  { to: '/stock-levels/fbo-supplies', label: 'Поставки', end: true },
  { to: '/stock-levels/fbo-supplies/forecasting', label: 'Прогнозирование поставок', end: false },
  { to: '/stock-levels/fbo-supplies/fbs-candidates', label: 'С FBS на склад', end: false, fbsToFbo: true },
];

export function FboSuppliesSubNav() {
  const { user } = useAuth();
  const showFbsToFbo = isProfileFbsToFboEnabled(user?.profile);
  const tabs = TABS.filter((tab) => !tab.fbsToFbo || showFbsToFbo);
  return (
    <nav className="fbo-supplies-subnav" aria-label="Раздел поставок FBO">
      {tabs.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end}
          className={({ isActive }) =>
            `fbo-supplies-subnav__link${isActive ? ' fbo-supplies-subnav__link--active' : ''}`
          }
        >
          {tab.label}
        </NavLink>
      ))}
    </nav>
  );
}
