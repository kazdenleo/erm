import { parseUpdXml } from '../src/services/edo/parseUpdXml.js';
import { applyIncomingBatch, syncWithAdapter } from '../src/services/edo/edoIngest.js';
import { mergeEdoConfig, toPublicEdoConfig } from '../src/utils/edo.js';

const UPD_XML = `<?xml version="1.0" encoding="utf-8"?>
<Файл ИдФайл="ON_NSCHFDOPPR_7707654321_7701234567_20261208" ВерсФорм="5.03">
  <Документ КНД="1115131" Функция="СЧФДОП">
    <СвСчФакт НомерДок="А-15" ДатаДок="08.12.2026">
      <СвПрод>
        <ИдСв>
          <СвЮЛУч НаимОрг="ООО Поставщик &amp; Ко" ИННЮЛ="7701234567" КПП="770101001"/>
        </ИдСв>
      </СвПрод>
      <СвПокуп>
        <ИдСв>
          <СвЮЛУч НаимОрг="ООО Покупатель" ИННЮЛ="7707654321" КПП="770701001"/>
        </ИдСв>
      </СвПокуп>
    </СвСчФакт>
    <ТаблСчФакт>
      <СведТов НомСтр="1" НаимТов="Фильтр масляный" КолТов="2" ЦенаТов="100.50" НалСт="20%" СтТовУчНал="241.20">
        <ДопСведТов КодТов="ART-1" ГТИН="04601234567890">
          <НомСредИдентТов>
            <КИЗ>010460123456789021SERIAL</КИЗ>
          </НомСредИдентТов>
        </ДопСведТов>
      </СведТов>
      <СведТов НомСтр="2" НаимТов="Прокладка" КолТов="1.5" ЦенаТов="10" НалСт="20%" СтТовУчНал="18.00">
        <ДопСведТов КодТов="ART-2"/>
      </СведТов>
      <ВсегоОпл СтТовУчНалВсего="259.20">
        <СумНалВсего><СумНал>43.20</СумНал></СумНалВсего>
      </ВсегоОпл>
    </ТаблСчФакт>
  </Документ>
</Файл>`;

const UKD_XML = `<?xml version="1.0" encoding="utf-8"?>
<Файл ИдФайл="ON_NKORSCHFDOPPR_1">
  <Документ>
    <СвКСчФ НомерКСчФ="10" ДатаКСчФ="01.12.2026">
      <СвПрод>
        <ИдСв><СвЮЛУч НаимОрг="ООО Корректор" ИННЮЛ="5001002003" КПП="500101001"/></ИдСв>
      </СвПрод>
    </СвКСчФ>
    <ТаблКСчФ>
      <СведТов НаимТов="Фильтр" КолТовПосле="3" ЦенаТов="90" СтТовУчНал="270">
        <ДопСведТов КодТов="ART-9"/>
      </СведТов>
      <ВсегоУвел СтТовУчНалВсего="270.00"/>
    </ТаблКСчФ>
  </Документ>
</Файл>`;

describe('parseUpdXml', () => {
  test('reads UPD seller, lines and marking codes, not the buyer', () => {
    const doc = parseUpdXml(UPD_XML);
    expect(doc.parsed).toBe(true);
    expect(doc.docType).toBe('upd');
    expect(doc.docNumber).toBe('А-15');
    expect(doc.docDate).toBe('2026-12-08');
    expect(doc.counterpartyInn).toBe('7701234567');
    expect(doc.counterpartyKpp).toBe('770101001');
    expect(doc.counterpartyName).toBe('ООО Поставщик & Ко');
    expect(doc.totalSum).toBe(259.2);
    expect(doc.vatSum).toBe(43.2);
    expect(doc.lines).toHaveLength(2);
    expect(doc.lines[0]).toMatchObject({
      name: 'Фильтр масляный',
      article: 'ART-1',
      quantity: 2,
      price: 100.5,
      gtin: '04601234567890',
    });
    expect(doc.lines[0].cisCodes).toEqual(['010460123456789021SERIAL']);
    expect(doc.cisCodes).toEqual(['010460123456789021SERIAL']);
    expect(doc.lines[1].article).toBe('ART-2');
    expect(doc.lines[1].quantity).toBe(1.5);
  });

  test('reads UKD correction', () => {
    const doc = parseUpdXml(UKD_XML);
    expect(doc.parsed).toBe(true);
    expect(doc.docType).toBe('ukd');
    expect(doc.docNumber).toBe('10');
    expect(doc.docDate).toBe('2026-12-01');
    expect(doc.counterpartyInn).toBe('5001002003');
    expect(doc.lines[0].quantity).toBe(3);
    expect(doc.totalSum).toBe(270);
  });

  test('ignores a file that is not an UPD', () => {
    expect(parseUpdXml('<html><body>нет</body></html>').parsed).toBe(false);
    expect(parseUpdXml('').parsed).toBe(false);
  });
});

describe('edo ingest', () => {
  test('does not insert the same external id twice, including inside one batch', () => {
    const store = { keys: [], docs: [] };
    const batch = [
      { operator: 'diadoc', externalId: 'm1:e1' },
      { operator: 'diadoc', externalId: 'm1:e1' },
      { operator: 'sbis', externalId: 'm1:e1' },
    ];
    const first = applyIncomingBatch(store, batch);
    expect(first).toEqual({ inserted: 2, skipped: 1 });
    const second = applyIncomingBatch(store, batch);
    expect(second).toEqual({ inserted: 0, skipped: 3 });
    expect(store.docs).toHaveLength(2);
  });

  test('sync with a fake adapter is idempotent', async () => {
    const adapter = {
      async fetchIncoming() {
        return {
          documents: [{ operator: 'taxcom', externalId: 'msg-1', docType: 'upd' }],
          nextCursor: 'date:2026-12-08',
        };
      },
    };
    const store = { keys: [], docs: [] };
    const first = await syncWithAdapter(store, adapter, null);
    const second = await syncWithAdapter(store, adapter, first.nextCursor);
    expect(first.inserted).toBe(1);
    expect(first.skipped).toBe(0);
    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.nextCursor).toBe('date:2026-12-08');
    expect(store.docs).toHaveLength(1);
  });
});

describe('edo public config', () => {
  test('hides secrets and keeps a saved password when the form sends a mask', () => {
    const pub = toPublicEdoConfig('edo_diadoc', {
      login: 'box',
      password: 'secret-pass',
      api_client_id: 'kkk_client',
      client_secret: 'secret-key-1234',
    });
    expect(pub.credentials_complete).toBe(true);
    expect(pub.configured).toBe(false);
    expect(pub.client_secret_set).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('secret-key-1234');
    const checked = toPublicEdoConfig('edo_diadoc', {
      login: 'box',
      password: 'secret-pass',
      api_client_id: 'kkk_client',
      client_secret: 'secret-key-1234',
      last_test_ok: true,
    });
    expect(checked.configured).toBe(true);
    expect(pub.login).toBe('box');
    expect(pub.password).toBeUndefined();
    expect(pub.password_set).toBe(true);
    expect(pub.password_preview.endsWith('pass')).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('secret-pass');

    const merged = mergeEdoConfig(
      { login: 'box', password: 'secret-pass', api_client_id: 'client-1234' },
      { login: 'box2', password: pub.password_preview, api_client_id: '' }
    );
    expect(merged.login).toBe('box2');
    expect(merged.password).toBe('secret-pass');
    expect(merged.api_client_id).toBe('client-1234');
  });
});
