-- A ticket only permits importing one finished Re:Video asset. Episodes and Buffer use the existing delivery ledger.
CREATE TABLE revideo_import_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  secret_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  selection jsonb,
  episode_id uuid REFERENCES episodes(id)
);
CREATE INDEX revideo_import_expiry ON revideo_import_tickets(expires_at);

CREATE TABLE revideo_clips (
  asset_id uuid PRIMARY KEY,
  project_id text NOT NULL,
  source_job_id uuid,
  episode_id uuid NOT NULL UNIQUE REFERENCES episodes(id),
  media_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  storage_key text NOT NULL UNIQUE,
  sha256 text NOT NULL,
  bytes bigint NOT NULL CHECK(bytes > 0),
  video_model text,
  caption text NOT NULL
);
