// S01 ログイン（利用者選択）＋デモ用の管理者メニュー（D-16、D-23）
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ROLES, ROLE_LABELS, type Role } from '@koume/shared';
import { get, post } from '../api';
import { useList, useMe, type Row } from '../hooks';
import { ErrorBox, Note, useConfirm } from '../ui';

export function Login() {
  const { data: users = [] } = useList<Row[]>('/api/users');
  const { data: me } = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [tablet, setTablet] = useState(localStorage.getItem('koume_tablet') === '1');
  const login = useMutation({
    mutationFn: (id: number) => post('/api/login', { user_id: id }),
    onSuccess: async (u: Row) => {
      await qc.invalidateQueries();
      // タブレットモードでは現場トップ（T01）へ直行（現場ロール）
      nav(tablet && u.role === 'floor' ? '/t01' : '/');
    },
  });
  const byRole = (r: Role) => users.filter((u) => u.role === r);
  return (
    <div className="login">
      <h1>生産管理システム <small>試作品</small></h1>
      <p className="muted">利用者を選んでログインします（架空のデータです）。</p>
      <label className="check"><input type="checkbox" checked={tablet} onChange={(e) => { setTablet(e.target.checked); localStorage.setItem('koume_tablet', e.target.checked ? '1' : '0'); }} /> タブレットモード（現場は現場トップへ直行）</label>
      <ErrorBox error={login.error} />
      <div className="tiles">
        {ROLES.map((r) => byRole(r).map((u) => (
          <button key={u.id} className={`tile${me?.user?.id === u.id ? ' current' : ''}`} onClick={() => login.mutate(u.id)}>
            <span className="tile-role">{ROLE_LABELS[r]}</span>
            <span className="tile-name">{u.name}</span>
          </button>
        )))}
      </div>
      {me?.user?.role === 'admin' && <DemoPanel />}
      <p className="disclaimer">※ 利用者選択式は「異なる利用者IDで記録されること」を示すもので、本人確認ではありません（D-16）。本番では正式な認証に差し替えます。</p>
    </div>
  );
}

function DemoPanel() {
  const { data: me } = useMe();
  const qc = useQueryClient();
  const [base, setBase] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();
  const reset = useMutation({ mutationFn: () => post('/api/demo/reset', base ? { base_date: base } : {}), onSuccess: (r: Row) => { setMsg(`デモデータをリセットしました（業務日付 ${r.business_date}）`); qc.invalidateQueries(); } });
  const advance = useMutation({ mutationFn: () => post('/api/demo/advance', {}), onSuccess: (r: Row) => { setMsg(`業務日付を ${r.business_date} に進めました`); qc.invalidateQueries(); } });
  const askAdvance = async () => {
    const p = await get<Row>('/api/demo/advance-preview');
    confirm(
      <>
        <p>業務日付を <strong>{p.business_date}</strong> から <strong>{p.next_date}</strong> に進めます。</p>
        {p.draft_results > 0 && <Note kind="warn">製造実績の下書きが {p.draft_results} 件あります。日付を進めると、それらは投入・登録できなくなり、中止して開始し直す必要があります。</Note>}
        {p.released_due_today > 0 && <Note kind="warn">本日が製造予定日で未開始の確定済み指示が {p.released_due_today} 件あります。日付を進めると予定日超過になり、計画担当が日付を直して確定し直すまで開始できません。</Note>}
      </>,
      () => advance.mutate(),
    );
  };
  return (
    <div className="card demo-panel">
      <h3>デモ用メニュー（管理者）</h3>
      <div className="row">
        <label>基準日 <input className="input" type="date" value={base} onChange={(e) => setBase(e.target.value)} /></label>
        <button className="btn danger" onClick={() => confirm(<p>デモデータをリセットします。登録した内容はすべて消え、業務日付は {base || '今日（システム日付）'} になります。</p>, () => reset.mutate())}>デモデータをリセット</button>
      </div>
      <div className="row">
        <span>現在の業務日付：<strong>{me!.settings.business_date}</strong></span>
        <button className="btn" disabled={!me!.settings.allow_date_advance} onClick={askAdvance}>業務日付を1日進める</button>
        {!me!.settings.allow_date_advance && <span className="muted">（この環境では日付送りは無効です）</span>}
      </div>
      <ErrorBox error={reset.error ?? advance.error} />
      {msg && <Note kind="ok">{msg}</Note>}
      {dialog}
    </div>
  );
}
