ALTER TABLE `transactions` ADD COLUMN `claim_status` text DEFAULT 'unclaimed' NOT NULL;
--> statement-breakpoint
ALTER TABLE `transactions` ADD COLUMN `claimed_at` integer;
