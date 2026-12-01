ALTER TABLE `transactions` ADD COLUMN `statement_id` integer REFERENCES `statements`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
UPDATE `transactions`
SET `statement_id` = (
  SELECT `statement_lines`.`statement_id`
  FROM `statement_lines`
  WHERE `statement_lines`.`matched_transaction_id` = `transactions`.`id`
    AND `statement_lines`.`status` IN ('matched', 'imported')
  ORDER BY `statement_lines`.`id` DESC
  LIMIT 1
)
WHERE EXISTS (
  SELECT 1
  FROM `statement_lines`
  WHERE `statement_lines`.`matched_transaction_id` = `transactions`.`id`
    AND `statement_lines`.`status` IN ('matched', 'imported')
);
