ALTER TABLE `cards` ADD COLUMN `statement_day_of_month` integer;
--> statement-breakpoint
ALTER TABLE `cards` ADD COLUMN `statement_reminder_dismissed_for` text;
--> statement-breakpoint
ALTER TABLE `statements` ADD COLUMN `statement_date` text;
