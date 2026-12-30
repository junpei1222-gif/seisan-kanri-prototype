-- D-38：含有を「確認済み」と言えるのは確認の記録（設定者・日時、または入荷・製造の記録そのもの）がある場合だけ。
-- 0003 を適用済みのDBにも効くよう、0003 は書き換えず新しい移行として足す。
-- 期首取込のあとで品目区分を変えたロットなど、記録のない確認済みフラグを未確認に戻す。
-- 移行元の台帳や区分変更の履歴から復元は試みない（旧含有の値 allergen_ids は消さない）。
UPDATE `lots` SET `allergens_confirmed` = 0
WHERE `allergens_confirmed` = 1
  AND (`allergens_confirmed_by` IS NULL OR `allergens_confirmed_at` IS NULL)
  AND `origin` NOT IN ('received', 'produced');
