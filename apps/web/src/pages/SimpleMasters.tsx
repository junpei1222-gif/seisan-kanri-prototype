// M04 得意先、M05 仕入先、M06 ライン・保管場所、M07 アレルゲン
import { useState } from 'react';
import { ALLERGEN_CATEGORY_LABELS, CHANGEOVER_MODE_LABELS, LOCATION_TYPE_LABELS, SHELF_LIFE_RULE_LABELS, STORAGE_TEMP_LABELS } from '@koume/shared';
import { Crud } from '../Crud';
import { useCan, useList, useUnits, type Row } from '../hooks';
import { Badge, PageHead } from '../ui';

const activeBadge = (r: Row) => (r.is_active ? <Badge tone="green">有効</Badge> : <Badge>無効</Badge>);
const opts = <T extends string>(m: Record<T, string>) => (Object.keys(m) as T[]).map((k) => ({ value: k, label: m[k] }));

export function Customers() {
  const can = useCan()('customer.write');
  const { data: units = [] } = useUnits();
  const ratioText = (r: Row) => (r.shelf_life_min_ratio_num != null ? `${r.shelf_life_min_ratio_num}/${r.shelf_life_min_ratio_den}` : '');
  return (
    <>
      <PageHead id="M04" title="得意先マスタ" />
      <Crud
        endpoint="/api/customers" entityLabel="得意先" exportName="customers" canEdit={can}
        defaults={{ code: '', name: '', customer_type: '卸', address: '', phone: '', shelf_life_rule: 'none', shelf_life_min_days: null, ratio: '', default_order_unit_id: null, is_active: true }}
        fromRow={(r) => ({ ...r, ratio: ratioText(r) })}
        toPayload={(f) => {
          const m = /^(\d+)\s*\/\s*(\d+)$/.exec(String(f.ratio ?? '').trim());
          const { ratio: _r, ...rest } = f;
          return {
            ...rest,
            shelf_life_min_days: f.shelf_life_rule === 'min_days' ? f.shelf_life_min_days : null,
            shelf_life_min_ratio_num: f.shelf_life_rule === 'min_ratio' && m ? Number(m[1]) : null,
            shelf_life_min_ratio_den: f.shelf_life_rule === 'min_ratio' && m ? Number(m[2]) : null,
          };
        }}
        cols={[
          { key: 'code', label: 'コード' }, { key: 'name', label: '名称' }, { key: 'customer_type', label: '区分' },
          { key: 'shelf_life_rule', label: '納品期限ルール', render: (r) => SHELF_LIFE_RULE_LABELS[r.shelf_life_rule as keyof typeof SHELF_LIFE_RULE_LABELS] + (r.shelf_life_rule === 'min_days' ? `（${r.shelf_life_min_days}日）` : r.shelf_life_rule === 'min_ratio' ? `（${ratioText(r)}）` : ''), csv: (r) => `${r.shelf_life_rule} ${ratioText(r)}` },
          { key: 'default_order_unit_id', label: '既定の受注単位', render: (r) => units.find((u) => u.id === r.default_order_unit_id)?.name ?? '', csv: (r) => units.find((u) => u.id === r.default_order_unit_id)?.name ?? '' },
          { key: 'is_active', label: '状態', render: activeBadge, csv: (r) => (r.is_active ? '有効' : '無効') },
        ]}
        fields={[
          { key: 'code', label: 'コード', type: 'text', required: true, readOnlyOnEdit: true }, { key: 'name', label: '名称', type: 'text', required: true },
          { key: 'customer_type', label: '区分（卸・小売・直営店など）', type: 'text' }, { key: 'address', label: '住所', type: 'text' }, { key: 'phone', label: '連絡先', type: 'text' },
          { key: 'shelf_life_rule', label: '納品期限ルール', type: 'select', options: opts(SHELF_LIFE_RULE_LABELS), hint: 'ルールなしでも、出荷日に期限切れのロットは出せません（D-06）' },
          { key: 'shelf_life_min_days', label: '最低残存日数（ルールが「最低残存日数」のとき）', type: 'number' },
          { key: 'ratio', label: '最低残存率（「2/3」のように分数で。ルールが「最低残存率」のとき）', type: 'text' },
          { key: 'default_order_unit_id', label: '既定の受注単位', type: 'select', nullable: true, options: units.map((u) => ({ value: u.id, label: u.name })) },
          { key: 'is_active', label: '有効', type: 'bool' },
        ]}
      />
    </>
  );
}

export function Suppliers() {
  const can = useCan()('supplier.write');
  return (
    <>
      <PageHead id="M05" title="仕入先マスタ" />
      <Crud
        endpoint="/api/suppliers" entityLabel="仕入先" exportName="suppliers" canEdit={can}
        defaults={{ code: '', name: '', phone: '', note: '', is_active: true }}
        cols={[{ key: 'code', label: 'コード' }, { key: 'name', label: '名称' }, { key: 'phone', label: '連絡先' }, { key: 'note', label: '備考' }, { key: 'is_active', label: '状態', render: activeBadge, csv: (r) => (r.is_active ? '有効' : '無効') }]}
        fields={[
          { key: 'code', label: 'コード', type: 'text', required: true, readOnlyOnEdit: true }, { key: 'name', label: '名称', type: 'text', required: true },
          { key: 'phone', label: '連絡先', type: 'text' }, { key: 'note', label: '備考（主な取扱品目など）', type: 'text' }, { key: 'is_active', label: '有効', type: 'bool' },
        ]}
      />
    </>
  );
}

export function LinesAndLocations() {
  const canL = useCan()('line.write');
  const canS = useCan()('location.write');
  const { data: locs = [] } = useList<Row[]>('/api/locations');
  const [tab, setTab] = useState<'lines' | 'locs'>('lines');
  return (
    <>
      <PageHead id="M06" title="製造ライン・保管場所" />
      <div className="tabs">
        <button className={tab === 'lines' ? 'active' : ''} onClick={() => setTab('lines')}>製造ライン</button>
        <button className={tab === 'locs' ? 'active' : ''} onClick={() => setTab('locs')}>保管場所</button>
      </div>
      {tab === 'lines' ? (
        <Crud
          key="lines" endpoint="/api/lines" entityLabel="製造ライン" exportName="lines" canEdit={canL}
          defaults={{ code: '', name: '', changeover_mode: 'allergen_diff', output_location_id: null, is_active: true }}
          cols={[
            { key: 'code', label: 'コード' }, { key: 'name', label: '名称' },
            { key: 'changeover_mode', label: '切替確認の方式', render: (r) => CHANGEOVER_MODE_LABELS[r.changeover_mode as keyof typeof CHANGEOVER_MODE_LABELS], csv: (r) => r.changeover_mode },
            { key: 'output_location_id', label: '製品の入庫先', render: (r) => locs.find((l) => l.id === r.output_location_id)?.name ?? '', csv: (r) => locs.find((l) => l.id === r.output_location_id)?.name ?? '' },
            { key: 'is_active', label: '状態', render: activeBadge, csv: (r) => (r.is_active ? '有効' : '無効') },
          ]}
          fields={[
            { key: 'code', label: 'コード', type: 'text', required: true, readOnlyOnEdit: true }, { key: 'name', label: '名称', type: 'text', required: true },
            { key: 'changeover_mode', label: '切替確認の方式', type: 'select', options: opts(CHANGEOVER_MODE_LABELS), hint: '「常に確認」は品目が変わるたびに確認します（D-11）' },
            { key: 'output_location_id', label: '製品の入庫先', type: 'select', nullable: true, options: locs.map((l) => ({ value: l.id, label: l.name })) },
            { key: 'is_active', label: '有効', type: 'bool' },
          ]}
        />
      ) : (
        <Crud
          key="locs" endpoint="/api/locations" entityLabel="保管場所" exportName="locations" canEdit={canS}
          defaults={{ code: '', name: '', location_type: 'material', storage_temp: 'ambient', is_active: true }}
          cols={[
            { key: 'code', label: 'コード' }, { key: 'name', label: '名称' },
            { key: 'location_type', label: '区分', render: (r) => LOCATION_TYPE_LABELS[r.location_type as keyof typeof LOCATION_TYPE_LABELS], csv: (r) => r.location_type },
            { key: 'storage_temp', label: '温度帯', render: (r) => STORAGE_TEMP_LABELS[r.storage_temp as keyof typeof STORAGE_TEMP_LABELS], csv: (r) => r.storage_temp },
            { key: 'is_active', label: '状態', render: activeBadge, csv: (r) => (r.is_active ? '有効' : '無効') },
          ]}
          fields={[
            { key: 'code', label: 'コード', type: 'text', required: true, readOnlyOnEdit: true }, { key: 'name', label: '名称', type: 'text', required: true },
            { key: 'location_type', label: '区分', type: 'select', options: opts(LOCATION_TYPE_LABELS) },
            { key: 'storage_temp', label: '温度帯', type: 'select', options: opts(STORAGE_TEMP_LABELS) },
            { key: 'is_active', label: '有効', type: 'bool' },
          ]}
        />
      )}
    </>
  );
}

export function Allergens() {
  const can = useCan()('allergen.write');
  return (
    <>
      <PageHead id="M07" title="アレルゲンマスタ" />
      <p className="muted small">表示対象のアレルゲン（表示義務・推奨）を管理します。制度改正による追加・区分変更はここで編集します。現行の初期データは消費者庁の令和8年4月改正に対応しています。</p>
      <Crud
        endpoint="/api/allergens" entityLabel="アレルゲン" exportName="allergens" canEdit={can}
        defaults={{ code: '', name: '', category: 'mandatory', sort_order: 0, is_active: true }}
        cols={[
          { key: 'sort_order', label: '表示順' }, { key: 'code', label: 'コード' }, { key: 'name', label: '名称' },
          { key: 'category', label: '区分', render: (r) => <Badge tone={r.category === 'mandatory' ? 'red' : 'gray'}>{ALLERGEN_CATEGORY_LABELS[r.category as keyof typeof ALLERGEN_CATEGORY_LABELS]}</Badge>, csv: (r) => r.category },
          { key: 'is_active', label: '状態', render: activeBadge, csv: (r) => (r.is_active ? '有効' : '無効') },
        ]}
        fields={[
          { key: 'code', label: 'コード', type: 'text', required: true, readOnlyOnEdit: true }, { key: 'name', label: '名称', type: 'text', required: true },
          { key: 'category', label: '区分', type: 'select', options: opts(ALLERGEN_CATEGORY_LABELS) }, { key: 'sort_order', label: '表示順', type: 'number' }, { key: 'is_active', label: '有効', type: 'bool' },
        ]}
      />
    </>
  );
}
