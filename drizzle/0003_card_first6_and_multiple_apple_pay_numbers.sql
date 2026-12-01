ALTER TABLE cards ADD COLUMN first6 TEXT;
--> statement-breakpoint
ALTER TABLE cards ADD COLUMN apple_pay_numbers TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
UPDATE cards
SET apple_pay_numbers = json_array(json_object('last4', apple_pay_last4, 'first6', NULL, 'label', ''))
WHERE apple_pay_last4 IS NOT NULL AND apple_pay_last4 <> '';
