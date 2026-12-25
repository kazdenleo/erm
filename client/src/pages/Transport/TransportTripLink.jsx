import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { transportTripsApi } from '../../services/transportTrips.api';

/** Кнопка «Перевозка»: открывает уже созданную карточку или черновик из документа. */
export function TransportTripLink({ sourceType, sourceId, className = 'btn btn-secondary btn-sm' }) {
  const [href, setHref] = useState(
    `/transport/new?sourceType=${encodeURIComponent(sourceType)}&sourceId=${encodeURIComponent(sourceId)}`
  );
  const [label, setLabel] = useState('Перевозка');

  useEffect(() => {
    let cancelled = false;
    if (!sourceType || sourceId == null || sourceId === '') return undefined;
    transportTripsApi
      .bySource(sourceType, sourceId)
      .then((trip) => {
        if (cancelled || !trip?.id) return;
        setHref(`/transport/${trip.id}`);
        setLabel(trip.number ? `Перевозка ${trip.number}` : 'Перевозка');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sourceType, sourceId]);

  if (sourceId == null || sourceId === '') return null;
  return (
    <Link to={href} className={className} onClick={(e) => e.stopPropagation()}>
      {label}
    </Link>
  );
}
