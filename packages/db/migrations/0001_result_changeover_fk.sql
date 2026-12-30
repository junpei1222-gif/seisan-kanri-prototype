-- 実績を参照するロットや切替確認があっても、外部キー検査を有効にしたまま移行する。
-- 既存の参照先が存在しない場合は UPDATE で失敗し、移行全体がロールバックされる。
ALTER TABLE production_results RENAME COLUMN changeover_check_id TO old_check_id;
--> statement-breakpoint
ALTER TABLE production_results ADD COLUMN changeover_check_id INTEGER REFERENCES changeover_checks(id);
--> statement-breakpoint
UPDATE production_results SET changeover_check_id = old_check_id WHERE old_check_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE production_results DROP COLUMN old_check_id;
