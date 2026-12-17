# Classic: separate writing and drawing brains

Status: proposed in branch `claude/classic-multi-model-brains`, based on
`codex/prompt-ab-sol-20261114` at `0dd9e1b`. Only `motion-api` changes; there is no migration.

Classic keeps its rendering engine (Python `artkit` code drawn by the planner, art checks,
preview frames, motion review, worker render). This change only decides **which model writes
the story and which model writes the drawing code**, per draft.

## 1. Audit: single-provider assumptions in the base (0dd9e1b)

| Where | Assumption | Effect |
|---|---|---|
| `studio.ts` `PROVIDER = plannerProvider(env)` (line 46) and `MODEL` (48) | One planner provider for the whole service, from env. | Every Classic draft used the global provider. Switching provider meant changing Railway variables. |
| `studio.ts` `configured()` / `llmKey()` (73–75) | Only the global provider's key counts. | No way to tell the owner that Claude works but Gemini has no key. |
| `studio.ts` `generate()` (1170–1280) | `planner = writing?.provider ?? PROVIDER`; the Classic draft has one conversation, and drawing differs only by `drawing_reasoning` on the **same model**. | Writing and drawing were coupled to one model. |
| `studio.ts` `anthropicConversation` (270–300) | `max_tokens: 16000`, the request carries `tool_choice` for focused steps, no thinking replay rules. | Claude 5.5 models reject forced `tool_choice`; new thinking-binding checks could fail on resumed transcripts. |
| `studio.ts` planner adapters | Only `openai` and `anthropic`. `lemo-effort.ts` `levels()` returned `[]` for a Gemini writer ("No Studio planner adapter"). | Gemini could not write or draw Classic. |
| `studio.ts` `GET /app/api/studio/options` (1838–1841) | Model list comes from the global provider only; reasoning levels are OpenAI's list. | The picker could not offer other providers. |
| `studio.ts` create route (2137–2146) | `drawing_reasoning` validated against the global provider and the writer model. | A drawing model could not be chosen at all. |
| `clip-costs.ts` `planning()` | Planner usage priced as one model (`row.model`), with Classic `drawing_usage` split by reasoning only. | Costs of a second provider would be priced at the writer's rates. |
| `planner-checkpoint.ts` | `provider: 'openai'|'anthropic'`, one transcript. | No place to keep a second brain's transcript across restarts. |
| `classic-recovery.ts` | Reads `submit_episode` from OpenAI and Anthropic transcripts only. | Gemini drafts could not be recovered from the checkpoint. |
| `ui.html` Classic panel | One shared picker: writer model from the global provider, drawing level only. Raw model IDs, lowercase levels. | The owner could not see or pick separate brains. |

Lemo and Parallax have their own writer/scene-brain selection (`writing_brain`, `scene_brain`)
and run drawing in the worker; they are **not changed** here.

## 2. Design

### Per-draft snapshot

`drafts.creative.classic_brains` (JSON, existing column, no migration):

```json
{"version":1,"mode":"separate",
 "writing":{"provider":"openai","model":"gpt-6.3-astra","reasoning":"high"},
 "drawing":{"provider":"anthropic","model":"claude-opus-5-5","reasoning":"max"}}
```

- `mode: linked` ("ใช้โมเดลเดียวกัน"): provider and model must be equal; reasoning stays independent.
- `mode: separate` ("เลือกแยก"): any pair. The server never rewrites one brain from the other.
- `drafts.model` / `drafts.reasoning` keep the writer's values, and `creative.drawing_reasoning` the
  drawer's, so older readers (status page, costs, recovery) keep working.
- Drafts without `classic_brains` (all existing drafts, and Lemo/Parallax) run exactly as before
  with the global provider (`draftBrains()` in `classic-brains.ts`): the adapters send the base
  request shape for them (`active.brains` is unset), their usage keeps the base accounting
  (no `usage.stages`, OpenAI cache writes stay inside input tokens) and their cost card is unchanged.
- The global `PROVIDER` is not changed or simulated. Each request is built from the draft's own
  snapshot and the matching key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`).

### One planner, two transcripts

When writing and drawing use the **same provider and model**, the draft keeps one conversation
(as before) and switches the reasoning level to the drawing level once a storyboard exists.

When they differ, `generate()` runs two transcripts:

| Brain | Tools | Call key | Transcript |
|---|---|---|---|
| Writing | `plan_story`, `revise_story`, `read_page`, `openai_search` (non-OpenAI writer), `read_source_material`, `submit_episode` | `main` | `checkpoint.state.history` |
| Drawing | `draw_character`, `save_art`, `draw_scene`, `approve_artwork` | `draw-main` | `checkpoint.state.drawing.history` |

`roleNow()` picks the brain for the next turn from saved state only (no storyboard → writing;
missing artwork, a requested repair or a pending visual review → drawing; otherwise writing).
After the drawing brain approves the previews, Studio submits the writer's metadata with the
drawer's `motion_review` (the writer never saw the strips, so its review is dropped).

### Structured handoff (provider-independent)

The drawing brain starts with no prior turns. Its first message is `DRAWING HANDOFF` + JSON built
by `drawingHandoff()` from saved database state, plus the reference photos:

`roles, topic, owner_note, story_mode, visual_style, narration_style, sources (url/title),
research_evidence, storyboard, timing, required_characters, completed_assets, qa_feedback,
handoff_version`.

No tool calls, tool results, thinking blocks, thought signatures or provider response IDs cross
from one brain to the other. Within one brain, its own native replay data (Claude thinking
blocks, Gemini thought signatures, OpenAI reasoning items) is kept unchanged.

### Provider adapters (`studio.ts`, `planner-providers.ts`)

The table applies to drafts with `classic_brains`. Older drafts and the Lemo writer keep the base
Claude request (forced `tool_choice`, `max_tokens` 16000, no `thinking` field).

| | OpenAI (Responses API) | Claude (Messages API, raw `fetch`) | Gemini (`generateContent`, raw `fetch`) |
|---|---|---|---|
| Reasoning | `reasoning.effort` | `output_config.effort`; `thinking: {type:'adaptive'}` on 4.6+ IDs | `generationConfig.thinkingConfig.thinkingLevel` (upper case) |
| `auto` | not offered | field omitted (provider default) | field omitted |
| Forced tool | `tool_choice` | not sent (5.5 models reject forced `tool_choice`); a text note "Studio requires the X tool for this step." | `functionCallingConfig: ANY` + `allowedFunctionNames` |
| Replay | reasoning items | thinking blocks unchanged; `block_binding.prefix_mismatch_behavior: drop_block` with beta `thinking-binding-controls-2026-08-01` on bound models | `thoughtSignature` unchanged; function call `id` echoed only when the API sent one |
| Step notes ("Studio requires the X tool", "Tools available for this step") | not needed (`tool_choice`, filtered tools) | stored in the transcript, so the next request repeats the turn exactly as sent and replayed thinking stays valid | stored in the transcript |
| Output ceiling (writing/drawing) | 24000 / 16000 | 20000 / 20000 | 24000 / 32000 |
| Retries | existing background receipts | existing 429 retry only | none (single POST) |

The Anthropic SDK is not added: the planner already uses raw `fetch` for Claude and tests stub
`globalThis.fetch`. Extending that keeps one request path per provider.

### Model discovery

`GET /app/api/studio/brain-models` lists, per provider, the models that the provider's official
Models API returns **and** that have documented reasoning levels in `lemo-effort.ts`
(`createSceneCatalog(..., {classic:true})`). Image, embedding and other non-chat models are
excluded. The "อัปเดตรายชื่อโมเดล" button refreshes it (read-only `GET` requests, no generation).
A provider without a key is returned disabled with a Thai message such as
"ยังไม่ได้ตั้งค่า GEMINI_API_KEY". Key values are never returned.

### Reasoning levels (exact IDs only)

`levels(provider, model, workflow, 'classic')` from `lemo-effort.ts`. "Light" exists in no
provider API and is never offered. A level that the chosen model does not list is rejected (422)
instead of being lowered. Max and XHigh stay distinct values on the wire.

| Provider | Models | Writing | Drawing |
|---|---|---|---|
| OpenAI | gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol, gpt-6.1-sol, gpt-6-astra | low…max | low…max |
| OpenAI | gpt-6.1-terra, gpt-6-luna, gpt-6-sol, gpt-5.6-* | low…max | none, low…max |
| OpenAI | gpt-5.5, gpt-5.4(-mini/-nano), gpt-5.2 | low…xhigh | none, low…xhigh |
| OpenAI | gpt-5.1 | low…high | none, low…high |
| Claude | Fable/Mythos 5.x, Opus 5.5/5/4.8/4.7, Sonnet 5.5/5, Haiku 5.5 | low, medium, high, xhigh, max, auto | same |
| Claude | Opus 4.6, Sonnet 4.6, Mythos preview | low, medium, high, max, auto | same |
| Claude | Opus 4.5 | low, medium, high, auto | same |
| Claude | Sonnet 4.5, Haiku 4.5 | auto | auto |
| Gemini | gemini-4-hydrogen, gemini-4-neon | low, medium, high, xhigh, auto | same |
| Gemini | gemini-3.1-pro-preview, gemini-4-argon, gemini-4-carbon, gemini-3.8-flash, gemini-2.5-flash-lite | low, medium, high, auto | same |
| Gemini | gemini-3-flash-preview, gemini-3.1-flash-lite, gemini-3.5-flash-lite, gemini-3.6-flash | minimal, low, medium, high, auto | same |
| Gemini | gemini-3-pro-preview | low, high, auto | same |
| Gemini | gemini-2.5-flash, gemini-2.5-pro, gemini-3.5-flash, gemini-3.7-flash, gemini-3.1-flash-lite-preview | auto | auto |

494 provider × model × role × level combinations; `classic-brains.test.ts` sends each one through
the adapter and checks the outgoing request field. Sources for the table are the ones listed in
`docs/lemo/visual-audit/README.md` (owned by the Lemo side); the Gemini 2.5 Flash-Lite row is
unchanged from that table.

## 3. Costs

- Each planner request adds to `usage.stages[]`: `{stage: research|writing|drawing|repair,
  provider, model, reasoning, input/output/cached/cache-write tokens, turns, receipts[],
  usd_estimate, unpriced_turns}`. Receipts are provider response IDs (billing evidence).
- The cost card prices each stage with its own model (`turnCost()` per request, tiered rates per
  request, never on totals), shows USD and THB at 34 THB/USD, and labels a model without a
  reference rate as "ยังไม่มีราคาอ้างอิง" instead of showing a partial sum.
- Planner token costs are **estimates** from list prices. Claude lines say
  "ราคามาตรฐาน ไม่หักเครดิตโปรโมชัน": promotional credits (for example Claude Max) are not deducted
  without evidence.
- Web Search, Firecrawl (25 credits per research job), narration, SFX, music and render lines are
  unchanged.
- The UI shows a token-budget ceiling for the chosen pair ("เพดานค่า LLM ของสมองเขียนบทและสมองวาดฉาก
  ตามงบโทเค็นของร่างนี้"), computed from `MAX_TURNS`, `MAX_INPUT_TOKENS` and the output ceilings. It is a
  bound for the two brains, not a reservation; the input budget is checked before each request, so the
  last request can exceed it by at most one request. OpenAI research and source-check requests, Web
  Search and Firecrawl are outside it and are shown as their own lines on the draft's cost card.
- Changing provider, model or reasoning on an existing draft (rewrite) returns
  `409 needs_confirmation: 'brain_change'` until the owner confirms. Budgets and approvals are not
  raised automatically.

## 4. Checkpoints and recovery

- Writer and drawer requests use separate receipts (`main`, `draw-main`) in the existing
  `plannerCalls` ledger: an empty receipt is written **before** the request and the result after.
- After a restart, a receipt without a result stops the draft with "…ไม่ส่งซ้ำ" (no resend);
  a saved result resumes without a new request.
- Timeouts, 5xx and 429 on Gemini, and timeouts on Claude, leave one request and an empty receipt;
  the draft stops for review. Claude's existing 429 retry is unchanged.
- A retry of the same draft keeps its `classic_brains`. A rewrite with a different pair needs
  confirmation and reuses the storyboard and saved artwork; only remaining work uses the new pair.
- Scene repair goes to the drawing brain as a focused request built from saved state (no previous
  turns, `draw_scene` required). Completed characters and other scenes are kept.

## 5. Rollout

1. Deploy `motion-api` only. No migration, no worker change, no flag.
2. `GEMINI_API_KEY` is optional. Without it Gemini is shown disabled with a Thai message.
3. Rollback: redeploy the previous `motion-api`. The previous code ignores `classic_brains`:
   a queued draft whose writer uses the global provider then runs as one brain with the writer
   model and the stored drawing level; a draft whose writer uses another provider stops at the
   level check (`checkEffort`) before any provider request. Before rolling back, let drafts that
   are mid-way with separate brains finish or cancel them, because the previous code does not
   read the drawing brain's receipt (`draw-main`). Finished drafts are unaffected.

## 6. Known limits

- Rendering QA in this branch used hand-written drawing code (mocked model output) and fake audio;
  it shows the Classic pipeline renders this code, not how well a given model draws.
- Planner token prices are list-price estimates; there is no provider invoice reconciliation.
- Firefox was not available in the test container; browser checks ran on Chromium only.

## 7. Pre-existing issues seen during this work (not changed here)

- Older drafts and the Lemo writer on Claude Opus 5.5 / Sonnet 5.5 / Fable 5.1 and later still send a
  forced `tool_choice` on forced steps, which those models reject with HTTP 400 (base behaviour). The Lemo
  writer belongs to the Lemo side; fixing it there should reuse the note-based form above.
- The same base path compacts the raw owner source by editing the first user turn after thinking blocks
  exist; on models with preserved thinking (for example Opus 5.5) that edit can fail the history check, and
  without `block_binding` the API may answer 400.
- `worker/tests/test_reverse.py::test_ledger_accepted_fal_id_resumes_but_unknown_post_stays_blocked` and
  `lemo-worker/tests/ui_smoke.cjs` fail on base `0dd9e1b` (stale fakes/assertions).
