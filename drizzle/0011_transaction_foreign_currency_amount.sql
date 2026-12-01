ALTER TABLE `transactions` ADD COLUMN `foreign_amount` real;
--> statement-breakpoint
ALTER TABLE `transactions` ADD COLUMN `foreign_currency` text;
--> statement-breakpoint
ALTER TABLE `statement_lines` ADD COLUMN `foreign_amount` real;
--> statement-breakpoint
ALTER TABLE `statement_lines` ADD COLUMN `foreign_currency` text;
