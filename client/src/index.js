/**
 * Index
 * Точка входа React приложения
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/index.css';
import './styles/architectui-overrides.css';
import './styles/calm-ui.css';
import { installNavigationClickPointerTracking } from './utils/navigationClick.js';
import { installCalmSelectionMotion } from './utils/calmSelectionMotion.js';

installNavigationClickPointerTracking();
installCalmSelectionMotion();

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
