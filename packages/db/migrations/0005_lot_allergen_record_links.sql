-- D-38。0004適用済みでも、空の日時や由来区分だけで確認済みになっていた行を戻す。
-- 入荷・製造の参照先は外部キーで保証する。含有値と確認情報には触れない。
UPDATE lots SET allergens_confirmed = 0
WHERE allergens_confirmed = 1 AND NOT (
  (origin = 'opening' AND allergens_confirmed_by IS NOT NULL AND datetime(allergens_confirmed_at) IS NOT NULL)
  OR (origin = 'received' AND material_receipt_id IS NOT NULL)
  OR (origin = 'produced' AND production_result_id IS NOT NULL)
);
