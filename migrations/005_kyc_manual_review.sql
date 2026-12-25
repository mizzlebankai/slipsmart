ALTER TABLE kyc_submissions
  ADD COLUMN IF NOT EXISTS document_type TEXT,
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS date_of_birth TEXT,
  ADD COLUMN IF NOT EXISTS original_filename TEXT,
  ADD COLUMN IF NOT EXISTS mime_type TEXT,
  ADD COLUMN IF NOT EXISTS file_size INTEGER,
  ADD COLUMN IF NOT EXISTS consent_at BIGINT,
  ADD COLUMN IF NOT EXISTS retention_until BIGINT,
  ADD COLUMN IF NOT EXISTS deleted_at BIGINT;

CREATE INDEX IF NOT EXISTS kyc_submissions_pending_idx
  ON kyc_submissions (tenant_id, user_id, status);
