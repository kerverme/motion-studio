CREATE TABLE caption_rule_versions (
  platform text NOT NULL, version integer NOT NULL, rules jsonb NOT NULL,
  sources jsonb NOT NULL, effective_at date, change_note text NOT NULL, created_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY(platform,version)
);
CREATE TABLE caption_rule_heads (
  platform text PRIMARY KEY, version integer NOT NULL, checked_at timestamptz, attempted_at timestamptz,
  problem text, source_signature text, review jsonb, FOREIGN KEY(platform,version) REFERENCES caption_rule_versions(platform,version)
);
CREATE TABLE caption_rule_checks (
  run_key text NOT NULL, platform text NOT NULL, lease uuid NOT NULL, started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz, outcome text, PRIMARY KEY(run_key,platform)
);
CREATE TABLE caption_rule_manual_runs (id uuid PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz);
CREATE UNIQUE INDEX caption_rule_single_manual_run ON caption_rule_manual_runs((true)) WHERE finished_at IS NULL;
ALTER TABLE episode_caption_requests ADD COLUMN editorial jsonb, ADD COLUMN provider_state text,
  ADD COLUMN reviewed_platforms text[] NOT NULL DEFAULT '{}', ADD COLUMN reviewed_at timestamptz;
CREATE INDEX caption_episode_latest ON episode_caption_requests(episode_id,created_at DESC);
CREATE TABLE caption_approvals (
  episode_id uuid REFERENCES episodes(id) ON DELETE CASCADE, platform text, caption text NOT NULL,
  rule_version integer, request_id uuid REFERENCES episode_caption_requests(id), audience text,
  saved_at timestamptz, approved boolean NOT NULL, PRIMARY KEY(episode_id,platform)
);
-- Legacy editor rows do not distinguish automatic saves from explicit owner approval.
-- They remain editable. Confirmed historical posts are available through publish_log.
ALTER TABLE publish_log ADD COLUMN caption_tags text[], ADD COLUMN caption_rule_version integer;
CREATE TABLE caption_example_searches (
  id uuid PRIMARY KEY, topic_key text NOT NULL, state text NOT NULL, started_at timestamptz DEFAULT now() NOT NULL,
  checked_at timestamptz, examples jsonb, problem text
);
CREATE UNIQUE INDEX caption_example_running ON caption_example_searches(topic_key) WHERE state='running';
CREATE INDEX caption_example_recent ON caption_example_searches(topic_key,checked_at DESC) WHERE state='done';
