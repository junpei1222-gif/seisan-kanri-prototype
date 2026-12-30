ALTER TABLE `lots` ADD `allergens_confirmed` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `lots` ADD `allergens_confirmed_by` integer REFERENCES users(id);--> statement-breakpoint
ALTER TABLE `lots` ADD `allergens_confirmed_at` text;