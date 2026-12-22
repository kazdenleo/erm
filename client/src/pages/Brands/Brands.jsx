/**
 * Brands Page
 * Страница управления брендами
 */

import React, { useState } from 'react';
import { useBrands } from '../../hooks/useBrands';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { BrandForm } from '../../components/forms/BrandForm/BrandForm';
import './Brands.css';

import { appConfirm, appNotify } from '../../utils/uiFeedback.js';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

export function Brands() {
  const { brands, loading, error, createBrand, updateBrand, deleteBrand } = useBrands();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingBrand, setEditingBrand] = useState(null);

  const handleCreate = () => {
    setEditingBrand(null);
    setIsModalOpen(true);
  };

  const handleEdit = (brand) => {
    setEditingBrand(brand);
    setIsModalOpen(true);
  };

  const handleSubmit = async (brandData) => {
    try {
      if (editingBrand) {
        await updateBrand(editingBrand.id, brandData);
      } else {
        await createBrand(brandData);
      }
      setIsModalOpen(false);
      setEditingBrand(null);
    } catch (error) {
      console.error('Error saving brand:', error);
      appNotify('Ошибка сохранения бренда: ' + error.message);
    }
  };

  const handleDelete = async (id) => {
    if (await appConfirm('Вы уверены, что хотите удалить этот бренд?')) {
      try {
        await deleteBrand(id);
      } catch (error) {
        console.error('Error deleting brand:', error);
        appNotify('Ошибка удаления бренда: ' + error.message);
      }
    }
  };

  if (loading) {
    return <div className="loading">Загрузка брендов...</div>;
  }

  if (error) {
    return <div className="error">Ошибка: {error}</div>;
  }

  return (
    <div className="card">
      <PageHeading iconClass="pe-7s-star">Бренды</PageHeading>
      <p className="subtitle">Сопоставление с брендами Ozon, Wildberries и Яндекс.Маркета</p>

      <div className="brands-list" style={{marginTop: '16px'}}>
        {brands.length === 0 ? (
          <div className="empty-state">
            <p>Брендов пока нет</p>
            <p className="empty-state__hint">Добавьте бренд и при необходимости сопоставьте его с маркетплейсами.</p>
            <div className="empty-state__actions">
              <Button variant="primary" onClick={handleCreate}>Добавить бренд</Button>
            </div>
          </div>
        ) : (
          <div>
            {brands.map(brand => (
              <div key={brand.id} className="brand-item">
                <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', flex: 1}}>
                  <div style={{flex: 1}}>
                    <div style={{fontSize: '14px', fontWeight: 600, marginBottom: '4px'}}>
                      {brand.name}
                    </div>
                    {brand.website ? (
                      <a 
                        href={brand.website} 
                        target="_blank" 
                        rel="noopener noreferrer"
                        style={{fontSize: '12px', color: 'var(--primary)', textDecoration: 'none'}}
                      >
                        {brand.website}
                      </a>
                    ) : (
                      <span style={{fontSize: '12px', color: 'var(--muted)'}}>—</span>
                    )}
                  </div>
                  <div style={{display: 'flex', gap: '8px'}}>
                    <Button 
                      variant="secondary" 
                      size="small"
                      onClick={() => handleEdit(brand)}
                      aria-label="Изменить"
                      style={{padding: '6px 12px', fontSize: '12px'}}
                    >
                      Изменить
                    </Button>
                    <Button 
                      variant="secondary" 
                      size="small"
                      onClick={() => handleDelete(brand.id)}
                      aria-label="Удалить"
                      style={{padding: '6px 12px', fontSize: '12px', color: '#fca5a5', borderColor: '#fca5a5'}}
                    >
                      Удалить
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="actions" style={{marginTop: '16px'}}>
        <Button variant="primary" onClick={handleCreate}>Добавить бренд</Button>
      </div>

      <Modal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingBrand(null);
        }}
        title={editingBrand ? 'Редактировать бренд' : 'Добавить бренд'}
        size="xl"
      >
        <BrandForm
          brand={editingBrand}
          onSubmit={handleSubmit}
          onCancel={() => {
            setIsModalOpen(false);
            setEditingBrand(null);
          }}
        />
      </Modal>
    </div>
  );
}

