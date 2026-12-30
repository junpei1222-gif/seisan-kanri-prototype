-- D-36：lots.allergens_confirmed の既定値を true → false（未確認）に変える。
-- テーブルを作り直すと外部キー参照中の lots を DROP することになるため、この列だけを付け替える（SQLite の DROP COLUMN は FK・索引のない列で可）。
-- 付け替えた直後は全行が 0（未確認）になるので、確認済みとする根拠がある行だけを 1 に戻す。
ALTER TABLE `lots` ADD `allergens_confirmed_new` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `lots` SET `allergens_confirmed_new` = 1
-- 取込後に品目区分が変わっていても、旧列で未確認だったものを確認済みに引き上げない。
WHERE `allergens_confirmed` = 1 AND (
  -- 根拠付きの確認操作を通った（S02で設定者・日時が残っている）
  `allergens_confirmed_by` IS NOT NULL
  -- 入荷・製造ロットの含有は、確定済みの品目マスタ・投入ロットから導出したもの（D-12）
  OR `origin` IN ('received', 'produced')
  -- 期首の原材料・資材は品目に付いた含有を写して確定とする（D-33）
  OR (`origin` = 'opening' AND `item_id` IN (SELECT `id` FROM `items` WHERE `item_type` IN ('material', 'packaging')))
  -- 期首の製品・中間品でも、D-33 の実装（0002 適用後）で未確認として作られ、その後に確認されたものは上で拾われる。
  -- 確認の記録がないもの（0002 の既定値 true のまま取り込まれた旧ロットを含む）は 0 のまま＝要確認に戻す。
);--> statement-breakpoint
ALTER TABLE `lots` DROP COLUMN `allergens_confirmed`;--> statement-breakpoint
ALTER TABLE `lots` RENAME COLUMN `allergens_confirmed_new` TO `allergens_confirmed`;
