# Classic separate brains: paid smoke test plan

**Status: run once, on 2026-12-17, with the owner's approval. It cost $2.24 of the $5 cap.** Both brains and the cap
worked as planned; one scene had a drawing defect. This page keeps the plan. Running it again needs the owner's approval
of the plan and its cap in the current conversation ([AGENTS.md](../../AGENTS.md), "Paid requests"). Owner-facing labels
are quoted in Thai as the app shows them.

## What it tests

One Classic draft, end to end up to the preview, with:

| | Value |
|---|---|
| Writing brain ("สมองเขียนบท") | GPT-6.2 Sol (`gpt-6.2-sol`), level High |
| Drawing brain ("สมองวาดฉาก") | Claude Sonnet 5.5 (`claude-sonnet-5-5`), level High |
| Spending cap | $5.00 (฿170 at 34 THB/USD), enforced by `motion-api` (see [BRAINS.md](BRAINS.md#spending-cap-optional-server-side)) |
| Auto-production | Off. Drafts with brain settings are always created with `auto_produce: false` |
| Stops at | The production confirmation. Do **not** produce: no narration, music, SFX or render |

The cap covers every planner request of the draft: OpenAI research and source checks (including
Web Search calls), writing, drawing, scene repair, approval turns, retries, rewrites and any
Firecrawl scrape the draft starts.

Outside the cap, because they are separate owner actions with their own routes: creating or
refreshing a character from a photo (`POST /app/api/studio/characters`,
`PUT /app/api/studio/characters/:id/reference`), topic suggestions
(`POST /app/api/studio/topic-suggestions`) and trend research. The smoke test uses none of them:
type the story, and use an existing character or none.

## 1. Preconditions (owner)

1. [kerverme/motion-studio#40](https://github.com/kerverme/motion-studio/pull/40) reviewed
   (including the Codex review) and merged into `codex/prompt-ab-sol-20261114`, with the CI of
   [kerverme/motion-studio#32](https://github.com/kerverme/motion-studio/pull/32) green on the merge commit.
2. Deploy **`motion-api` only**, pinned to that commit. No worker deploy or restart is needed:
   migration 053 adds two new tables that only `motion-api` reads.
3. In the `motion-api` deploy logs, check `migration applied: 053_planner_spend_cap.sql`, then
   `GET /health` returns 200 and the queue keeps polling without repeated errors.
4. Billing, checked by the owner in each console (an agent cannot see balances):
   - OpenAI: the project of `OPENAI_API_KEY` has a positive balance or an active payment method.
   - Anthropic: the workspace of `ANTHROPIC_API_KEY` has credit.
   - Firecrawl: the account has credits (only used if the planner falls back to a scrape).
5. Recommended backstop: set a provider-side limit as well, for example an OpenAI project budget
   and an Anthropic workspace spend limit of about $10 each, so a defect in the server-side cap
   cannot cost more than that.
6. `FIRECRAWL_USD_PER_CREDIT` is not set on `motion-api`, so the cap counts Firecrawl at $0.02 per
   credit. If the Firecrawl plan costs more per credit, the owner sets this variable before the test.

Verified from Railway (read-only, 2026-12-17): `motion-api` runs `0dd9e1b` (deployment
`408abb9c`, SUCCESS) and has variables named `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`FIRECRAWL_API_KEY` and `GEMINI_API_KEY` (names only; values not read). Its logs from
2026-12-16 00:00Z to 2026-12-17 07:20Z contain no OpenAI, Anthropic or Firecrawl key, quota,
billing or rate-limit errors. This does not prove the keys work: the check below does.

## 2. Free checks after the deploy (no generation)

1. Open `/app`, choose Classic, open "การใช้โมเดล Classic" and press "อัปเดตรายชื่อโมเดล".
   This only lists models from each provider (`GET /app/api/studio/brain-models?refresh=1`).
   - Writing brain list shows GPT-6.2 Sol with level High.
   - Drawing brain list shows Claude Sonnet 5.5 with level High.
   - If a provider shows "ตรวจรายชื่อโมเดลของ … ไม่สำเร็จ หรือคีย์ไม่ผ่านการยืนยัน", stop: the key
     or the account is not ready.
2. Type `5` in "เพดานค่าใช้จ่ายของร่างนี้ (USD)": it shows "≈ ฿170".
3. Enforcement check, no provider request: create one Classic draft with the same brains and a
   cap of `0.01`. The first request's reservation is larger than the cap, so the draft must fail
   at once with "ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว: ใช้และจองไว้ $0.00 (฿0) จากเพดาน $0.01 …" and its
   spend line must show "0 คำขอ". This uses one of the 20 drafts allowed per day
   (`MOTION_MAX_DRAFTS_PER_DAY` default). If it sends anything, stop and report: the cap is broken.

## 3. The paid run (only after approval)

1. Create one Classic draft: a short story the owner chooses, writing GPT-6.2 Sol High, drawing
   Claude Sonnet 5.5 High, cap `5`. Leave every other setting at its default.
2. Watch the draft view. The spend line reads
   "เพดานค่าใช้จ่าย $5.00 (฿170) · ใช้แล้ว … · จองไว้ … · เหลือ … · N คำขอ".
3. The run ends in one of two expected ways:
   - **Preview reached**: storyboard and artwork are ready and the production confirmation is
     shown. Do not confirm production. Record the results and stop.
   - **Cap reached**: the draft fails with "ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว … จึงไม่ได้ส่งคำขอนี้ ·
     เก็บบทและภาพที่ทำเสร็จไว้แล้ว". This is the cap working, not a failed test. Do not raise the cap
     or retry with a new draft without a new approval.

Expected size (inference from mocked runs, not a prediction): the first writing turn with
research reserves about $1.00; drawing turns reserve about $0.45 or more each; reservations are
upper bounds and the billed amount is usually lower. Because the next request's full bound must
fit, the run can stop with less than $5 spent.

## 4. Pass, fail and abort

Pass:
- No request is sent after the draft stops; the request count does not grow afterwards.
- Spent + reserved never exceeds $5.00 on the spend line.
- Every request appears as a settled row (no "จองไว้" left once the draft has stopped), unless a
  provider timed out, in which case that reservation stays counted and the draft stops for review.
- The draft is not produced and no production job exists for it.
- Writing stages are billed to GPT-6.2 Sol and drawing and repair stages to Claude Sonnet 5.5 on
  the cost card.

Fail (report to Claude and Codex, do not retry):
- Any request after a stop, a spend line above the cap, or a production job created.
- A block reason "เกินยอดที่จองไว้": a response cost more than its bound. The lineage is already
  blocked; the owner compares the provider console with the ledger before anything else runs.

Abort at once (the owner cancels or simply leaves the draft stopped):
- Provider console spend for the test window above $5.
- Errors about keys, quota or billing.

## 5. What to record

- Draft id, final status, the spend line and the cost card (USD and THB).
- Provider receipts (response ids) per stage from the cost card.
- OpenAI and Anthropic console usage for the test window, compared with the ledger. The ledger is
  a list-price estimate from reported usage; the provider invoice is the source of truth.
- Screenshots of the preview (desktop and mobile) if it was reached.

## 6. Residual risks

- GPT-6.2 Sol's price, model list and Web Search billing could not be checked against OpenAI's
  documentation from this environment (host not allowed); the prices used are those in
  `clip-costs.ts`. Claude Sonnet 5.5 is listed at $2 / $10 per million tokens, matching the table.
- Web Search content above 64,000 tokens per call is caught only after the response (the lineage
  is then blocked).
- Firecrawl's price per credit is a configured value, not read from Firecrawl.
- Only one draft at a time was considered; reservations are serialized with a row lock, which was
  checked on a local PostgreSQL 16 with 8 concurrent writers, not in production.
