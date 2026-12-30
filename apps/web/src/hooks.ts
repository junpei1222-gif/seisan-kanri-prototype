import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get } from './api';
import { can, type Permission, type Role } from '@koume/shared';
import { parseDecimalToMilli, resolveToBase, type ItemUnitCtx } from '@koume/domain';

export type Row = Record<string, any>;

export interface Me { user: { id: number; code: string; name: string; role: Role } | null; screens?: string[]; settings: { business_date: string; allow_date_advance: boolean; implemented_step: number; expiry_warning_days: number } }

export const useMe = () => useQuery<Me>({ queryKey: ['me'], queryFn: () => get('/api/me') });
export const useList = <T = Row[]>(url: string, enabled = true) => useQuery<T>({ queryKey: ['list', url], queryFn: () => get<T>(url), enabled });

export function useCan() {
  const { data } = useMe();
  return (perm: Permission) => !!data?.user && can(data.user.role, perm);
}

/** 更新系の操作のあとに、一覧・me（業務日付）を取り直す */
export function useRefresh() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries();
}

export const useUnits = () => useList<Row[]>('/api/units');
export const useItems = () => useList<Row[]>('/api/items');
export const useConversions = () => useList<Row[]>('/api/unit-conversions');

/** 画面での換算（domain をそのまま使う：入力の確認表示用。保存時はサーバが同じ関数で換算する） */
export function itemCtx(item: Row | undefined, units: Row[] | undefined, conversions: Row[] | undefined): ItemUnitCtx | null {
  if (!item || !units || !conversions) return null;
  const base = units.find((u) => u.id === item.base_unit_id);
  return {
    itemId: item.id, baseUnitId: item.base_unit_id, baseIsCount: base?.dimension === 'count',
    conversions: conversions.map((c) => ({ itemId: c.item_id, fromUnitId: c.from_unit_id, toUnitId: c.to_unit_id, factorMilli: c.factor_milli, isApproximate: c.is_approximate })),
  };
}

/** 画面の十進数入力 → 1/1000整数。空欄は 0、不正は null */
export function toMilli(v: string): number | null {
  if (v.trim() === '') return 0;
  try { return parseDecimalToMilli(v); } catch { return null; }
}

/** この品目で数量入力に使える単位（基準単位へ換算でき、概算でないもの：D-08） */
export function unitsForItem(item: Row | undefined, units: Row[] | undefined, conversions: Row[] | undefined): Row[] {
  const ctx = itemCtx(item, units, conversions);
  if (!ctx || !units) return [];
  return units.filter((u) => { const r = resolveToBase(ctx, u.id); return r && !r.approximate; });
}
