-- The clip length that the owner chooses for a Classic or Lemo draft, in seconds (api/src/clip-length.ts).
-- 60 is what every draft was before there was a choice. Parallax keeps its own target length in its settings.
ALTER TABLE drafts ADD COLUMN IF NOT EXISTS target_seconds INTEGER NOT NULL DEFAULT 60;
