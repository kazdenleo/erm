import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/common/Button/Button';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';
import { transportTripsApi } from '../../services/transportTrips.api';
import { getApiErrorMessage } from '../../utils/apiErrorMessage.js';
import { appConfirm, appNotify } from '../../utils/uiFeedback.js';
import './Transport.css';

const EMPTY = {
  direction: 'outbound',
  deliveryMethod: 'hired_carrier',
  status: 'draft',
  carrierId: '',
  driverName: '',
  driverPhone: '',
  vehiclePlate: '',
  shipperName: '',
  shipperInn: '',
  shipperAddress: '',
  consigneeName: '',
  consigneeInn: '',
  consigneeKpp: '',
  consigneePhone: '',
  consigneeAddress: '',
  loadingAddress: '',
  unloadingAddress: '',
  cargoPlaces: '',
  cargoWeightKg: '',
  cargoDescription: '',
  plannedAt: '',
  etrnUid: '',
  etrnOperator: '',
  notes: '',
  organizationId: '',
};

function fromTrip(trip) {
  if (!trip) return { ...EMPTY };
  return {
    direction: trip.direction || 'outbound',
    deliveryMethod: trip.deliveryMethod || 'hired_carrier',
    status: trip.status || 'draft',
    carrierId: trip.carrierId != null ? String(trip.carrierId) : '',
    driverName: trip.driverName || '',
    driverPhone: trip.driverPhone || '',
    vehiclePlate: trip.vehiclePlate || '',
    shipperName: trip.shipperName || '',
    shipperInn: trip.shipperInn || '',
    shipperAddress: trip.shipperAddress || '',
    consigneeName: trip.consigneeName || '',
    consigneeInn: trip.consigneeInn || '',
    consigneeKpp: trip.consigneeKpp || '',
    consigneePhone: trip.consigneePhone || '',
    consigneeAddress: trip.consigneeAddress || '',
    loadingAddress: trip.loadingAddress || '',
    unloadingAddress: trip.unloadingAddress || '',
    cargoPlaces: trip.cargoPlaces != null ? String(trip.cargoPlaces) : '',
    cargoWeightKg: trip.cargoWeightKg != null ? String(trip.cargoWeightKg) : '',
    cargoDescription: trip.cargoDescription || '',
    plannedAt: trip.plannedAt ? String(trip.plannedAt).slice(0, 16) : '',
    etrnUid: trip.etrnUid || '',
    etrnOperator: trip.etrnOperator || '',
    notes: trip.notes || '',
    organizationId: trip.organizationId != null ? String(trip.organizationId) : '',
  };
}

function payloadFromForm(form, sources) {
  return {
    direction: form.direction,
    deliveryMethod: form.deliveryMethod,
    status: form.status,
    carrierId: form.carrierId || null,
    driverName: form.driverName,
    driverPhone: form.driverPhone,
    vehiclePlate: form.vehiclePlate,
    shipperName: form.shipperName,
    shipperInn: form.shipperInn,
    shipperAddress: form.shipperAddress,
    consigneeName: form.consigneeName,
    consigneeInn: form.consigneeInn,
    consigneeKpp: form.consigneeKpp,
    consigneePhone: form.consigneePhone,
    consigneeAddress: form.consigneeAddress,
    loadingAddress: form.loadingAddress,
    unloadingAddress: form.unloadingAddress,
    cargoPlaces: form.cargoPlaces === '' ? null : Number(form.cargoPlaces),
    cargoWeightKg: form.cargoWeightKg === '' ? null : Number(form.cargoWeightKg),
    cargoDescription: form.cargoDescription,
    plannedAt: form.plannedAt || null,
    etrnUid: form.etrnUid,
    etrnOperator: form.etrnOperator,
    notes: form.notes,
    organizationId: form.organizationId || null,
    sources,
  };
}

export function TransportTripDetail() {
  const { tripId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const isNew = !tripId || tripId === 'new';

  const [form, setForm] = useState(EMPTY);
  const [trip, setTrip] = useState(null);
  const [sources, setSources] = useState([]);
  const [catalogs, setCatalogs] = useState({ deliveryMethods: [], statuses: [], operators: [] });
  const [carriers, setCarriers] = useState([]);
  const [hint, setHint] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const methodMeta = useMemo(
    () => (catalogs.deliveryMethods || []).find((item) => item.id === form.deliveryMethod),
    [catalogs, form.deliveryMethod]
  );
  const etrnRequired = methodMeta ? methodMeta.etrnRequired === true : true;

  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [catalogData, carrierData] = await Promise.all([
        transportTripsApi.catalogs(),
        transportTripsApi.listCarriers(),
      ]);
      setCatalogs(catalogData || { deliveryMethods: [], statuses: [], operators: [] });
      setCarriers(Array.isArray(carrierData) ? carrierData : []);

      if (!isNew) {
        const data = await transportTripsApi.getById(tripId);
        setTrip(data);
        setForm(fromTrip(data));
        setSources(data?.sources || []);
        setHint('');
        return;
      }

      const sourceType = searchParams.get('sourceType');
      const sourceId = searchParams.get('sourceId');
      if (sourceType && sourceId) {
        const prefill = await transportTripsApi.prefill(sourceType, sourceId);
        if (prefill?.existingTrip?.id) {
          navigate(`/transport/${prefill.existingTrip.id}`, { replace: true });
          return;
        }
        const draft = prefill?.draft || {};
        setForm({ ...EMPTY, ...fromTrip(draft), status: 'draft' });
        setSources(draft.sources || []);
        setHint(draft.note || '');
      } else {
        setForm({ ...EMPTY });
        setSources([]);
        setHint('');
      }
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось открыть перевозку'));
    } finally {
      setLoading(false);
    }
  }, [isNew, tripId, searchParams, navigate]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const body = payloadFromForm(form, sources);
      const saved = isNew
        ? await transportTripsApi.create(body)
        : await transportTripsApi.update(tripId, body);
      appNotify(isNew ? `Перевозка ${saved.number} создана` : 'Перевозка сохранена');
      navigate(`/transport/${saved.id}`, { replace: true });
      setTrip(saved);
      setForm(fromTrip(saved));
      setSources(saved.sources || []);
      setHint('');
    } catch (err) {
      setError(getApiErrorMessage(err, 'Не удалось сохранить перевозку'));
    } finally {
      setSaving(false);
    }
  };

  const cancelTrip = async () => {
    if (!trip?.id) return;
    if (!(await appConfirm(`Отменить перевозку ${trip.number}? Документы-основания можно будет привязать к новой карточке.`))) return;
    try {
      const saved = await transportTripsApi.cancel(trip.id);
      setTrip(saved);
      setForm(fromTrip(saved));
    } catch (err) {
      appNotify(getApiErrorMessage(err, 'Не удалось отменить перевозку'));
    }
  };

  if (loading) {
    return <div className="card transport-page">Загрузка…</div>;
  }

  return (
    <div className="card transport-page">
      <div className="transport-toolbar">
        <div>
          <Button variant="secondary" size="small" onClick={() => navigate('/transport')}>
            ← К списку
          </Button>
          <PageHeading iconClass="pe-7s-car">
            {trip?.number ? `Перевозка ${trip.number}` : 'Новая перевозка'}
          </PageHeading>
        </div>
        <span className="transport-badge">{etrnRequired ? (form.etrnUid ? 'УИД внесён' : 'Нужна ЭТрН') : 'ЭТрН не нужна'}</span>
      </div>

      {error ? <p className="error">{error}</p> : null}
      {methodMeta?.hint ? <p className="transport-hint">{methodMeta.hint}</p> : null}
      {hint && hint !== methodMeta?.hint ? <p className="transport-hint">{hint}</p> : null}

      <form onSubmit={save}>
        <div className="transport-form">
          <label>
            Направление
            <select className="form-control" value={form.direction} onChange={(e) => setField('direction', e.target.value)}>
              <option value="outbound">Исходящая</option>
              <option value="inbound">Входящая</option>
            </select>
          </label>
          <label>
            Способ доставки
            <select className="form-control" value={form.deliveryMethod} onChange={(e) => setField('deliveryMethod', e.target.value)}>
              {(catalogs.deliveryMethods || []).map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </label>
          <label>
            Статус
            <select className="form-control" value={form.status} onChange={(e) => setField('status', e.target.value)} disabled={form.status === 'cancelled'}>
              {(catalogs.statuses || []).map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </label>
          <label>
            Перевозчик
            <select className="form-control" value={form.carrierId} onChange={(e) => setField('carrierId', e.target.value)}>
              <option value="">Не выбран</option>
              {carriers.map((carrier) => (
                <option key={carrier.id} value={carrier.id}>{carrier.name}</option>
              ))}
            </select>
          </label>
          <label>
            Водитель
            <input className="form-control" value={form.driverName} onChange={(e) => setField('driverName', e.target.value)} />
          </label>
          <label>
            Телефон водителя
            <input className="form-control" value={form.driverPhone} onChange={(e) => setField('driverPhone', e.target.value)} />
          </label>
          <label>
            Госномер
            <input className="form-control" value={form.vehiclePlate} onChange={(e) => setField('vehiclePlate', e.target.value)} />
          </label>
          <label>
            Плановая дата
            <input className="form-control" type="datetime-local" value={form.plannedAt} onChange={(e) => setField('plannedAt', e.target.value)} />
          </label>

          <label>
            Грузоотправитель
            <input className="form-control" value={form.shipperName} onChange={(e) => setField('shipperName', e.target.value)} />
          </label>
          <label>
            ИНН отправителя
            <input className="form-control" value={form.shipperInn} onChange={(e) => setField('shipperInn', e.target.value)} />
          </label>
          <label className="full">
            Адрес отправителя
            <input className="form-control" value={form.shipperAddress} onChange={(e) => setField('shipperAddress', e.target.value)} />
          </label>
          <label>
            Грузополучатель
            <input className="form-control" value={form.consigneeName} onChange={(e) => setField('consigneeName', e.target.value)} />
          </label>
          <label>
            ИНН получателя
            <input className="form-control" value={form.consigneeInn} onChange={(e) => setField('consigneeInn', e.target.value)} />
          </label>
          <label>
            КПП получателя
            <input className="form-control" value={form.consigneeKpp} onChange={(e) => setField('consigneeKpp', e.target.value)} />
          </label>
          <label>
            Телефон получателя
            <input className="form-control" value={form.consigneePhone} onChange={(e) => setField('consigneePhone', e.target.value)} />
          </label>
          <label className="full">
            Адрес получателя
            <input className="form-control" value={form.consigneeAddress} onChange={(e) => setField('consigneeAddress', e.target.value)} />
          </label>
          <label>
            Адрес погрузки
            <input className="form-control" value={form.loadingAddress} onChange={(e) => setField('loadingAddress', e.target.value)} />
          </label>
          <label>
            Адрес выгрузки
            <input className="form-control" value={form.unloadingAddress} onChange={(e) => setField('unloadingAddress', e.target.value)} />
          </label>
          <label>
            Грузовых мест
            <input className="form-control" inputMode="numeric" value={form.cargoPlaces} onChange={(e) => setField('cargoPlaces', e.target.value)} />
          </label>
          <label>
            Вес, кг
            <input className="form-control" inputMode="decimal" value={form.cargoWeightKg} onChange={(e) => setField('cargoWeightKg', e.target.value)} />
          </label>
          <label className="full">
            Груз
            <input className="form-control" value={form.cargoDescription} onChange={(e) => setField('cargoDescription', e.target.value)} />
          </label>

          {etrnRequired ? (
            <>
              <label>
                УИД ЭТрН
                <input className="form-control" value={form.etrnUid} onChange={(e) => setField('etrnUid', e.target.value)} placeholder="Идентификатор из кабинета оператора" />
              </label>
              <label>
                Оператор ЭДО
                <select className="form-control" value={form.etrnOperator} onChange={(e) => setField('etrnOperator', e.target.value)}>
                  <option value="">Не указан</option>
                  {(catalogs.operators || []).map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
              </label>
            </>
          ) : null}

          <label className="full">
            Заметки
            <textarea className="form-control" rows={3} value={form.notes} onChange={(e) => setField('notes', e.target.value)} />
          </label>
        </div>

        <div className="transport-sources">
          <strong>Документы-основания</strong>
          {sources.length === 0 ? (
            <p className="transport-hint">Можно сохранить перевозку без документа и привязать основание позже из отгрузки, поставки или склада.</p>
          ) : (
            <ul>
              {sources.map((source) => (
                <li key={`${source.sourceType}:${source.sourceId}`}>
                  {source.sourceTypeLabel || source.sourceType}: {source.sourceLabel || source.sourceId}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="transport-actions">
          <Button type="submit" variant="primary" disabled={saving || form.status === 'cancelled'}>
            {saving ? 'Сохранение…' : 'Сохранить'}
          </Button>
          {trip?.id && trip.status !== 'cancelled' ? (
            <Button type="button" variant="danger" onClick={cancelTrip}>
              Отменить перевозку
            </Button>
          ) : null}
        </div>
      </form>
    </div>
  );
}
