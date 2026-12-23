-- Deletion records: one open or completed record per subject. Idempotent. Owner: ORION.
CREATE UNIQUE INDEX IF NOT EXISTS data_deletions_one_open
  ON data_deletions (subject, subject_id) WHERE status <> 'CANCELLED';

ALTER TABLE data_deletions DROP CONSTRAINT IF EXISTS data_deletions_closed_consistent;
ALTER TABLE data_deletions ADD CONSTRAINT data_deletions_closed_consistent
  CHECK ((status = 'REQUESTED') = (closed_at IS NULL));
