# Parallax image reservations — independent audit (2026-12-16)

Status: **proposal**. No code is changed. Parallax is owned by Codex; this audit
recommends a change for that owner to implement and review. Figures below are
computed from production commit `0dd9e1b`.

## Question

Why does a 65-image 2K Parallax project need more than $20 of image reservations
when the expected image output cost is much lower? How can that be reduced without
weakening budget enforcement or the protection against duplicate charges?

## Short answer

The reservation per image is a fixed worst-case floor, not a bound derived from
the request. Every 2K output reserves $0.308448 (`minimumImageCap`,
`api/src/parallax-quote.ts`), and operator caps below it are rejected. 84% of that
floor is an input and reasoning allowance sized to the model's whole context
window (131,072 input tokens) plus 8,192 reasoning tokens. The adapter never sends
anything close to that much input. In packed mode the allowance is also charged
once per output image, although one call produces several images.

| 65 images at 2K | USD | Share |
|---|---:|---:|
| Output images (65 × $0.0504) | 3.276 | 16% |
| Input allowance (65 × 131,072 tokens × $1.50/M) | 12.780 | 64% |
| Reasoning allowance (65 × 8,192 tokens × $7.50/M) | 3.994 | 20% |
| **Reserved today** | **20.049** | |

## Evidence

- The quote reserves `units × rate` for each image unit, where the rate must be
  at least `minimumImageCap(tier) = IMAGE_USD[tier] + (131072×1.50 + 8192×7.50)/1e6`,
  that is $0.308448 at 2K and $0.291648 at 1K (`parallax-quote.ts`, `add()` and
  `minimumImageCap`). 60 images give $18.50688, which matches `RELEASE.md`.
- In packed mode, `pack:<scene>` reserves `layers.length` units, so the input and
  reasoning allowance is counted once per output rather than once per call.
- The request is bounded far below the allowance (`lemo-worker/lemo_worker/parallax/images.py`):
  - at most 14 reference images (`MAX_REFS`);
  - a prompt of at most 24,576 bytes;
  - a fixed instruction of a few hundred bytes;
  - layer and plate calls send one reference.
- Reasoning is *not* bounded by the request (`thinking_level: "high"` for
  registered layers), so 8,192 reasoning tokens is an assumption that nothing
  enforces.
- Provider usage (token counts) is captured per call (`images.py`, `usage`), but
  `billing.paid()` removes `verified_usd` ("No provider may set verified_usd from an
  estimate"). So `creative_calls.actual_usd` stays NULL, and the ledger's
  overrun check (`creative_ledger.py`, `actual > cap`) never runs for Parallax.
- Budget use is `sum(actual_usd ?? reserved_usd)`, so reservations count in full
  until they are reconciled. That is correct for safety, but it means an
  oversized reservation keeps blocking budget.

Production state at the time of the audit:
- Full production is off, behind three independent stops:
  - API readiness requires `PARALLAX_PRODUCTION`;
  - the quote requires `PARALLAX_CAPS_JSON`;
  - the worker claim requires `PARALLAX_PRODUCTION`.
- Only the private one-scene trial is live. It reserves the same floor at 1K
  (`.292 × outputs`, `parallax/trial.py`).

## Root cause

The floor is a deliberate conservative ceiling, but it is miscalibrated in two ways:

1. It reserves for an input size the adapter cannot send (the whole context window
   instead of the actual reference-and-prompt bound).
2. Packed calls pay the per-call input and reasoning allowance once for every output.

## Recommendation

Keep every existing protection:
- reservation before the request;
- the owner-approved hard cap;
- `UNIQUE(job_id, call_key)` and the request hash;
- an uncertain outcome goes to reconciliation and is never resent;
- no automatic cap raise;
- operator-verified rates.

Change how the per-call ceiling is computed, and add two checks that make the
smaller ceiling safe.

1. **Per-call ceiling derived from the request.** For each planned image call:

   `cap = outputs × output_rate + (refs × ref_tokens + prompt_bytes + instruction_bytes) × input_rate + reasoning_allowance × reasoning_rate`

   Input and reasoning are counted **once per call**, including packed calls. Use
   the planned reference count. Bytes are a safe upper bound for text tokens.
   `ref_tokens` is the provider's token count for one reference image at the
   configured media resolution.
2. **Worker preflight (fail closed).** Immediately before the request, recompute
   the bound from the actual payload (references sent, prompt bytes) and refuse
   the call if it exceeds the approved unit cap. Then nothing larger than what
   was approved can be sent.
3. **Post-call usage check (fail closed).** Compare provider-reported input,
   reasoning and output tokens with the allowance used for the cap. If any exceeds
   it, mark the call for reconciliation and block further spending on the job. The
   ledger already does this for `actual_usd`. This keeps the "no estimates in
   `verified_usd`" policy, because it compares tokens, not dollars.
4. Update `RELEASE.md` (its "USD 18.50688 at 60 images" example), `COSTS.md` and
   `PROVIDER.md`. Replace the trial's fixed `.292 × outputs` with the same
   function. Add tests for the preflight refusal, the post-call overrun check and
   a packed call that counts its allowance once.

Effect on the 65-image 2K example: 13 scenes, each one main image with 3
references and 4 layers. Prompt bound 25,276 tokens; reasoning allowance 8,192 tokens.

| Model | 65-image 2K reservation |
|---|---:|
| Today | $20.05 |
| Request-derived, separate layer calls | $10.04 |
| Same, packed (one 4-image call per scene) | $6.03 |
| Simpler: one adapter-wide bound (14 references) per image | $12.72 |

Sensitivity: with `ref_tokens` at 1,120, 2,240 or 4,480 the separate-call figure
is $9.89, $10.04 or $10.35. The result does not depend much on that value.

A smaller safe step, if (1) is too large for one change: keep the per-image
floor, but count packed calls once (input and reasoning per call). That fixes the
packed over-count without touching the separate-call path.

Not recommended:
- Rolling or partial reservations, where a cap is reserved as work proceeds.
  They weaken the guarantee that an approved plan cannot exceed its cap.
- Raising the owner's budget to fit the floor.

## To verify before implementing (owner or provider)

1. Official per-token rates for `gemini-nano-banana-3`: input $1.50/M, reasoning
   $7.50/M, image output $30/M with a 2K image = 1,680 tokens. These were checked
   only against search snippets during the audit, not the provider's billing page.
2. The token count of one reference image at the media resolution the adapter
   uses.
3. Whether reasoning at `thinking_level: "high"` can exceed 8,192 tokens. If it
   can, either set a provider-side reasoning budget, if the API offers one, or
   raise the allowance. The post-call check above catches the case either way.
4. Compare with the invoice from the next approved one-scene trial: reported
   tokens and billed amount for each call.

Typical billed cost implied by these rates is roughly $0.06–$0.07 per 2K image
(about $4–5 for 65 images). That is an estimate for context only; it is not
used for any limit.
