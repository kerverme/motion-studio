-- A look-up of a video model's guide costs money and waits for the owner's press. The row keeps the request as it was
-- approved, when it was approved, when it was sent and why it brought nothing.
-- Rows without approved_at are look-ups that earlier versions started by themselves.
ALTER TABLE video_model_guide_research
  ADD COLUMN IF NOT EXISTS request jsonb,
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS error text;
