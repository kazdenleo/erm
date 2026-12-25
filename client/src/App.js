/**
 * App Component
 * Главный компонент приложения
 */

import React from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import { UiFeedbackProvider } from './context/UiFeedbackContext.jsx';
import {
  isProfileKitsEnabled,
  isProfilePrivateOrdersEnabled,
  isProfileProductionEnabled,
} from './utils/profileFlags.js';
import { ProtectedRoute } from './components/ProtectedRoute.jsx';
import { ErrorBoundary } from './components/common/ErrorBoundary/ErrorBoundary.jsx';
import { Layout } from './components/layout/Layout/Layout';
import { Login } from './pages/Login/Login';
import { ForgotPassword } from './pages/Login/ForgotPassword.jsx';
import { ResetPassword } from './pages/Login/ResetPassword.jsx';
import { PublicRegister } from './pages/Register/PublicRegister.jsx';
import { FirstLoginChangePassword } from './pages/FirstLoginChangePassword/FirstLoginChangePassword.jsx';
import { Landing } from './pages/Landing/Landing.jsx';
import { DemoRequest } from './pages/Demo/DemoRequest.jsx';
import { OnlineStoreAdmin } from './pages/OnlineStore/OnlineStoreAdmin.jsx';
import { Storefront, StorefrontByHost } from './pages/Storefront/Storefront.jsx';
import { OfferPage, PrivacyPage } from './pages/Legal/LegalDocument.jsx';
import { Pricing } from './pages/Billing/Pricing.jsx';
import { Onboarding } from './pages/Onboarding/Onboarding.jsx';
import { Home } from './pages/Home/Home';
import { AnalyticsLayout } from './pages/Analytics/AnalyticsLayout';
import { AnalyticsHub } from './pages/Analytics/AnalyticsHub';
import { SalesAnalytics } from './pages/Analytics/SalesAnalytics/SalesAnalytics';
import { FboSalesAnalytics } from './pages/Analytics/FboSalesAnalytics/FboSalesAnalytics';
import { CategorySalesAnalytics } from './pages/Analytics/CategorySalesAnalytics/CategorySalesAnalytics';
import { AbcSalesAnalytics } from './pages/Analytics/AbcSalesAnalytics/AbcSalesAnalytics';
import { ProductDynamics } from './pages/Analytics/ProductDynamics/ProductDynamics';
import { ProductTurnover } from './pages/Analytics/ProductTurnover/ProductTurnover';
import { MarketplaceStocks } from './pages/Analytics/MarketplaceStocks/MarketplaceStocks';
import { LostRevenue } from './pages/Analytics/LostRevenue/LostRevenue';
import { ReturnsAnalytics } from './pages/Analytics/ReturnsAnalytics/ReturnsAnalytics';
import { DeadStock } from './pages/Analytics/DeadStock/DeadStock';
import { Penalties } from './pages/Analytics/Penalties/Penalties';
import { EmployeeMetrics } from './pages/Analytics/EmployeeMetrics/EmployeeMetrics';
import { Pnl } from './pages/Analytics/Pnl/Pnl';
import { UnitEconomics } from './pages/Analytics/UnitEconomics/UnitEconomics';
import { Rnp } from './pages/Analytics/Rnp/Rnp';
import { Reconciliation } from './pages/Analytics/Reconciliation/Reconciliation';
import { CardWork } from './pages/Analytics/CardWork/CardWork';
import { CardWorkLayout } from './pages/Analytics/CardWork/CardWorkLayout';
import { Hypotheses } from './pages/Analytics/Hypotheses/Hypotheses';
import { Products } from './pages/Products/Products';
import { ProductsBulkEdit } from './pages/Products/ProductsBulkEdit';
import { ProductCard } from './pages/Products/ProductCard';
import { ProductEnrichment } from './pages/Products/ProductEnrichment';
import { Warehouses } from './pages/Warehouses/Warehouses';
import { Suppliers } from './pages/Suppliers/Suppliers';
import { SupplierSettlements } from './pages/Suppliers/SupplierSettlements';
import { Orders } from './pages/Orders/Orders';
import { Customers } from './pages/Customers/Customers';
import { CustomerDetail } from './pages/Customers/CustomerDetail';
import { Questions } from './pages/Questions/Questions';
import { Reviews } from './pages/Reviews/Reviews';
import { OrderDetail } from './pages/Orders/OrderDetail';
import { Shipments } from './pages/Shipments/Shipments';
import { TransportTrips } from './pages/Transport/TransportTrips';
import { TransportTripDetail } from './pages/Transport/TransportTripDetail';
import { Assembly } from './pages/Assembly/Assembly';
import { Production } from './pages/Production/Production';
import { PrintLabel } from './pages/PrintLabel/PrintLabel.jsx';
import { PrintProductLabel } from './pages/PrintProductLabel/PrintProductLabel.jsx';
import { PrintProductLabelsBatch } from './pages/PrintProductLabel/PrintProductLabelsBatch.jsx';
import { StockLevelsLayout } from './pages/StockLevels/StockLevelsLayout';
import { WarehouseStocks } from './pages/StockLevels/WarehouseStocks';
import { AddressStorage } from './pages/AddressStorage/AddressStorage';
import { Purchases } from './pages/StockLevels/Purchases';
import { EdoInbox } from './pages/StockLevels/EdoInbox';
import { ChestnyZnakMarking } from './pages/StockLevels/ChestnyZnakMarking';
import { FboSupplies } from './pages/FboSupplies/FboSupplies';
import { FboSupplyDetail } from './pages/FboSupplies/FboSupplyDetail';
import { FboSupplyForecast } from './pages/FboSupplies/FboSupplyForecast';
import { FbsToFboCandidates } from './pages/FboSupplies/FbsToFboCandidates';
import { FboPurchaseCalculation } from './pages/FboSupplies/FboPurchaseCalculation';
import { ProcurementForecast } from './pages/StockLevels/ProcurementForecast/ProcurementForecast';
import { Integrations } from './pages/Integrations/Integrations';
import { Notifications } from './pages/Notifications/Notifications';
import { Categories } from './pages/Categories/Categories';
import { Brands } from './pages/Brands/Brands';
import { Tasks } from './pages/Tasks/Tasks';
import { Prices } from './pages/Prices/Prices';
import { AdsLayout } from './pages/Ads/AdsLayout';
import { AdsDashboard } from './pages/Ads/AdsDashboard';
import { AdsCampaigns } from './pages/Ads/AdsCampaigns';
import { AdsAutomation } from './pages/Ads/AdsAutomation';
import { PricingStrategies } from './pages/Prices/PricingStrategies';
import { PricePromotions } from './pages/Prices/PricePromotions';
import { PriceHistory } from './pages/Prices/PriceHistory';
import { PricesSettings } from './pages/Prices/PricesSettings';
import { Settings } from './pages/Settings/Settings';
import { Attributes } from './pages/Settings/Attributes';
import { Certificates } from './pages/Settings/Certificates';
import { Labels } from './pages/Settings/Labels';
import { MobileApp } from './pages/Settings/MobileApp';
import { RichContentConstructor } from './pages/Settings/RichContentConstructor.jsx';
import { VideoCoverConstructor } from './pages/Settings/VideoCoverConstructor.jsx';
import { ContentSettingsLayout } from './pages/Settings/ContentSettings.jsx';
import { Organizations } from './pages/Organizations/Organizations';
import { SettingsUsers } from './pages/Settings/Users/Users';
import { Admin } from './pages/Admin/Admin';
import { Cabinet } from './pages/Cabinet/Cabinet';
import { Support } from './pages/Support/Support';
import { Training } from './pages/Training/Training.jsx';
import { TrainingTourProvider } from './context/TrainingTourContext.jsx';
import { DemoUxProvider } from './context/DemoUxContext.jsx';
import { PlatformLayout } from './platform/PlatformLayout.jsx';
import { PlatformRoute } from './platform/PlatformRoute.jsx';
import { PlatformInquiries } from './platform/PlatformInquiries.jsx';
import { PlatformMarketplaceNotifications } from './platform/PlatformMarketplaceNotifications.jsx';
import { PlatformMarketplaceNews } from './platform/PlatformMarketplaceNews.jsx';
import { PlatformAdmins } from './platform/PlatformAdmins.jsx';
import { PlatformAnalytics } from './platform/PlatformAnalytics.jsx';
import { MarketplaceNews } from './pages/MarketplaceNews/MarketplaceNews';
import './App.css';
import './styles/mp-badges.css';
import './styles/erp-filter-bar.css';
import './styles/mobile.css';

function ProductionRoute() {
  const { profile } = useAuth();
  const enabled = isProfileProductionEnabled(profile) && isProfileKitsEnabled(profile);
  if (!enabled) {
    return <Navigate to="/stock-levels/warehouse" replace />;
  }
  return (
    <Layout>
      <Production />
    </Layout>
  );
}

function PrivateOrdersRoute({ children }) {
  const { profile } = useAuth();
  if (!isProfilePrivateOrdersEnabled(profile)) {
    return <Navigate to="/orders" replace />;
  }
  return <Layout>{children}</Layout>;
}

function ProductEnrichmentRoute() {
  return (
    <Layout>
      <ProductEnrichment />
    </Layout>
  );
}

/** Корень сайта: гости видят лендинг, авторизованные — главную MySell */
function HomeOrLanding() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div
        className="loading-screen"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}
      >
        Загрузка...
      </div>
    );
  }
  if (!user) {
    return <Landing />;
  }
  return (
    <ProtectedRoute>
      <Layout>
        <Home />
      </Layout>
    </ProtectedRoute>
  );
}

/** Тарифы: гостям — без Layout; авторизованным — в кабинете. */
function PricingRoute() {
  const { isAuthenticated, loading } = useAuth();
  if (loading) {
    return (
      <div className="login-page">
        <div className="login-card card">Загрузка…</div>
      </div>
    );
  }
  if (isAuthenticated) {
    return (
      <ProtectedRoute>
        <Layout>
          <Pricing />
        </Layout>
      </ProtectedRoute>
    );
  }
  return <Pricing />;
}

/** Редирект со старых URL /fbo-supplies → /stock-levels/fbo-supplies */
function RedirectFboLegacy() {
  const { pathname, search, hash } = useLocation();
  const rest = pathname.replace(/^\/fbo-supplies/, '') || '';
  return <Navigate to={`/stock-levels/fbo-supplies${rest}${search}${hash}`} replace />;
}

/** Редирект /products/rich-content и /settings/rich-content → /settings/content/rich-content */
function RedirectRichContent() {
  const { search, hash } = useLocation();
  return <Navigate to={`/settings/content/rich-content${search}${hash}`} replace />;
}

/** Редирект /products/video-cover и /settings/video-cover → /settings/content/video-cover */
function RedirectVideoCover() {
  const { search, hash } = useLocation();
  return <Navigate to={`/settings/content/video-cover${search}${hash}`} replace />;
}

/** Хосты платформы ERP (не витрина на своём домене). */
function isPlatformHostname(hostname = typeof window !== 'undefined' ? window.location.hostname : '') {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h === '127.0.0.1') return true;
  return /(^|\.)mysell\.su$|(^|\.)dttrade\.ru$/.test(h);
}

function App() {
  const customStoreHost =
    typeof window !== 'undefined' && !isPlatformHostname(window.location.hostname);

  return (
    <BrowserRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <ErrorBoundary>
        <AuthProvider>
          <UiFeedbackProvider>
          <DemoUxProvider>
          <TrainingTourProvider>
          {customStoreHost ? (
          <Routes>
            <Route path="/*" element={<StorefrontByHost />} />
          </Routes>
          ) : (
          <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/platform-login" element={<Navigate to="/login" replace />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/register" element={<PublicRegister />} />
          <Route path="/demo" element={<DemoRequest />} />
          <Route path="/s/:slug/*" element={<Storefront />} />
          <Route path="/offer" element={<OfferPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route
            path="/pricing"
            element={
              <PricingRoute />
            }
          />
          <Route
            path="/onboarding"
            element={
              <ProtectedRoute>
                <Onboarding />
              </ProtectedRoute>
            }
          />
          <Route
            path="/first-login-change-password"
            element={
              <ProtectedRoute>
                <FirstLoginChangePassword />
              </ProtectedRoute>
            }
          />
          <Route path="/" element={<HomeOrLanding />} />
          <Route
            path="/card-work"
            element={
              <ProtectedRoute>
                <Layout>
                  <CardWorkLayout />
                </Layout>
              </ProtectedRoute>
            }
          >
            <Route index element={<CardWork />} />
            <Route path="hypotheses" element={<Hypotheses />} />
          </Route>
          <Route path="/analytics" element={<ProtectedRoute><Layout><AnalyticsLayout /></Layout></ProtectedRoute>}>
            <Route index element={<AnalyticsHub />} />
            <Route path="sales" element={<SalesAnalytics />} />
            <Route path="fbo-sales" element={<FboSalesAnalytics />} />
            <Route path="categories" element={<CategorySalesAnalytics />} />
            <Route path="abc" element={<AbcSalesAnalytics />} />
            <Route path="dynamics" element={<ProductDynamics />} />
            <Route path="mp-stocks" element={<MarketplaceStocks />} />
            <Route path="turnover" element={<ProductTurnover />} />
            <Route path="lost-revenue" element={<LostRevenue />} />
            <Route path="returns" element={<ReturnsAnalytics />} />
            <Route path="dead-stock" element={<DeadStock />} />
            <Route path="penalties" element={<Penalties />} />
            <Route path="employees" element={<EmployeeMetrics />} />
            <Route path="unit-economics" element={<UnitEconomics />} />
            <Route path="rnp" element={<Rnp />} />
            <Route path="reconciliation" element={<Reconciliation />} />
            <Route path="pnl" element={<Pnl />} />
            <Route path="card-work" element={<Navigate to="/card-work" replace />} />
            <Route path="hypotheses" element={<Navigate to="/card-work/hypotheses" replace />} />
          </Route>
          <Route path="/admin" element={<Navigate to="/login" replace />} />
          <Route path="/accounts" element={<Navigate to="/platform/accounts" replace />} />
          <Route
            path="/platform"
            element={
              <ProtectedRoute>
                <PlatformRoute>
                  <PlatformLayout />
                </PlatformRoute>
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/platform/accounts" replace />} />
            <Route path="accounts" element={<Admin />} />
            <Route path="analytics" element={<PlatformAnalytics />} />
            <Route path="admins" element={<PlatformAdmins />} />
            <Route path="inquiries" element={<PlatformInquiries />} />
            <Route path="news" element={<PlatformMarketplaceNews />} />
            <Route path="notifications" element={<PlatformMarketplaceNotifications />} />
          </Route>
          <Route path="/cabinet" element={<ProtectedRoute><Layout><Cabinet /></Layout></ProtectedRoute>} />
          <Route path="/support" element={<ProtectedRoute><Layout><Support /></Layout></ProtectedRoute>} />
          <Route path="/marketplace-news" element={<ProtectedRoute><Layout><MarketplaceNews /></Layout></ProtectedRoute>} />
          <Route path="/training/:lessonId" element={<ProtectedRoute><Layout><Training /></Layout></ProtectedRoute>} />
          <Route path="/training" element={<ProtectedRoute><Layout><Training /></Layout></ProtectedRoute>} />
          <Route path="/products/enrichment" element={<ProtectedRoute><ProductEnrichmentRoute /></ProtectedRoute>} />
          <Route path="/products/bulk-edit" element={<ProtectedRoute><Layout><ProductsBulkEdit /></Layout></ProtectedRoute>} />
          <Route path="/products/rich-content" element={<RedirectRichContent />} />
          <Route path="/products/video-cover" element={<RedirectVideoCover />} />
          <Route path="/products/new" element={<ProtectedRoute><Layout><ProductCard /></Layout></ProtectedRoute>} />
          <Route path="/products/:productId" element={<ProtectedRoute><Layout><ProductCard /></Layout></ProtectedRoute>} />
          <Route path="/products" element={<ProtectedRoute><Layout><Products /></Layout></ProtectedRoute>} />
          <Route path="/stock-levels" element={<ProtectedRoute><Layout><StockLevelsLayout /></Layout></ProtectedRoute>}>
            <Route index element={<Navigate to="/stock-levels/warehouse" replace />} />
            <Route path="suppliers" element={<Navigate to="/stock-levels/warehouse" replace />} />
            <Route path="warehouse" element={<WarehouseStocks />} />
            <Route path="purchases/forecast" element={<ProcurementForecast />} />
            <Route path="purchases/:purchaseId/receipts/:receiptId" element={<Purchases />} />
            <Route path="purchases/:purchaseId" element={<Purchases />} />
            <Route path="purchases" element={<Purchases />} />
            <Route path="edo" element={<EdoInbox />} />
            <Route path="marking" element={<ChestnyZnakMarking />} />
            <Route path="address-storage" element={<AddressStorage />} />
            <Route path="fbo-supplies/purchase-calc" element={<FboPurchaseCalculation />} />
            <Route path="fbo-supplies/forecasting" element={<FboSupplyForecast />} />
            <Route path="fbo-supplies/fbs-candidates" element={<FbsToFboCandidates />} />
            <Route path="fbo-supplies/:id" element={<FboSupplyDetail />} />
            <Route path="fbo-supplies" element={<FboSupplies />} />
            <Route path="problems" element={<Navigate to="/stock-levels/warehouse" replace />} />
          </Route>
          <Route path="/warehouses" element={<ProtectedRoute><Layout><Warehouses /></Layout></ProtectedRoute>} />
          <Route path="/suppliers" element={<ProtectedRoute><Layout><Suppliers /></Layout></ProtectedRoute>} />
          <Route path="/suppliers/:supplierId/settlements" element={<ProtectedRoute><Layout><SupplierSettlements /></Layout></ProtectedRoute>} />
          <Route path="/orders" element={<ProtectedRoute><Layout><Orders /></Layout></ProtectedRoute>} />
          <Route path="/customers" element={<ProtectedRoute><PrivateOrdersRoute><Customers /></PrivateOrdersRoute></ProtectedRoute>} />
          <Route path="/customers/:customerId" element={<ProtectedRoute><PrivateOrdersRoute><CustomerDetail /></PrivateOrdersRoute></ProtectedRoute>} />
          <Route path="/online-store" element={<Navigate to="/settings/online-store" replace />} />
          <Route path="/questions" element={<ProtectedRoute><Layout><Questions /></Layout></ProtectedRoute>} />
          <Route path="/reviews" element={<ProtectedRoute><Layout><Reviews /></Layout></ProtectedRoute>} />
          <Route path="/returns" element={<Navigate to="/stock-levels/warehouse?op=return_customer" replace />} />
          <Route path="/wb-returns" element={<Navigate to="/stock-levels/warehouse?op=return_customer" replace />} />
          <Route path="/orders/:marketplace/:orderId" element={<ProtectedRoute><Layout><OrderDetail /></Layout></ProtectedRoute>} />
          <Route path="/shipments" element={<ProtectedRoute><Layout><Shipments /></Layout></ProtectedRoute>} />
          <Route path="/transport" element={<ProtectedRoute><Layout><TransportTrips /></Layout></ProtectedRoute>} />
          <Route path="/transport/:tripId" element={<ProtectedRoute><Layout><TransportTripDetail /></Layout></ProtectedRoute>} />
          <Route path="/fbo-supplies/*" element={<ProtectedRoute><RedirectFboLegacy /></ProtectedRoute>} />
          <Route path="/assembly" element={<ProtectedRoute><Layout><Assembly /></Layout></ProtectedRoute>} />
          <Route path="/production" element={<ProtectedRoute><ProductionRoute /></ProtectedRoute>} />
          <Route path="/print/label/:orderId" element={<ProtectedRoute><PrintLabel /></ProtectedRoute>} />
          <Route path="/print/product-label/:productId" element={<ProtectedRoute><PrintProductLabel /></ProtectedRoute>} />
          <Route path="/print/product-labels-batch" element={<ProtectedRoute><PrintProductLabelsBatch /></ProtectedRoute>} />
          <Route path="/categories" element={<ProtectedRoute><Layout><Categories /></Layout></ProtectedRoute>} />
          <Route path="/brands" element={<ProtectedRoute><Layout><Brands /></Layout></ProtectedRoute>} />
          <Route path="/tasks" element={<ProtectedRoute><Layout><Tasks /></Layout></ProtectedRoute>} />
          <Route path="/prices" element={<ProtectedRoute><Layout><Prices /></Layout></ProtectedRoute>} />
          <Route
            path="/ads"
            element={
              <ProtectedRoute>
                <Layout>
                  <AdsLayout />
                </Layout>
              </ProtectedRoute>
            }
          >
            <Route index element={<AdsDashboard />} />
            <Route path="campaigns" element={<AdsCampaigns />} />
            <Route path="automation" element={<AdsAutomation />} />
          </Route>
          <Route path="/prices/settings" element={<ProtectedRoute><Layout><PricesSettings /></Layout></ProtectedRoute>} />
          <Route path="/prices/strategies" element={<ProtectedRoute><Layout><PricingStrategies /></Layout></ProtectedRoute>} />
          <Route path="/prices/promotions/*" element={<ProtectedRoute><Layout><PricePromotions /></Layout></ProtectedRoute>} />
          <Route path="/prices/promo-pulse" element={<Navigate to="/prices/promotions" replace />} />
          <Route path="/prices/history" element={<ProtectedRoute><Layout><PriceHistory /></Layout></ProtectedRoute>} />
          <Route path="/integrations" element={<ProtectedRoute><Layout><Integrations /></Layout></ProtectedRoute>} />
          <Route path="/notifications" element={<ProtectedRoute><Layout><Notifications /></Layout></ProtectedRoute>} />
          <Route path="/settings" element={<ProtectedRoute><Layout><Settings /></Layout></ProtectedRoute>} />
          <Route
            path="/settings/online-store"
            element={
              <ProtectedRoute>
                <Layout>
                  <OnlineStoreAdmin />
                </Layout>
              </ProtectedRoute>
            }
          />
          <Route path="/settings/attributes" element={<ProtectedRoute><Layout><Attributes /></Layout></ProtectedRoute>} />
          <Route path="/settings/certificates" element={<ProtectedRoute><Layout><Certificates /></Layout></ProtectedRoute>} />
          <Route path="/settings/labels" element={<ProtectedRoute><Layout><Labels /></Layout></ProtectedRoute>} />
          <Route path="/settings/app" element={<ProtectedRoute><Layout><MobileApp /></Layout></ProtectedRoute>} />
          <Route
            path="/settings/content"
            element={
              <ProtectedRoute>
                <Layout>
                  <ContentSettingsLayout />
                </Layout>
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="rich-content" replace />} />
            <Route path="rich-content" element={<RichContentConstructor hidePageHeader />} />
            <Route path="video-cover" element={<VideoCoverConstructor hidePageHeader />} />
          </Route>
          <Route path="/settings/video-cover" element={<RedirectVideoCover />} />
          <Route path="/settings/rich-content" element={<RedirectRichContent />} />
          <Route path="/settings/users" element={<ProtectedRoute><Layout><SettingsUsers /></Layout></ProtectedRoute>} />
          <Route path="/settings/roles" element={<Navigate to="/settings/users?tab=roles" replace />} />
          <Route path="/organizations" element={<ProtectedRoute><Layout><Organizations /></Layout></ProtectedRoute>} />
        </Routes>
          )}
          </TrainingTourProvider>
          </DemoUxProvider>
          </UiFeedbackProvider>
      </AuthProvider>
      </ErrorBoundary>
    </BrowserRouter>
  );
}

export default App;
