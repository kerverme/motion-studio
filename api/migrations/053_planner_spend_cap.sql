-- Optional hard USD cap for Classic planning, shared by a draft and every retry or rewrite
-- of it (lineage_id = drafts.creative->>'spend_lineage'). Each model or Firecrawl request
-- reserves its maximum cost here before it is sent; a reservation is replaced by the billed
-- amount once, or stays counted when the outcome is unknown. Read only by motion-api.
CREATE TABLE IF NOT EXISTS planner_spend_caps (
  lineage_id uuid PRIMARY KEY,
  cap_usd numeric(10,2) NOT NULL CHECK (cap_usd > 0 AND cap_usd <= 100),
  blocked_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS planner_spend_requests (
  lineage_id uuid NOT NULL REFERENCES planner_spend_caps(lineage_id),
  draft_id uuid NOT NULL,
  turn integer NOT NULL,
  call_key text NOT NULL,
  stage text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  reserved_usd numeric(14,8) NOT NULL CHECK (reserved_usd >= 0),
  actual_usd numeric(14,8) CHECK (actual_usd >= 0),
  prompt_tokens bigint,
  output_tokens bigint,
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY (draft_id, turn, call_key)
);
CREATE INDEX IF NOT EXISTS planner_spend_requests_lineage_idx ON planner_spend_requests(lineage_id);
