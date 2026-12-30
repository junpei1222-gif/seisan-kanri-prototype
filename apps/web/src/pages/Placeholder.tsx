import { IMPLEMENTED_STEP, type ScreenDef } from '@koume/shared';
import { PageHead, Note } from '../ui';

export function Placeholder({ screen }: { screen: ScreenDef }) {
  return (
    <>
      <PageHead id={screen.id} title={screen.name} />
      <Note>この画面は実装ステップ{screen.step}で作ります（設計書 7章）。現在はステップ{IMPLEMENTED_STEP}（マスタと移行・入荷と在庫・受注と生産計画・製造・出荷）まで実装済みです。</Note>
    </>
  );
}
