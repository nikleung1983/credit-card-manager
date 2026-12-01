ALTER TABLE `offers` ADD COLUMN `pool_key` text;
--> statement-breakpoint
ALTER TABLE `offers` ADD COLUMN `pool_min_spend` real;
--> statement-breakpoint
ALTER TABLE `offers` ADD COLUMN `pool_monthly_cap` real;
