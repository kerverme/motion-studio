# Lemo Creative Motion

This integration is deployed and Lemo is enabled after the owner confirmed coordinator credential scope and real production testing. The code is in the production base ([AGENTS.md](../../AGENTS.md)). [Live verification](LIVE-VERIFICATION.md) records exact deployed commits, actual test results and any remaining limitations. See [the audit](AUDIT.md) for the original production baseline and [the clarified private film permission](LICENSING-SCOPE.md) for the current licensing scope.

See [Railway recovery evidence](RAILWAY-RECOVERY-20261113.md) for the previous runtime verification and handoff.

## Implemented boundaries

The Create workflow selects Classic or Lemo; fal Text-to-Video keeps its existing sidebar. New UI projects carry a versioned creative contract, a sound decision for every scene, selectable narration models (v4 by default), and an explicit cost review. Existing drafts without that contract retain their old flow and caches.

Lemo reuses the existing research conversation and Firecrawl Research Job. Its `plan_story` call includes semantic analysis, six compatibility scores, a film identity and scene/sound direction. Ranking is deterministic with configurable weights (30/25/15/10/10/10). The base catalog has three styles: `dataviz`, `firefly-pointillism` and `rubber-hose`. For the permitted upstream library, set `LEMO_FULL_STYLE_CATALOG=true` on both `motion-api` and `lemo-worker` after deploying the same release to each. Manual selection and the AI planner then use all 99 styles in the pinned catalog. The trusted worker verifies each selected style against its pinned SHA-256 before production calls. Existing private environment or mounted files take precedence. When no private source is configured, the worker fetches the single exact pinned file from the upstream repository and keeps it in process memory. Styles whose original workflow uses WebGL or external media are available as Canvas2D adaptations and marked as such in the picker.

Lemo has separate model selections for story planning and scene coding. New scene jobs can use OpenAI, Gemini or Claude. Existing packages retain their recorded coding model. See [scene models, Railway configuration and incident recovery](RENDER-RECOVERY.md). Auto selection is the default. Manual choice, alternatives, low-confidence notices, style locking, scene narration/direction/character/location edits and advanced SFX prompts are available. Editing a narration invalidates its semantic confidence. Explicit style regeneration uses the existing rewrite/research path, so it can incur planning cost; it is not a free local rerank. Story revision and settings determine cached decisions. Drawing one scene again makes a new version of the clip and needs its own production approval. It draws only what changed. See [new versions of a clip](#new-versions-of-a-clip).

The API never executes the coding agent. `lemo-worker` has separate dependencies, workdir, claims and health endpoint. Classic claims exclude Lemo jobs. A separate authenticated executor receives HTML only, not provider keys, database credentials or R2 credentials. Its fixed gVisor command uses no network, a read-only root, non-root UID, no capabilities, bounded tmpfs, CPU/memory/pid/file/time/output limits and one concurrent render. The browser only accesses two allowlisted local routes. Tar responses accept five fixed regular files and reject links/traversal. A runtime limit probe must pass before arbitrary generated HTML can run. Before any paid audio or coding request, the coordinator checks the private licensed specification, provider configuration, authenticated TLS `/ready` response and exact approved renderer image. Failed readiness stops the job before spending.

The local development Docker runtime fails that probe because it starts runsc with `--ignore-cgroups`. Production instead restores the verified Railway Sandbox checkpoint and uses the tested `ptrace` platform, with host cgroup membership and quotas checked before rendering. The private executor receives a project-scoped Railway token; generated-code containers receive no service credentials. The local test-only exception accepts only exact hashes of three committed, hand-authored fixtures (maximum 10 seconds); the HTTP endpoint cannot opt into that exception. See the live verification record for the approved checkpoint and image digest.

## Classic production confirmation

Classic drafts now open a compact review with the script/storyboard in optional details and a read-only production summary. The owner confirms once; there are no editable per-category budgets, style-lock controls, or acknowledgment checkboxes in this flow. The API calculates category allocations within the saved project limit and binds them to the displayed revision and quote. Unknown provider prices remain unknown, and the confirmation explains that the request budget is not a guaranteed invoice ceiling. Known costs exceeding the saved limit stop production rather than increasing the budget.

The concise confirmation contract is Classic-only. Lemo and fal retain their existing review flows. Concurrent confirmations and retries after a disconnected response reuse the approved job. Script, price, or setting changes require the refreshed summary. Tests exercise the confirmation against an isolated database and mocked providers; inspecting a production summary does not approve a paid render.

The final Classic audio package is validated before approval, including actual sound anchors and credit usage. Failed local Classic rendering can resume with its existing reservation and saved voice/SFX assets. The shared retry route checks the worker lease and only reopens the exact local rendering operation; uncertain external provider calls remain blocked, and a lost voice request needs the owner's approval as described below.

## Audio, costs and delivery

v4 uses the official Text-to-Dialogue `/with-timestamps` contract, the selected/configured voice ID, Thai language and supported stability/similarity settings. Requests are split by narration segment within 2,000 characters. Character timing, speaker identity and voice segment indexes are validated. Normalized alignment is preferred only when it actually matches the script. Missing or mismatched timing is an error, not interpolated subtitles. Legacy models remain selectable. No paid model substitution or blind POST retry occurs. Expressive direction currently relies on story wording/punctuation and supported settings; unverified v4 audio tags and speed controls are not fabricated.

SFX defaults to `eleven_text_to_sound_v3` for new creative packages, with explicit model/prompt/duration/cache identity. v3 looping is rejected. Every scene explains effects, ambience or deliberate silence. Word anchors resolve against real alignment; unresolved new cues fail visibly. SFX duck under narration; existing mastering and QA remain active. A default music track may be reused; a missing default never triggers paid generation. Explicit AI music needs its own approved allocation.

Lemo and Classic treat a voice, sound effect or music request that brought no audio in the same way:

- ElevenLabs did not take it: HTTP 4xx, a missing key, or no connection at all. Nothing was made, so the ledger keeps a zero-cost receipt and frees the reservation. (ElevenLabs documents these errors but not their billing. That they are free is our reading.) The worker tries again by itself after a rate limit (429) or a failed connection, within its attempt limit. Any other refusal stops the job with the reason, and the owner can continue it without a new price.
- The answer was lost (a timeout, a broken connection, HTTP 408 or 5xx) or its audio or timing cannot be used. It may have been billed, so it is never sent again by itself. The job stops, and `voice_quote` names these requests and the most that asking again can cost. `POST /app/api/creative/jobs/:id/approve-voice` accepts exactly that quote once. The worker then asks only for the missing audio, under the original approval. The old request stays in the ledger as an unconfirmed charge, but no longer counts against that approval: a clip can cost at most its original maximum plus the voice prices the owner accepted later.
- When another clip needs the same audio, it waits for a request that is still running and then uses the same file. No request runs longer than ten minutes, so an older one counts as lost. After a lost one the other clip makes the audio once under its own approval, and the first clip then uses that file for free.

`creative_approvals`, `creative_calls` and `creative_cache` implement revision-bound approval, atomic job/category reservations, duplicate protection and durable outcomes. PostgreSQL concurrency tests demonstrate one paid-call dispatch for concurrent identical submissions and no overspending of the reserved ledger. Ambiguous POST outcomes keep their reservation and block resubmission until the owner approves a repair quote that names them. Saved OpenAI response IDs resume GET polling. Successful assets are stored before calls are completed. Identical in-flight assets in another job are blocked until their outcome is known. A claim that is older than ten minutes and has no ledger row was never sent, so the next job takes it over; versions before this rule could leave such claims behind when a job was cancelled. Joining the finished scenes is the worker's own work, so after a restart or an ffmpeg error it is done again with the same reservation. No scene is drawn or rendered again for it.

Production configures `LEMO_CODE_MAX_OUTPUT_TOKENS=24000` (supported range 12000–32000, including reasoning). OpenAI and Claude scenes drawn at `xhigh` or `max` get at least 40000 or 64000, because reasoning counts against the same ceiling and a cut-off scene is billed; Gemini gets 32000 at those levels, the most the model catalog guarantees. The ceiling is not a spend limit: only tokens the model uses are billed, and the approved per-scene reservation is unchanged. The approved maximum is that limit; the last point below says how it holds. Claude and Gemini scenes are streamed, so a long deep-reasoning reply cannot hit a single-response timeout and its receipt is saved as soon as the provider starts answering. Claude 4.6–4.8 models are asked for adaptive thinking explicitly; without it they draw without reasoning at every effort level. What happens to a request that brought no scene depends on what is known about it:

- An answer that was cut off, refused, or fails the source checks records its usage and reason. The original approval prices two attempts per scene, so the worker asks once more and tells the model what was wrong. After two unusable answers the job stops and shows the reason. Resuming it replays both answers from the ledger without a new paid request. When the second answer was good, or an approved repair brought a good one later, a new version of the clip that repeats the same request uses that answer and pays nothing.
- A request the provider did not accept (HTTP 400, 401, 402, 403, 404, 413 or 422) costs nothing and frees its reservation. The same holds when a stored file cannot be read while the request is prepared, because nothing was sent. When the provider is rate limited or overloaded (429; 529 for Claude; 5xx for Gemini, which documents them as unbilled) the job waits and sends the request again within its attempt limit.
- A timeout, a broken connection or any other server error may still have been billed. The request stays in the ledger and is never repeated by itself. Inspecting the job offers a repair quote that says how many requests got no answer, and only the owner's approval sends a new one. A stored OpenAI response is read again by its ID first.
- Before each new drawing request the worker adds up the real token cost under the current approval, with the token prices from the signed quote (`drawing_rates`, the dearest tier of that model). It sends nothing when that sum plus the dearest request this job has seen from the same model and level, also under earlier approvals, would pass 90% of the approved maximum. A request whose answer never arrived counts like the dearest one, because it may have been billed in full. The rest is for voice and sound effects, whose real price the ledger does not know. The job stops and shows both amounts, and finished scenes stay. The repair quote then asks for every scene that is left, at the price of the dearest request so far and never for more than the maximum of the draft, so one approval is normally enough. The same holds when the owner recalculates that quote for a brain the job has used before. The last answer before the stop can still cost more than expected. Quotes from before this version and models without a known token price have no such stop.

The drawing brain checks its own picture before the full render. Quotes made with this version carry `scene_review`, and it works like this for every scene the brain has just written:

- The worker renders up to eight moments of the scene in the same sandbox, from its first frame to its last. The brain that drew the scene gets those frames with their times and the words spoken at each one, its own source, and a list of defects such as a covered subject, a detached hand or a label that breaks inside a word. It answers "nothing to repair" or returns the complete corrected scene, once.
- A corrected scene is rendered the same way first. If it fails, shows an empty frame or would exceed the 300-second render limit, the original scene is used. A scene that cannot render at all is sent back with the renderer's error instead of frames.
- The check uses the second attempt that the approval already prices for every scene. If the first answer was unusable, that attempt has been spent on a new drawing and the scene is not checked. The check is also skipped when the real token cost of drawing approaches 80% of the approved maximum, counting the scenes that still have to be drawn.
- It never stops production. A refused, lost or unusable check is recorded in the ledger and in `LEMO_REVIEW`, and the clip continues with the scene as it was written. Only the owner's cancellation, or a renderer that stays busy, interrupts it. A check that the owner cancelled is not continued later: a repair of that job renders the scene as it was written.
- A new version of a clip keeps the finished pictures of unchanged scenes. The check of a scene the owner asked to change also gets the owner's note and the frames of the version before it.
- The job drawer shows the frames before and after, and what the brain saw. Rendering a proof uses sandbox compute but gets no ledger row of its own. Production takes longer by one or two short renders and one request per scene.

`LEMO_SCENE_REVIEW=off` on `motion-api` leaves the check out of new quotes. Quotes and jobs that already exist keep what the owner approved.

A repair approval prices the check too when the job has it: two attempts for every scene it writes, otherwise one. Unchanged narration and sound effects remain reusable across revisions.

The approved portrait composition and palette override the style document's sample dimensions and colors. Later scenes receive the first scene's drawing code to preserve characters and props. Inspect previews as well as technical QA: correct encoding alone does not prove visual fidelity. The working queue links directly to scene review. Repair drafts retain already-incurred planning usage; original attempts and their reservations remain auditable.

Lemo captions use the bundled Classic Kanit ExtraBold font at native 1080×1920 ASS coordinates, with spoken-word highlighting and a translucent plate. Explicit portrait coordinates prevent the tall, compressed letters caused by burning an SRT with libass's default landscape script resolution. Captions wrap at Thai word boundaries into at most two lines per page; an oversized token fails visibly rather than being silently squeezed or clipped.

`POST /app/api/creative/jobs/:id/repair-captions` repairs completed, unpublished Lemo clips using their saved scene videos, audio and timing. The owner-authenticated operation queues the same job/episode once, preserves the previous delivery, and uses a versioned output URL. Its worker path only composes, checks and delivers; it cannot call OpenAI, ElevenLabs or the generated-code executor. Missing saved scenes stop the repair. Notion is marked for synchronization after verified delivery. A failed repair can resume through the existing job retry endpoint.

All in-scene titles, labels and numbers also use a trusted, offline Kanit runtime. It bundles the actual 700/800 font files and OFL notice, waits for font loading before `READY`, normalizes Canvas text, limits outlines to 3px, and fits text by font size rather than horizontal squeezing. New coding requests use `MotionText.drawRole`, with minimum sizes derived from the shorter edge and canvas transform. At 1080×1920 the headline, body and label floors are 113px, 76px and 57px respectively. Since `all-text-kanit-v3`, text that is up to 12% too wide at its floor shrinks to keep its lines, because a label drawn for one line looks worse broken in two. Anything longer wraps at the role's own size, at spaces first, then between Thai words. `MotionText.measureRole` returns the size of a text before it is drawn, so a scene can fit a tag or bubble around it. Duplicate offset lettering and blurred shadows are prohibited. A new version of a clip draws its new scenes with the newest rules, while the scenes it keeps stay as they were. It stays on `all-text-kanit-v2` only when a scene of the clip never got its picture: the rules are part of every drawing request, and the answer to that request may already be paid for. The runtime is included in the render cache identity. Source archives include the exact rendered HTML with its fonts, while canonical source sent to the coding model stays free of font payloads.

`POST /app/api/creative/jobs/:id/repair-typography` fixes the whole scene, including its upper headline. It reuses saved source/audio, removes the known legacy duplicate headline and replaces its text helper, then renders every affected scene in the existing verified Railway Sandbox. It makes no LLM or voice-generation calls, but does use sandbox compute. Every completed scene is checkpointed, and old deliveries remain available. Missing or unsupported source fails visibly. This operation is distinct from subtitle-only recomposition, and is idempotent on the same job/episode.

Rates come only from `MOTION_CREATIVE_RATES_JSON`; empty configuration means **unknown**, never a made-up price. Each category's configured rate must name the exact model, `usd_per_unit`, a source and a checked date; an optional `valid_until` expires it. Units are characters for narration, seconds for SFX, bounded attempts for code, tracks for music and jobs for compute. Account credits are not silently converted into dollars. Planning already incurred is shown as token usage; style analysis is included in that planning call. The production approval covers subsequent work.

Unknown categories require an explicit positive allocation and acknowledgement. The ledger bounds authorized requests and reservations; **an unknown provider price cannot be guaranteed as a real dollar ceiling**. Verify account rates before release. Actual amounts remain null until verified usage or an owner receipt is reconciled. `POST /app/api/creative/jobs/:id/reconcile` records a completed call's `call_key`, `actual_usd` and receipt, labelled `owner_receipt`; it does not pretend a missing response succeeded. An ambiguous ElevenLabs request with no durable assets requires operator investigation and recovery before retry.

Delivery reuses the existing R2 upload verification and Notion publication handoff. It does not auto-publish to Buffer. Final H.264/AAC video, thumbnail, script, subtitles, sources, storyboard, narration metadata, SFX manifest, style/rationale, model provenance, costs, render metadata and source archive are saved. The archive includes the pinned MIT helper and licenses, not private STYLE documentation. Reference photos are snapshotted in a private job table; public artifacts contain provenance hashes rather than photos. Ready cards retain the actual brain label, and Lemo appears in the working queue.

On Railway, provision each private STYLE document in `LEMO_PRIVATE_STYLE_DATAVIZ`, `LEMO_PRIVATE_STYLE_FIREFLY_POINTILLISM` and `LEMO_PRIVATE_STYLE_RUBBER_HOSE`. Each fits the 32 KiB variable limit and is checked against the pinned SHA-256. The older combined `LEMO_PRIVATE_STYLES_JSON` and private-directory options remain supported elsewhere; never commit private documents to the repository.

## New versions of a clip

"วาดฉากนี้ใหม่" in the scene details takes an optional note of up to 500 characters about what is wrong. A produced clip is never changed: the request creates a new version of it. A version that is not approved yet collects further requests, gives them back with "ยกเลิก", or takes one for every scene with "วาดใหม่ทุกฉาก". Each of these buttons sends every note that is typed at that moment, and a typed note that was never sent holds back the confirmation. Words typed while a request is on its way move to the new version as such a note. Before the confirmation button the page lists which scenes are drawn, why, and which ones are kept.

- A scene keeps its finished movie, without a drawing request or a render, when nothing that its picture was drawn from has changed: its direction, its line of the script, the visual identity, the style, the narration voice, a match cut on either side, and the length of its narration. Sound cues, cuts, dissolves and the drawing brain are not part of the picture. Choosing another brain therefore only affects the scenes that are drawn.
- A scene ends where the next line starts to speak, so a new recording of that line can make an unchanged scene slightly longer or shorter. It is then rendered again from its saved code, not drawn again.
- The brain gets the note, the source of the scene and up to eight frames of the version the owner watched. Without a note it is asked to find what is wrong itself. An edited scene also starts from the picture the owner has seen.
- The error of a stopped job goes only to the scene it names.
- A version that stopped does not have every picture it was going to keep. The next one looks for each unchanged scene in the newest version that has its picture, so a scene nobody touched is never drawn again. Versions from the release before this one also list redraw requests that an earlier version has already answered. Such a request counts as answered when that version shows another picture than the one the request started from.
- A request stays open until a picture answers it. When a version stops, the next one repeats its unanswered requests to the letter, so an answer that was already paid for is used. Asked for again, such a scene keeps its note unless the owner writes a new one.
- The estimate shows two attempts for every scene that is drawn. The signed quote keeps the ceiling for the whole clip. The narration estimate is an upper bound, because unchanged lines come from the cache.

`lemo-worker/lemo_worker/previous.py` decides what is kept, and `api/src/scene-reuse.ts` makes the same comparison for the forecast. `tests/test_scene_redraw.py` runs both against each other. A kept scene whose movie is missing from storage is not paid for again by itself: it is rendered from its saved code, or the job stops with "Cached artifact missing". An error of the storage itself also stops the job.

## Short stories in one world

"เรื่องสั้นในโลกเดียว" on the Create page (`story_form: "one_world"`, Lemo only) makes a short story that happens in one painted place. The camera travels through it while light, weather and time change, and one visible thing grows or shrinks with the story. Everything below exists only for drafts with this setting. Every other clip sends the same instructions and requests as before.

- **Story.** `api/src/one-world.ts` holds the recipe for the writer, the plan (`world`, and for each scene its camera marks, written words, silences and rest) and the checks. `worldFaults` are contradictions that nobody could draw, so such a plan is refused. `worldProblems` are weak points of the story: the writer gets them back at most twice, then the plan is kept and the owner reads in Thai what is left. A scene lasts up to nine seconds, so a one-minute clip has 7 to 11 scenes.
- **World.** The first scene that is drawn paints the world and its people. Every later scene receives that code unchanged and only says who is where, so places, people and colors cannot drift. The world costs no request of its own. The price stays two drawing requests for each scene, and the opening request may be 52,000 tokens longer, of which only the used ones are billed.
- **Stage.** `stage.js` is Studio's own code. It runs in the same sandbox before the code of the drawing brain and does the camera, parallax, day and night, lamps, shadows, weather, lens and grain. Camera marks and events follow the real times of the voice. The brain checks its pictures with a question of its own; for the scene that paints the world it also sees up to four views that later scenes need.
- **Words.** `lettering.py` writes one short line at a time at 61% to 73% of the height: white tells, yellow carries the thought, a plate hits, and the idea gets its name on a card. How a word moves shows what it says. The owner can change the level and the movement of each piece, and can leave out the small English line (`english_line`). Such changes need no new drawing.
- **Sound.** One or two recordings of the place (`beds`, 24 seconds each) are ordered once through the same approved ledger path as sound effects. Studio repeats them under the whole film, relative to the loudness of the voice. They stop on the planned key words and rise a little after the last one. `rest` lets a picture go on for up to 1.5 seconds without a voice.
- **End.** When the last view equals the first one, the last 14 frames dissolve into the first picture and the clip plays in a circle.

The quote and the approved package carry `stage_version`. A worker with another stage version refuses such a job before anything is paid. A worker from before this release does not know the field and would draw the clip the old way, so deploy `lemo-worker` and `motion-worker` before `motion-api`, and go back in the opposite order. An older `motion-api` still shows drafts of this form, but it cannot price, approve or change them, and it stops a waiting one before it asks a brain.

## Initial development results (before live provider tests)

| Check | Result |
|---|---|
| TypeScript | Passed |
| Existing + new API tests | 136/136 passed |
| Classic/fal worker suite, including synthetic 60-second fal assembly | 45/45 passed |
| Isolated Lemo suite | 17/17 passed, including real local PostgreSQL concurrency and pre-spend sandbox readiness |
| Local browser UI | Engine choice, v4 default, no stale characters, storyboard values, cost dialog; no page errors |
| Real FFmpeg/Canvas comparison | Six 8-second MP4s: three stories × Classic/Lemo; all technical QA passed |
| Coordinator image | Built; `/health` reports disabled and lists blocked gates |
| Runtime quota enforcement | **Blocked**, not verified in this environment |
| Real v4, SFX v3, coding quality, real Thai speech synchronization | **Not tested**; providers were mocked |
| Production deploy/upload/Notion/Buffer | **Not performed** |

Mock speech is an audible synthetic tone with explicit fixture timestamps, not natural Thai speech. The previews are small technical sketches, not a demonstration of live AI art quality or a guarantee of style fidelity. No provider token usage was incurred in the comparison. See [comparison results](COMPARISON.md) and [machine-readable evidence](verification.json).

## Reproduce the checks

Run from the repository root with Node 22+ and Python 3.12, FFmpeg/ffprobe, Docker, Chromium and the worker dependencies installed. Use an isolated test database, never production.

```sh
npm --prefix api ci
npm --prefix api run typecheck
(cd api && node --import tsx --test src/*.test.ts)
python -m pip install -r worker/requirements.txt pytest==8.4.2
PYTHONPATH=worker:lemo-worker TEXT_VIDEO_FULL_TEST=1 python -m pytest -q worker/tests

docker run -d --name lemo-test-postgres -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=local-test-only -e POSTGRES_DB=lemo_test postgres:17-alpine
LEMO_TEST_DATABASE_URL=postgresql://postgres:local-test-only@127.0.0.1:55432/lemo_test \
  PYTHONPATH=worker:lemo-worker python -m unittest discover -s lemo-worker/tests -v

npm --prefix lemo-worker/sandbox ci
NODE_PATH="$PWD/lemo-worker/sandbox/node_modules" node lemo-worker/tests/ui_smoke.cjs
docker build -f lemo-worker/sandbox/Dockerfile -t cloudbath-lemo-sandbox:dev lemo-worker
python lemo-worker/tests/render_comparison.py /tmp/lemo-comparison
docker build -f lemo-worker/Dockerfile -t cloudbath-lemo-worker:dev .
```

Renderer builds behind a corporate certificate proxy can supply `--secret id=build_ca,src=/path/to/approved-ca.crt`; the CA is only mounted during dependency installation. The coordinator uses public certificate authorities and no build-secret mounts, for Railway Dockerfile validation compatibility. Do not disable TLS verification. The renderer image must have an immutable digest in `LEMO_SANDBOX_IMAGE`. `sandbox/executor.py` runs on a dedicated hardened host behind authenticated TLS, not a Docker-in-Docker Railway container. Railway uses repository root as the build context and `lemo-worker/railway.toml` as its config path. Keep one coordinator replica and its separate workdir. Mount the licensed private library outside the image; every loaded STYLE file must match `upstream.lock.json`.

## Release checklist

This is the checklist of the first release in November 2026. The two approvals in it were for that release. Every new paid
test and every new deployment needs the owner's approval again ([AGENTS.md](../../AGENTS.md)).

- Confirm the applicable upstream permission and third-party assets/dependencies. This owner's private social-video workflow is covered by the upstream additional film permission; see [scope and configuration](LICENSING-SCOPE.md). A broader commercial style service requires separate permission. No upstream demo voices, trademark characters or films are bundled.
- Dedicated executor with verified CPU, memory, disk, pids, timeout, filesystem and network isolation. Investigate resource enforcement rather than setting a flag to bypass failure. Pin the approved renderer image digest.
- Owner approval for the real-provider tests of that release was given. Model availability and two bounded production provider responses are recorded in [live verification](LIVE-VERIFICATION.md). Verify account rates before claiming a dollar ceiling.
- Real Thai v4 voice quality/alignment, SFX v3, mixing and subtitle review; retain the chosen voice and do not fall back silently.
- Real coding-agent evaluation on all three stories, identity continuity, per-scene repairs, cancellation and restart/reconciliation tests on the approved executor.
- Staging migration/health/R2/Notion handoff verification and Classic/fal regression checks at the release commit. No automatic publishing.
- Owner approval for that production deployment was given. Keep unverified gates in `.env.example` false until their evidence is recorded.

Official references checked: [Lemo pinned license](https://github.com/lemomo-ai/lemo-opuscar/blob/3a7132b996be0241c1ea0ab180d519f06e6f10b6/LICENSE), [ElevenLabs OpenAPI](https://api.elevenlabs.io/openapi.json), [Text-to-Dialogue timestamps](https://elevenlabs.io/docs/api-reference/text-to-dialogue/convert-with-timestamps), [NHLBI sleep stages](https://www.nhlbi.nih.gov/health/sleep/stages-of-sleep), [BORA](https://www.bora.dopa.go.th/).
