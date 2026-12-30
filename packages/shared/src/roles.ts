// ロール・画面一覧・権限（設計書 3.1、D-16）
export const ROLES = ['admin', 'office', 'planner', 'floor', 'production_manager', 'warehouse', 'quality', 'shipping'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  admin: '管理者',
  office: '事務',
  planner: '計画',
  floor: '現場',
  production_manager: '製造責任者',
  warehouse: '倉庫',
  quality: '品質',
  shipping: '出荷',
};

export interface ScreenDef {
  id: string;
  name: string;
  path: string;
  group: 'common' | 'master' | 'order' | 'plan' | 'floor' | 'stock' | 'shipping' | 'analysis';
  /** 主な利用者（管理者は常にすべて可） */
  roles: Role[] | 'all';
  device: 'pc' | 'tablet' | 'both';
  /** 実装ステップ（7章）。現在のステップより後なら「未実装」と表示 */
  step: number;
}

const A = (...r: Role[]): Role[] => r;

export const SCREENS: ScreenDef[] = [
  { id: 'S02', name: 'ダッシュボード', path: '/', group: 'common', roles: 'all', device: 'pc', step: 0 },
  { id: 'M01', name: '品目マスタ', path: '/m01', group: 'master', roles: A('admin', 'office'), device: 'pc', step: 1 },
  { id: 'M02', name: '単位・単位換算', path: '/m02', group: 'master', roles: A('admin'), device: 'pc', step: 1 },
  { id: 'M03', name: '配合（BOM）・版管理', path: '/m03', group: 'master', roles: A('admin', 'production_manager'), device: 'pc', step: 1 },
  { id: 'M04', name: '得意先マスタ', path: '/m04', group: 'master', roles: A('office'), device: 'pc', step: 1 },
  { id: 'M05', name: '仕入先マスタ', path: '/m05', group: 'master', roles: A('office'), device: 'pc', step: 1 },
  { id: 'M06', name: '製造ライン・保管場所', path: '/m06', group: 'master', roles: A('admin'), device: 'pc', step: 1 },
  { id: 'M07', name: 'アレルゲンマスタ', path: '/m07', group: 'master', roles: A('admin', 'quality'), device: 'pc', step: 1 },
  { id: 'M08', name: 'CSV取り込み', path: '/m08', group: 'master', roles: A('admin'), device: 'pc', step: 1 },
  { id: 'O01', name: '受注一覧', path: '/o01', group: 'order', roles: A('office'), device: 'pc', step: 3 },
  { id: 'O02', name: '受注入力', path: '/o02', group: 'order', roles: A('office'), device: 'pc', step: 3 },
  { id: 'P01', name: '生産計画ボード', path: '/p01', group: 'plan', roles: A('planner'), device: 'pc', step: 3 },
  { id: 'P02', name: '原材料所要量・不足確認', path: '/p02', group: 'plan', roles: A('planner', 'warehouse'), device: 'pc', step: 3 },
  { id: 'T01', name: '現場トップ（本日の製造指示）', path: '/t01', group: 'floor', roles: A('floor'), device: 'tablet', step: 4 },
  { id: 'T02', name: 'アレルゲン切替確認', path: '/t02', group: 'floor', roles: A('floor', 'production_manager'), device: 'tablet', step: 4 },
  { id: 'T03', name: '製造実績入力', path: '/t03', group: 'floor', roles: A('floor', 'production_manager'), device: 'tablet', step: 4 },
  { id: 'I01', name: '原材料入荷（受入）', path: '/i01', group: 'stock', roles: A('warehouse'), device: 'both', step: 2 },
  { id: 'I02', name: '在庫一覧（ロット・期限別）', path: '/i02', group: 'stock', roles: 'all', device: 'pc', step: 2 },
  { id: 'I03', name: '在庫調整・廃棄・移動', path: '/i03', group: 'stock', roles: A('warehouse'), device: 'both', step: 2 },
  { id: 'I04', name: 'ロットトレース', path: '/i04', group: 'stock', roles: A('quality'), device: 'pc', step: 6 },
  { id: 'H01', name: '出荷引当', path: '/h01', group: 'shipping', roles: A('shipping'), device: 'pc', step: 5 },
  { id: 'H02', name: '出荷確定（ピッキング）', path: '/h02', group: 'shipping', roles: A('shipping'), device: 'both', step: 5 },
  { id: 'A01', name: '計画実績差異', path: '/a01', group: 'analysis', roles: A('production_manager'), device: 'pc', step: 6 },
  { id: 'A02', name: '製造記録・切替記録照会', path: '/a02', group: 'analysis', roles: A('production_manager', 'quality'), device: 'pc', step: 6 },
];

export const GROUP_LABELS: Record<ScreenDef['group'], string> = {
  common: '共通',
  master: 'マスタ・移行',
  order: '受注',
  plan: '生産計画',
  floor: '製造（タブレット）',
  stock: '在庫・ロット',
  shipping: '出荷',
  analysis: '分析・記録',
};

/** 実装済みのステップ（このリポジトリの現在地） */
export const IMPLEMENTED_STEP = 6;

export function screensForRole(role: Role): ScreenDef[] {
  return SCREENS.filter((s) => role === 'admin' || s.roles === 'all' || s.roles.includes(role));
}

export function canAccessScreen(role: Role, screenId: string): boolean {
  const s = SCREENS.find((x) => x.id === screenId);
  if (!s) return false;
  return role === 'admin' || s.roles === 'all' || s.roles.includes(role);
}

/** 操作権限（管理者はすべて可：3.1） */
export const PERMISSIONS = {
  'item.write': A('office'),
  'unit.write': A(),
  'bom.edit': A('production_manager'),
  'bom.activate': A('production_manager'),
  'bom.end_date': A('production_manager'),
  'bom.retire': A('production_manager'),
  'customer.write': A('office'),
  'supplier.write': A('office'),
  'line.write': A(),
  'location.write': A(),
  'allergen.write': A('quality'),
  'lot.allergen_set': A('quality', 'warehouse'),
  // ステップ2（在庫）：入荷・調整は倉庫、保留は品質（3.1、I02）、期限の確認は倉庫・品質（I02）。残高の再計算による修復は管理者のみ
  'stock.receive': A('warehouse'),
  'stock.adjust': A('warehouse'),
  'lot.hold': A('quality'),
  'lot.expiry_confirm': A('warehouse', 'quality'),
  'stock.rebuild': A(),
  // ステップ3（受注と生産計画）：受注の入力・確定・取消は事務、計画案の作成・指示確定・確定解除は計画（3.1）
  'order.write': A('office'),
  'plan.write': A('planner'),
  // ステップ4（製造：T01〜T03）：開始・投入・今回分の登録・指示の終了・切替確認は現場（製造責任者も同じ画面で操作）、実績の訂正は製造責任者のみ（3.1、D-13）
  'floor.work': A('floor', 'production_manager'),
  'result.correct': A('production_manager'),
  // ステップ5（出荷：H01・H02）：引当・出荷確定は出荷（3.1）。出荷取消は管理者のみ（D-25）
  'ship.allocate': A('shipping'),
  'ship.confirm': A('shipping'),
  'ship.cancel': A(),
  'import.run': A(),
  'demo.manage': A(),
  'audit.view': A(),
} as const satisfies Record<string, Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, perm: Permission): boolean {
  return role === 'admin' || (PERMISSIONS[perm] as readonly Role[]).includes(role);
}
