ALTER TABLE ledger_entries
  ADD COLUMN IF NOT EXISTS currency_code TEXT;

UPDATE ledger_entries
SET currency_code = NULLIF(UPPER(metadata_json::JSONB ->> 'currency'), '')
WHERE currency_code IS NULL
  AND metadata_json::JSONB ? 'currency';
