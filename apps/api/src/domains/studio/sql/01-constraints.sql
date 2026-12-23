-- Studio rules Prisma cannot express. Idempotent. Owner: SOL.

-- At most one answer is being generated per conversation (no two concurrent turns).
CREATE UNIQUE INDEX IF NOT EXISTS studio_messages_one_streaming
  ON studio_messages (conversation_id) WHERE status = 'STREAMING';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_messages_charged_not_negative') THEN
    ALTER TABLE studio_messages
      ADD CONSTRAINT studio_messages_charged_not_negative CHECK (charged_nano_usd IS NULL OR charged_nano_usd >= 0);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_documents_charged_not_negative') THEN
    ALTER TABLE studio_documents
      ADD CONSTRAINT studio_documents_charged_not_negative CHECK (charged_nano_usd IS NULL OR charged_nano_usd >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_media_jobs_charged_not_negative') THEN
    ALTER TABLE studio_media_jobs
      ADD CONSTRAINT studio_media_jobs_charged_not_negative CHECK (charged_nano_usd IS NULL OR charged_nano_usd >= 0);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_assistants_max_cost_positive') THEN
    ALTER TABLE studio_assistants
      ADD CONSTRAINT studio_assistants_max_cost_positive CHECK (max_cost_nano_usd IS NULL OR max_cost_nano_usd > 0);
  END IF;
END $$;
