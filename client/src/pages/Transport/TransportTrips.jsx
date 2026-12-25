import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../components/common/Button/Button';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';
import { transportTripsApi } from '../../services/transportTrips.api';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';
import { appNotify } from '../../utils/uiFeedback.js';
import './Transport.css';

function badgeClass(trip) {
  if (!trip.etrnRequired) return 'transport-badge transport-badge--skip';
  if (trip.etrnUid) return 'transport-badge transport-badge--ok';
  return 'transport-badge transport-badge--need';
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const EMPTY_CARRIER = { name: '', inn: '', kpp: '', phone: '', address: '', notes: '' };

export function TransportTrips() {
  const navigate = useNavigate();
  const [tab, setTab] = useState('trips');
  const [items, setItems] = useState([]);
  const [carriers, setCarriers] = useState([]);
  const [search, setSearch] = useState('');
  const [etrn, setEtrn] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [carrierForm, setCarrierForm] = useState(EMPTY_CARRIER);
  const [savingCarrier, setSavingCarrier] = useState(false);

  const loadTrips = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await transportTripsApi.list({ search, etrn });
      setItems(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось загрузить перевозки'));
    } finally {
      setLoading(false);
    }
  }, [search, etrn]);

  const loadCarriers = useCallback(async () => {
    try {
      const data = await transportTripsApi.listCarriers({ all: '1' });
      setCarriers(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось загрузить перевозчиков'));
    }
  }, []);

  useEffect(() => {
    if (tab === 'trips') loadTrips();
    else loadCarriers();
  }, [tab, loadTrips, loadCarriers]);

  const saveCarrier = async (event) => {
    event.preventDefault();
    setSavingCarrier(true);
    try {
      await transportTripsApi.createCarrier(carrierForm);
      setCarrierForm(EMPTY_CARRIER);
      await loadCarriers();
    } catch (err) {
      appNotify(getApiErrorMessage(err, 'Не удалось сохранить перевозчика'));
    } finally {
      setSavingCarrier(false);
    }
  };

  return (
    <div className="card transport-page">
      <PageHeading iconClass="pe-7s-car">Перевозки</PageHeading>
      <p className="transport-hint">
        Карточка перевозки нужна и для обычной отгрузки клиенту, и для поставки, возврата или перемещения.
        ЭТрН оформляется, когда груз везёт нанятый перевозчик или экспедитор. Саму накладную пока подписывают
        у оператора ЭДО, а сюда вносят её УИД.
      </p>

      <div className="transport-tabs">
        <Button variant={tab === 'trips' ? 'primary' : 'secondary'} size="small" onClick={() => setTab('trips')}>
          Перевозки
        </Button>
        <Button variant={tab === 'carriers' ? 'primary' : 'secondary'} size="small" onClick={() => setTab('carriers')}>
          Перевозчики
        </Button>
      </div>

      {error ? <p className="error">{error}</p> : null}

      {tab === 'trips' ? (
        <>
          <div className="transport-toolbar">
            <div className="transport-filters">
              <input
                className="form-control"
                placeholder="Номер, получатель, перевозчик или УИД"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select className="form-control" value={etrn} onChange={(e) => setEtrn(e.target.value)}>
                <option value="">Все по ЭТрН</option>
                <option value="needed">Нужна ЭТрН, УИД не внесён</option>
                <option value="recorded">УИД внесён</option>
                <option value="not_required">ЭТрН не нужна</option>
              </select>
            </div>
            <Button variant="primary" onClick={() => navigate('/transport/new')}>
              Новая перевозка
            </Button>
          </div>

          <table className="table transport-table">
            <thead>
              <tr>
                <th>Номер</th>
                <th>Направление</th>
                <th>Способ</th>
                <th>Получатель</th>
                <th>ЭТрН</th>
                <th>Статус</th>
                <th>Создана</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={7}>Загрузка…</td></tr>
              ) : items.length === 0 ? (
                <tr><td colSpan={7}>Перевозок пока нет. Создайте карточку или откройте её из отгрузки, поставки или закупки.</td></tr>
              ) : items.map((trip) => (
                <tr key={trip.id} className="transport-row" onClick={() => navigate(`/transport/${trip.id}`)}>
                  <td>{trip.number}</td>
                  <td>{trip.direction === 'inbound' ? 'Входящая' : 'Исходящая'}</td>
                  <td>{trip.deliveryMethodLabel}</td>
                  <td>{trip.consigneeName || '—'}</td>
                  <td><span className={badgeClass(trip)}>{trip.etrnStatusLabel}</span></td>
                  <td>{trip.statusLabel}</td>
                  <td>{formatDate(trip.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <>
          <form className="transport-carrier-form" onSubmit={saveCarrier}>
            <input className="form-control" placeholder="Название" value={carrierForm.name} onChange={(e) => setCarrierForm((f) => ({ ...f, name: e.target.value }))} required />
            <input className="form-control" placeholder="ИНН" value={carrierForm.inn} onChange={(e) => setCarrierForm((f) => ({ ...f, inn: e.target.value }))} />
            <input className="form-control" placeholder="КПП" value={carrierForm.kpp} onChange={(e) => setCarrierForm((f) => ({ ...f, kpp: e.target.value }))} />
            <input className="form-control" placeholder="Телефон" value={carrierForm.phone} onChange={(e) => setCarrierForm((f) => ({ ...f, phone: e.target.value }))} />
            <input className="form-control" placeholder="Адрес" value={carrierForm.address} onChange={(e) => setCarrierForm((f) => ({ ...f, address: e.target.value }))} />
            <Button type="submit" variant="primary" disabled={savingCarrier}>
              {savingCarrier ? 'Сохранение…' : 'Добавить перевозчика'}
            </Button>
          </form>
          <table className="table">
            <thead>
              <tr>
                <th>Название</th>
                <th>ИНН</th>
                <th>Телефон</th>
                <th>Адрес</th>
              </tr>
            </thead>
            <tbody>
              {carriers.length === 0 ? (
                <tr><td colSpan={4}>Перевозчиков пока нет.</td></tr>
              ) : carriers.map((carrier) => (
                <tr key={carrier.id}>
                  <td>{carrier.name}{carrier.isActive ? '' : ' · скрыт'}</td>
                  <td>{carrier.inn || '—'}</td>
                  <td>{carrier.phone || '—'}</td>
                  <td>{carrier.address || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
