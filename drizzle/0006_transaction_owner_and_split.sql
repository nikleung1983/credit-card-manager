ALTER TABLE `transactions` ADD COLUMN `owner` text DEFAULT '自己' NOT NULL;
--> statement-breakpoint
ALTER TABLE `transactions` ADD COLUMN `split_with` text;
--> statement-breakpoint
ALTER TABLE `transactions` ADD COLUMN `split_percent` real;
