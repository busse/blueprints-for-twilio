-- Two price items for custom Twilio Conversation Intelligence language
-- operators, which Twilio prices on input and output characters
-- separately. They're added on their own, because a new enum value can't
-- be used in the transaction that adds it. The next migration
-- (20261217200002_custom_operator_prices.sql) prices them.
--
-- The TypeScript twin is PRICE_ITEMS in src/domain/prices.ts, in the same
-- order. Receipts never price these two: receipt_cost walks its own fixed
-- list, which is RECEIPT_PRICE_ITEMS.

alter type public.price_item add value if not exists 'intelligence_custom_operator_input_characters';
alter type public.price_item add value if not exists 'intelligence_custom_operator_output_characters';
