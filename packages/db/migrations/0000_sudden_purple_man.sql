CREATE TABLE `allergens` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`category` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `allergens_code_unique` ON `allergens` (`code`);--> statement-breakpoint
CREATE TABLE `app_settings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_settings_key_unique` ON `app_settings` (`key`);--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`occurred_at` text NOT NULL,
	`user_id` integer,
	`action` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` integer,
	`reason` text,
	`before` text,
	`after` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE INDEX `ix_audit_entity` ON `audit_logs` (`entity`,`entity_id`);--> statement-breakpoint
CREATE INDEX `ix_audit_time` ON `audit_logs` (`occurred_at`);--> statement-breakpoint
CREATE TABLE `bom_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bom_version_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`component_item_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`input_qty` integer,
	`input_unit_id` integer,
	`loss_rate_permille` integer DEFAULT 0 NOT NULL,
	`unit_price` integer,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`bom_version_id`) REFERENCES `bom_versions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`component_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`input_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_bom_lines_version` ON `bom_lines` (`bom_version_id`);--> statement-breakpoint
CREATE TABLE `bom_versions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_item_id` integer NOT NULL,
	`version_no` integer NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`effective_from` text,
	`effective_to` text,
	`base_output_qty` integer NOT NULL,
	`shelf_life_days` integer,
	`change_reason` text DEFAULT '' NOT NULL,
	`approved_by` integer,
	`approved_at` text,
	`retired_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`product_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_bom_version` ON `bom_versions` (`product_item_id`,`version_no`);--> statement-breakpoint
CREATE INDEX `ix_bom_product_status` ON `bom_versions` (`product_item_id`,`status`);--> statement-breakpoint
CREATE TABLE `changeover_checks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`production_line_id` integer NOT NULL,
	`prev_production_result_id` integer,
	`next_production_order_id` integer NOT NULL,
	`next_release_no` integer NOT NULL,
	`prev_allergen_ids` text NOT NULL,
	`next_allergen_ids` text NOT NULL,
	`removed_allergen_ids` text NOT NULL,
	`business_date` text NOT NULL,
	`checklist` text,
	`swab_test_result` text,
	`performed_by` integer NOT NULL,
	`confirmed_by` integer NOT NULL,
	`performed_at` text NOT NULL,
	`result` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`production_line_id`) REFERENCES `production_lines`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`prev_production_result_id`) REFERENCES `production_results`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`next_production_order_id`) REFERENCES `production_orders`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`performed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`confirmed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "cc_two_people" CHECK("changeover_checks"."performed_by" <> "changeover_checks"."confirmed_by")
);
--> statement-breakpoint
CREATE INDEX `ix_cc_lookup` ON `changeover_checks` (`production_line_id`,`prev_production_result_id`,`next_production_order_id`,`next_release_no`,`id`);--> statement-breakpoint
CREATE TABLE `customers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`customer_type` text DEFAULT '卸' NOT NULL,
	`address` text DEFAULT '' NOT NULL,
	`phone` text DEFAULT '' NOT NULL,
	`shelf_life_rule` text DEFAULT 'none' NOT NULL,
	`shelf_life_min_days` integer,
	`shelf_life_min_ratio_num` integer,
	`shelf_life_min_ratio_den` integer,
	`default_order_unit_id` integer,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`default_order_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `customers_code_unique` ON `customers` (`code`);--> statement-breakpoint
CREATE TABLE `import_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`import_type` text NOT NULL,
	`file_name` text NOT NULL,
	`encoding` text NOT NULL,
	`mapping_id` integer,
	`mapping` text,
	`mode` text DEFAULT 'insert_only' NOT NULL,
	`status` text DEFAULT 'uploaded' NOT NULL,
	`total_rows` integer DEFAULT 0 NOT NULL,
	`insert_count` integer DEFAULT 0 NOT NULL,
	`update_count` integer DEFAULT 0 NOT NULL,
	`error_count` integer DEFAULT 0 NOT NULL,
	`executed_by` integer,
	`committed_at` text,
	`headers` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`mapping_id`) REFERENCES `import_mappings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`executed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `import_mappings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`import_type` text NOT NULL,
	`name` text NOT NULL,
	`mapping` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_import_mapping` ON `import_mappings` (`import_type`,`name`);--> statement-breakpoint
CREATE TABLE `import_rows` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`import_job_id` integer NOT NULL,
	`row_no` integer NOT NULL,
	`raw` text NOT NULL,
	`normalized` text,
	`action` text,
	`status` text,
	`errors` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`import_job_id`) REFERENCES `import_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ix_import_rows_job` ON `import_rows` (`import_job_id`,`row_no`);--> statement-breakpoint
CREATE TABLE `inventory_balances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lot_id` integer NOT NULL,
	`location_id` integer NOT NULL,
	`qty` integer DEFAULT 0 NOT NULL,
	`allocated_qty` integer DEFAULT 0 NOT NULL,
	`reserved_qty` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`lot_id`) REFERENCES `lots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "balance_not_over_allocated" CHECK("inventory_balances"."allocated_qty" + "inventory_balances"."reserved_qty" <= "inventory_balances"."qty"),
	CONSTRAINT "balance_non_negative" CHECK("inventory_balances"."qty" >= 0 AND "inventory_balances"."allocated_qty" >= 0 AND "inventory_balances"."reserved_qty" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_balance_lot_loc` ON `inventory_balances` (`lot_id`,`location_id`);--> statement-breakpoint
CREATE TABLE `inventory_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`occurred_at` text NOT NULL,
	`tx_type` text NOT NULL,
	`lot_id` integer NOT NULL,
	`location_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`ref_type` text,
	`ref_id` integer,
	`input_qty` integer,
	`input_unit_id` integer,
	`reason` text,
	`user_id` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`lot_id`) REFERENCES `lots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`input_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_tx_ship_cancel` ON `inventory_transactions` (`ref_type`,`ref_id`) WHERE "inventory_transactions"."tx_type" = 'ship_cancel';--> statement-breakpoint
CREATE INDEX `ix_tx_lot` ON `inventory_transactions` (`lot_id`,`location_id`);--> statement-breakpoint
CREATE TABLE `item_allergens` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` integer NOT NULL,
	`allergen_id` integer NOT NULL,
	`source` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`allergen_id`) REFERENCES `allergens`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_item_allergen` ON `item_allergens` (`item_id`,`allergen_id`);--> statement-breakpoint
CREATE TABLE `items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`item_type` text NOT NULL,
	`is_set` integer DEFAULT false NOT NULL,
	`base_unit_id` integer NOT NULL,
	`default_unit_id` integer NOT NULL,
	`expiry_type` text NOT NULL,
	`shelf_life_days` integer,
	`provisional_shelf_life_days` integer DEFAULT 0 NOT NULL,
	`storage_temp` text DEFAULT 'ambient' NOT NULL,
	`default_location_id` integer,
	`default_line_id` integer,
	`safety_stock_qty` integer DEFAULT 0 NOT NULL,
	`lot_size_min_qty` integer DEFAULT 0 NOT NULL,
	`lot_size_step_qty` integer DEFAULT 0 NOT NULL,
	`lead_days` integer DEFAULT 0 NOT NULL,
	`target_yield_permille` integer,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`base_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`default_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`default_location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`default_line_id`) REFERENCES `production_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "items_set_only_product" CHECK("items"."is_set" = 0 OR "items"."item_type" = 'product')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `items_code_unique` ON `items` (`code`);--> statement-breakpoint
CREATE TABLE `locations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`location_type` text NOT NULL,
	`storage_temp` text DEFAULT 'ambient' NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `locations_code_unique` ON `locations` (`code`);--> statement-breakpoint
CREATE TABLE `lots` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lot_no` text NOT NULL,
	`item_id` integer NOT NULL,
	`origin` text NOT NULL,
	`material_receipt_id` integer,
	`production_result_id` integer,
	`opening_source_key` text,
	`supplier_id` integer,
	`supplier_lot_no` text,
	`made_on` text NOT NULL,
	`expiry_date` text,
	`usable_from` text NOT NULL,
	`expiry_confirmed` integer DEFAULT true NOT NULL,
	`expiry_confirmed_by` integer,
	`expiry_confirmed_at` text,
	`expiry_basis` text,
	`allergen_ids` text NOT NULL,
	`status` text DEFAULT 'available' NOT NULL,
	`hold_reason` text,
	`held_by` integer,
	`held_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`material_receipt_id`) REFERENCES `material_receipts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`production_result_id`) REFERENCES `production_results`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`expiry_confirmed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`held_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lots_lot_no_unique` ON `lots` (`lot_no`);--> statement-breakpoint
CREATE UNIQUE INDEX `lots_production_result_id_unique` ON `lots` (`production_result_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lots_opening_source_key_unique` ON `lots` (`opening_source_key`);--> statement-breakpoint
CREATE INDEX `ix_lots_fefo` ON `lots` (`item_id`,`expiry_date`,`made_on`,`lot_no`);--> statement-breakpoint
CREATE TABLE `material_receipts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`receipt_no` text NOT NULL,
	`received_on` text NOT NULL,
	`supplier_id` integer,
	`item_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`input_qty` integer,
	`input_unit_id` integer,
	`location_id` integer NOT NULL,
	`inspection` text,
	`unit_price` integer,
	`received_by` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`input_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`received_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `material_receipts_receipt_no_unique` ON `material_receipts` (`receipt_no`);--> statement-breakpoint
CREATE TABLE `production_consumptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`production_result_id` integer NOT NULL,
	`bom_line_id` integer,
	`lot_id` integer NOT NULL,
	`location_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`input_qty` integer,
	`input_unit_id` integer,
	`status` text DEFAULT 'reserved' NOT NULL,
	`fefo_rank` integer DEFAULT 1 NOT NULL,
	`override_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`production_result_id`) REFERENCES `production_results`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bom_line_id`) REFERENCES `bom_lines`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lot_id`) REFERENCES `lots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`input_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_pc_lot` ON `production_consumptions` (`lot_id`,`location_id`,`status`);--> statement-breakpoint
CREATE INDEX `ix_pc_result` ON `production_consumptions` (`production_result_id`);--> statement-breakpoint
CREATE TABLE `production_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`changeover_mode` text DEFAULT 'allergen_diff' NOT NULL,
	`output_location_id` integer,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`output_location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `production_lines_code_unique` ON `production_lines` (`code`);--> statement-breakpoint
CREATE TABLE `production_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_no` text NOT NULL,
	`item_id` integer NOT NULL,
	`bom_version_id` integer,
	`production_line_id` integer,
	`planned_date` text NOT NULL,
	`sequence` integer DEFAULT 0 NOT NULL,
	`planned_qty` integer NOT NULL,
	`original_planned_qty` integer,
	`planned_minutes` integer,
	`allergen_ids` text,
	`release_no` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'planned' NOT NULL,
	`is_locked` integer DEFAULT false NOT NULL,
	`qty_change_reason` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bom_version_id`) REFERENCES `bom_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`production_line_id`) REFERENCES `production_lines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `production_orders_order_no_unique` ON `production_orders` (`order_no`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_po_line_in_progress` ON `production_orders` (`production_line_id`) WHERE "production_orders"."status" = 'in_progress';--> statement-breakpoint
CREATE INDEX `ix_po_item_date` ON `production_orders` (`item_id`,`planned_date`);--> statement-breakpoint
CREATE INDEX `ix_po_bom` ON `production_orders` (`bom_version_id`);--> statement-breakpoint
CREATE TABLE `production_results` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`production_order_id` integer NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`start_kind` text DEFAULT 'new' NOT NULL,
	`business_date` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`good_qty` integer DEFAULT 0 NOT NULL,
	`defect_qty` integer DEFAULT 0 NOT NULL,
	`good_input` text,
	`defect_input` text,
	`defect_reason` text DEFAULT '' NOT NULL,
	`worker_id` integer,
	`changeover_check_id` integer,
	`revision_no` integer DEFAULT 0 NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`production_order_id`) REFERENCES `production_orders`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`worker_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_pr_order_draft` ON `production_results` (`production_order_id`) WHERE "production_results"."status" = 'draft';--> statement-breakpoint
CREATE INDEX `ix_pr_order` ON `production_results` (`production_order_id`);--> statement-breakpoint
CREATE TABLE `sales_order_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sales_order_id` integer NOT NULL,
	`line_no` integer NOT NULL,
	`item_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`input_qty` integer,
	`input_unit_id` integer,
	`input_breakdown` text,
	`unit_price` integer,
	`shipped_qty` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`needs_reallocation` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`sales_order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`input_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_sol_line` ON `sales_order_lines` (`sales_order_id`,`line_no`);--> statement-breakpoint
CREATE TABLE `sales_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_no` text NOT NULL,
	`customer_id` integer NOT NULL,
	`order_date` text NOT NULL,
	`ship_date` text NOT NULL,
	`customer_order_no` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sales_orders_order_no_unique` ON `sales_orders` (`order_no`);--> statement-breakpoint
CREATE INDEX `ix_so_customer` ON `sales_orders` (`customer_id`);--> statement-breakpoint
CREATE INDEX `ix_so_ship_date` ON `sales_orders` (`ship_date`);--> statement-breakpoint
CREATE TABLE `shipment_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`shipment_id` integer NOT NULL,
	`sales_order_line_id` integer NOT NULL,
	`lot_id` integer NOT NULL,
	`location_id` integer NOT NULL,
	`qty` integer NOT NULL,
	`status` text DEFAULT 'allocated' NOT NULL,
	`release_reason` text,
	`fefo_rank` integer DEFAULT 1 NOT NULL,
	`override_reason` text,
	`picked` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`shipment_id`) REFERENCES `shipments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`sales_order_line_id`) REFERENCES `sales_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lot_id`) REFERENCES `lots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `locations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_sl_lot` ON `shipment_lines` (`lot_id`,`location_id`,`status`);--> statement-breakpoint
CREATE TABLE `shipments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`shipment_no` text NOT NULL,
	`sales_order_id` integer NOT NULL,
	`ship_date` text NOT NULL,
	`status` text DEFAULT 'allocated' NOT NULL,
	`shipped_at` text,
	`shipped_by` integer,
	`cancelled_at` text,
	`cancelled_by` integer,
	`cancel_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`sales_order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`shipped_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`cancelled_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `shipments_shipment_no_unique` ON `shipments` (`shipment_no`);--> statement-breakpoint
CREATE TABLE `suppliers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`phone` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `suppliers_code_unique` ON `suppliers` (`code`);--> statement-breakpoint
CREATE TABLE `unit_conversions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` integer,
	`from_unit_id` integer NOT NULL,
	`to_unit_id` integer NOT NULL,
	`factor_milli` integer NOT NULL,
	`is_approximate` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`from_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "unit_conv_factor_positive" CHECK("unit_conversions"."factor_milli" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_unit_conv_item` ON `unit_conversions` (`item_id`,`from_unit_id`) WHERE "unit_conversions"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_unit_conv_common` ON `unit_conversions` (`from_unit_id`) WHERE "unit_conversions"."item_id" IS NULL;--> statement-breakpoint
CREATE TABLE `units` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`dimension` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `units_code_unique` ON `units` (`code`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`created_by` integer,
	`updated_by` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_code_unique` ON `users` (`code`);