ALTER TABLE caption_example_searches ADD COLUMN tag_measurements jsonb NOT NULL DEFAULT '[]';
CREATE TABLE caption_hashtag_charts (
  platform text PRIMARY KEY,
  entries jsonb NOT NULL DEFAULT '[]',
  observed_at timestamptz,
  attempted_at timestamptz NOT NULL,
  lease uuid NOT NULL,
  next_check_at timestamptz NOT NULL,
  problem text
);
