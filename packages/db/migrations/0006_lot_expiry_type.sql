-- D-39：ロットに作成時の品目の期限種別を保存する。既存ロットには移行時点の品目の種別を埋める。
ALTER TABLE `lots` ADD `expiry_type` text DEFAULT 'best_before' NOT NULL;--> statement-breakpoint
UPDATE `lots` SET `expiry_type` = (SELECT `items`.`expiry_type` FROM `items` WHERE `items`.`id` = `lots`.`item_id`);--> statement-breakpoint
-- D-41：暫定期限日数を NULL 可にする（0＝入荷日当日、NULL＝未設定）。
-- items は多くの表から外部キー参照されるため、テーブルを作り直さず、この列だけを付け替える（0003 と同じ方法）。
-- 旧実装は 0（旧既定値）を「未設定」として扱っていたので、既存の 0 は未設定（NULL）に直し、1 以上はそのまま引き継ぐ。
ALTER TABLE `items` ADD `provisional_shelf_life_days_new` integer;--> statement-breakpoint
UPDATE `items` SET `provisional_shelf_life_days_new` = CASE WHEN `provisional_shelf_life_days` > 0 THEN `provisional_shelf_life_days` ELSE NULL END;--> statement-breakpoint
ALTER TABLE `items` DROP COLUMN `provisional_shelf_life_days`;--> statement-breakpoint
ALTER TABLE `items` RENAME COLUMN `provisional_shelf_life_days_new` TO `provisional_shelf_life_days`;
