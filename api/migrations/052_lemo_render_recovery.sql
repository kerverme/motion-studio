-- Keep an immutable approval for each additional batch. The original reservations
-- (including an executor that timed out) remain available for reconciliation.
CREATE TABLE lemo_repair_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES jobs(id), revision text NOT NULL, quote jsonb NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(), UNIQUE(job_id,revision)
);
CREATE TABLE lemo_replaced_calls (
  call_id uuid PRIMARY KEY REFERENCES creative_calls(id),
  approval_id uuid NOT NULL REFERENCES lemo_repair_approvals(id)
);
ALTER TABLE creative_calls ADD COLUMN repair_id uuid REFERENCES lemo_repair_approvals(id);
ALTER TABLE creative_calls ADD COLUMN render_request jsonb;
-- Operations staff can attest to the outcome of a pre-receipt executor only
-- after correlating the sandbox termination and its output audit to this call.
CREATE TABLE lemo_executor_attestations (
  call_id uuid PRIMARY KEY REFERENCES creative_calls(id), request_hash text NOT NULL,
  sandbox_id text NOT NULL, termination_reference text NOT NULL, output_reference text NOT NULL,
  recorded_by text NOT NULL DEFAULT current_user, recorded_at timestamptz NOT NULL DEFAULT now()
);
