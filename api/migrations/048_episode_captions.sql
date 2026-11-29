CREATE TABLE episode_social_captions (
  episode_id uuid PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  captions jsonb NOT NULL
);

-- Reserve each paid generation before submission. Later reads only poll its receipt.
CREATE TABLE episode_caption_requests (
  id uuid PRIMARY KEY,
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  model text NOT NULL,
  platforms text[] NOT NULL,
  state text NOT NULL DEFAULT 'submitting' CHECK (state IN ('submitting','pending','done','failed','unknown')),
  response_id text,
  captions jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  poll_after timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX episode_caption_in_flight ON episode_caption_requests (episode_id)
  WHERE state IN ('submitting','pending');
