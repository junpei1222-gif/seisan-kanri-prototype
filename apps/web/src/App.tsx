import type React from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { GROUP_LABELS, ROLE_LABELS, SCREENS, canAccessScreen, screensForRole, type ScreenDef } from '@koume/shared';
import { post } from './api';
import { useMe } from './hooks';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Placeholder } from './pages/Placeholder';
import { Items } from './pages/Items';
import { Units } from './pages/Units';
import { Boms } from './pages/Boms';
import { Customers, Suppliers, LinesAndLocations, Allergens } from './pages/SimpleMasters';
import { Imports } from './pages/Imports';
import { AuditLog } from './pages/AuditLog';
import { Receipts } from './pages/Receipts';
import { Stock } from './pages/Stock';
import { StockOps } from './pages/StockOps';
import { Orders } from './pages/Orders';
import { OrderForm } from './pages/OrderForm';
import { Plan } from './pages/Plan';
import { Requirements } from './pages/Requirements';
import { FloorTop } from './pages/FloorTop';
import { Changeover } from './pages/Changeover';
import { Production } from './pages/Production';
import { Shipping } from './pages/Shipping';
import { Picking } from './pages/Picking';
import { Trace } from './pages/Trace';
import { Records } from './pages/Records';
import { Variance } from './pages/Variance';
import { Note } from './ui';

const SCREEN_ELEMENTS: Record<string, React.ReactElement> = {
  S02: <Dashboard />, M01: <Items />, M02: <Units />, M03: <Boms />, M04: <Customers />, M05: <Suppliers />, M06: <LinesAndLocations />, M07: <Allergens />, M08: <Imports />,
  I01: <Receipts />, I02: <Stock />, I03: <StockOps />,
  O01: <Orders />, O02: <OrderForm />, P01: <Plan />, P02: <Requirements />,
  T01: <FloorTop />, T02: <Changeover />, T03: <Production />,
  H01: <Shipping />, H02: <Picking />, I04: <Trace />, A02: <Records />, A01: <Variance />,
};

export function App() {
  const { data: me, isLoading } = useMe();
  const loc = useLocation();
  if (isLoading) return <div className="center-msg">読み込み中…</div>;
  if (!me?.user) {
    if (loc.pathname !== '/login') return <Navigate to="/login" replace />;
    return <Login />;
  }
  return <Shell />;
}

function Shell() {
  const { data: me } = useMe();
  const user = me!.user!;
  const step = me!.settings.implemented_step;
  const nav = useNavigate();
  const qc = useQueryClient();
  const logout = useMutation({ mutationFn: () => post('/api/logout'), onSuccess: () => { qc.clear(); nav('/login'); } });
  const mine = screensForRole(user.role);
  const groups = (Object.keys(GROUP_LABELS) as ScreenDef['group'][]).map((g) => ({ g, items: mine.filter((s) => s.group === g) })).filter((x) => x.items.length);
  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">生産管理システム <small>試作品</small></div>
        <div className="biz-date" title="期限・計画・引当・出荷の「今日」はこの業務日付で判定します（D-23）">業務日付 <strong>{me!.settings.business_date}</strong></div>
        <div className="who">
          <span>{user.name}（{ROLE_LABELS[user.role]}）</span>
          <NavLink to="/login" className="btn small">利用者の切り替え</NavLink>
          <button className="btn small" onClick={() => logout.mutate()}>ログアウト</button>
        </div>
      </header>
      <div className="body">
        <nav className="sidebar" aria-label="メニュー">
          {groups.map(({ g, items }) => (
            <div key={g} className="nav-group">
              <div className="nav-group-title">{GROUP_LABELS[g]}</div>
              {items.map((s) => (
                <NavLink key={s.id} to={s.path} end className={({ isActive }) => `nav-item${isActive ? ' active' : ''}${s.step > step ? ' pending' : ''}`}>
                  <span className="nav-id">{s.id}</span>{s.name}{s.step > step && <em>（ステップ{s.step}）</em>}
                </NavLink>
              ))}
            </div>
          ))}
          {user.role === 'admin' && (
            <div className="nav-group">
              <div className="nav-group-title">管理</div>
              <NavLink to="/audit" className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}><span className="nav-id">LOG</span>操作ログ</NavLink>
            </div>
          )}
        </nav>
        <main className="content">
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/audit" element={user.role === 'admin' ? <AuditLog /> : <Note kind="warn">この画面を見る権限がありません。</Note>} />
            {SCREENS.map((s) => (
              <Route key={s.id} path={s.path} element={
                !canAccessScreen(user.role, s.id) ? <Note kind="warn">{s.name}（{s.id}）は {ROLE_LABELS[user.role]} のメニューにありません。利用者を切り替えてください。</Note>
                  : SCREEN_ELEMENTS[s.id] ?? <Placeholder screen={s} />
              } />
            ))}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}
