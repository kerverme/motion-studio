# Motion Studio Parallax 2.5D

**Gated release.** Development and offline rendering were exercised on 14 December 2026. The feature is off by default. Live generation and Drive delivery have separate acceptance checks. The base branch is `codex/prompt-ab-sol-20261114` at `c7e956b929086acb6cb2f66adaad748e0f548122`.

Read the [operator guide](UI.md), [story contract](STORY.md), [upstream audit and license](UPSTREAM.md), [Google adapter and trial](PROVIDER.md), [audio and joins](AUDIO.md), [independent QA](QA.md) and [performance evidence](BENCHMARK.md).

## Processing and ownership

```mermaid
flowchart TD
    A["Owner selects Parallax and approves planning"] --> B["Studio research, Thai writing and storyboard"]
    B --> C["Review characters, prompts, depth, sound and camera"]
    C --> D["PostgreSQL draft revision and production quote"]
    D -->|Owner approves| E["Existing queue and per-call reservations"]
    E --> F["Narration, alignment, ambience and music"]
    F --> G["Art director and Nano Banana 3 references and main image"]
    G --> H["Source contours, 3–12 registered planes and visual QA"]
    H --> I["Perspective projection and cached H.264 scenes"]
    I --> J["Joins, four-track mix, subtitles and final QA"]
    J --> K["Verified private Drive files and Ready to Post"]
    E -->|Ambiguous request| L["Reconcile before any more spending"]
    H -->|Rejected layer| C
    L -->|Evidence verified| C
```

The stable production engine ID is `parallax_25d`. The shared Studio planner uses its Lemo metadata-only branch, with an explicit `creative.parallax` field. It does not run Lemo's generated drawing code. Only the Parallax approval route accepts these boards. Owner text edits invalidate prepared captions and require review. The painter emits constrained JSON. Google produces stills. No generated programs are executed and no video generation model is involved.

An approved shot count and layer plan are fixed before charging. After the main image arrives, the worker measures source edges in all color channels, records normalized contours and sends the original canvas and alignment hints into the split. The approved depth order guides perspective and independent motion. Alpha masks supply the actual bounds and visible area for each projected layer. This is an image-guided split with planned relative depths. It cannot infer metric distance, identity or hidden surfaces reliably. Review the composite, first/middle/last frames, transition samples and continuity before publication.

## Data compatibility and repair

No DDL or backfill is required on a Studio database migrated through 052. The new data uses `drafts.creative.parallax`, the existing `lemo_director` job kind constrained to this engine, `jobs.stage_results`, `creative_approvals`, `creative_calls`, `creative_cache`, `assets`, script, scene, episode and publication handoff tables. Classic, Lemo and Text to Video retain their own dispatch. The worker takes one job at a time and gives existing Lemo work priority. Use one replica until shared rate limiting is verified.

The owner approves an exact board, provider, effort, rate and work list. A second digest of the persisted job package is pinned to the approval. A draft lock and unique idempotency key serialize confirmations. Completed paid receipts are reusable only within the draft when request hashes match. Scene video keys include input hashes, animated parameters, timing, resolution, FPS and cue. Camera and transition changes do not require new images. A new main invalidates its layers. Changing a recurring reference invalidates affected scenes. Repairs renew only the selected item and its dependents. There is a three-request limit per repair target per draft. A fresh revision always needs explicit approval.

On resume, stale rates and insufficient authorizations block the existing job. Choose a new quote to reprice the remaining work. An expired lease prevents stale worker progress. Cancellation stops new calls at the next boundary. In-flight work can still settle. A failed Drive checksum prevents a handoff. The next attempt can reuse saved audio, images and encoded shots. Composition and the final integrity check may repeat locally. Delivery uses private storage, one folder per job and a verified checksum before the Ready transaction. Publication is a separate owner action.

For `RECONCILIATION`, record the job and call IDs. Match the provider operation, timestamp, request digest, output count, retained objects and invoice. Keep the reservation when evidence is incomplete. Use the operator's reviewed reconciliation process. A proven refusal can be closed with zero actual charge and the original key retired. A paid result needs the corresponding durable result and cost, or a reviewed loss and an explicitly approved replacement. Never clear a ledger entry just to make a retry possible. There is no automatic resolution of unknown provider outcomes. The owner can close one stopped job's unknown POST from the Parallax panel with a red tick box: the call becomes reconciled with `actual_usd` equal to its full reservation, its key is retired with `:lost:<id>`, and `usage.reconciliation_source` is `owner_accepted_loss`. Once nothing else is unresolved, the job is cancelled and the draft returns to a fresh quote, which counts the loss as earlier spend and needs a new approval. A running or queued job, or a call with a stored result, cannot be closed this way.

## Configuration and deployment order

Use independent controls for the one-scene trial and normal production. Keep existing Studio and Lemo release controls enabled only according to their current policy.

| Service | Setting | Effect |
|---|---|---|
| motion-api | `PARALLAX_ENABLED=true` | Shows option 3 and permits owner-approved planning. Research and writing can already incur cost here. |
| motion-api and lemo-worker | `PARALLAX_ENABLED=true` and `PARALLAX_PRODUCTION=true` | Enables the private worker probe, approval path and work claims subject to all remaining checks. Keep production off during UI review. |
| motion-api | `PARALLAX_CAPS_JSON` | Operator-verified USD ceilings and optional informational rates. Missing required rates prevent production. |
| motion-api | `LEMO_WORKER_HEALTH_URL` | Override the existing private hostname if necessary. The API calls the same origin at `/parallax-capabilities`. |
| lemo-worker | Existing Gemini Developer key, painting key, ElevenLabs key and bucket | Reuse existing service secrets. |
| lemo-worker | `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_PUBLIC_BASE_URL` | Finished work goes to Cloudflare R2 under `R2_PREFIX` (default `ready-to-post`) with a verified permanent link, as in Classic delivery. No Google Drive connection is needed. A partial R2 setup blocks production. |
| lemo-worker | `MOTION_INTERNAL_TOKEN` | Only without R2: delivery falls back to private Google Drive, which the owner connects in Studio. |
| lemo-worker | `PARALLAX_MUSIC_LICENSE_ID` | Standing reference to verified usage rights for music. Optional: without it the owner confirms music rights per clip with the red tick box on the approval screen. |
| Both | `PARALLAX_PACKED_VERIFIED`, `PARALLAX_60FPS_VERIFIED` | Default off. Require separate account quality and resource checks respectively. Never enable 4K in this version. |

Required rate fields in `PARALLAX_CAPS_JSON` are finite, positive USD ceilings. Use verified account rates only. Test prices are artificial and must not be copied to Railway.

| Path | Unit |
|---|---|
| `images.1K`, `images.2K` | Output image including input and reasoning allowance |
| `painting.<provider>.<model>.<effort>` | Entire direction request, including input, output and reasoning |
| `narration.<voice_model>` | Spoken Unicode code point |
| `sfx.eleven_text_to_sound_v3`, `music.music_v1` | Requested second |
| `planning.<provider>.<model>` | Optional. USD per million for input_tokens, output_tokens, cache_read_input_tokens and cache_creation_input_tokens, per call for web_searches and firecrawl_calls |
| `render_per_second.<fps>.<resolution>` | Optional information only. Calibrate with actual compute and storage charges. |

Planning follows Studio's existing separate consent, token and daily limits. Its cost and the infrastructure estimate are outside the media production cap. Missing informational rates show as unknown. The production cap is an authorization limit enforced by reservations, not a guarantee of the external invoice. No automatically raised budget. At 60 images, the current conservative minimum image reservation for the 2K example is USD 18.50688 before art direction, voice, music, references or repairs. A USD 10 cap cannot authorize that configuration. Use a shorter board or adjust the reviewed limit deliberately. Operator ceilings may be higher.

1. Build the pinned worker in staging. Scan the container, verify FFmpeg, fonts, writable space and network access. The isolated Python dependency review is separate from a container scan.
2. Roll the worker first, then the API, both disabled. Verify both health endpoints, queue polling, migrations, the current Studio HTML and existing mode regressions. Do not trigger any planner or generation in a health check.
3. Enable configuration in staging and confirm model visibility and private Drive access. Verify price cards, storage, media origin policy, original Drive scopes, quota, music rights and an approved account-level spend limit. A metadata GET cannot prove image generation or billing eligibility.
4. Obtain specific owner approval for the small test described in [PROVIDER.md](PROVIDER.md) and a separate voice trial. Validate output alignment, identity, Thai pronunciation, true bill and delivery against those trials. Stress longer videos and measure the private queue before enabling larger profiles. Require approval for changes to infrastructure or live deployment.

## Private one-scene qualification

Set `PARALLAX_ENABLED=true` on both services. Leave `PARALLAX_PRODUCTION` off. Open `/app#parallax-trial` with the Studio owner session. Inspect the available providers and the fixed offer. Visiting, refreshing or deploying never buys media. The owner must explicitly confirm a single test. Only the approved and available items run. This route accepts no user prompts, keys, destination, model overrides or price changes.

The complete test uses a Thai Eleven v4 utterance of 53 Unicode code points, one Nano Banana 3 1K portrait and one decomposition request for four 1K outputs. The internal reservations are USD 0.01 for speech, USD 0.292 for the main image and USD 1.168 for decomposition. The ledger records usage separately from confirmed charges. The private worker verifies storage before generation, checks layer registration, renders a single 30 fps scene with word captions and verifies its H.264 and AAC tracks. A provider failure leaves other successful assets available. Do not infer the fidelity of longer films or verify Drive delivery from this trial.

The initial trial has one database-wide key, `parallax-trial-v1`. If Google explicitly rejects the main image with HTTP 402 before returning an output or provider reference, the owner can authorize one image-only retry after fixing billing. The separate key `parallax-trial-v1-images-after-402` preserves the initial reservation history. Before any image request the worker verifies the original ElevenLabs receipt, storage path, audio bytes and character timestamps. It cannot request replacement speech. A timeout, partial generation or unknown transport failure does not qualify. An expired claim needs inspection and never triggers a replacement request. Retrieve the results through the authenticated page. The normal job list, Ready to Post, Drive and social publication are excluded. Run the isolated queue test below with `src/parallax-trial.test.ts` for synthetic success and timeout checks.

### Recover the pre-upgrade 400 refusal

Deploy the worker before the API. The worker advertises `imageRequestVersion: 2` and the API binds that version to fresh approvals. The owner can confirm one image-only correction at `/app#parallax-trial` after the previous 402 recovery itself failed at the main image with HTTP 400. The earlier attempt must have one reconciled zero-cost call, no usage, no output and no provider ID. The worker rechecks its request fingerprint and the original voice before spending. Both previous records stay intact. Concurrent confirmations share the single `parallax-trial-v1-images-v2` slot. Refreshing the page and deploying services never enqueue work. A second rejection on the corrected contract needs investigation.

## Reproduce the queue test

Use only fresh disposable PostgreSQL on loopback, with a database named `lemo_test` and all migrations applied. The test creates data in that database. Use no real API credentials. From the API directory, set `LEMO_TEST_DATABASE_URL` and set `PARALLAX_FIXTURE_PYTHON` to the absolute Python executable in the pinned worker environment. Run `node --import tsx --test src/parallax-routes.test.ts`. Omit the Python setting for the independent reconciliation and cooldown branch.

The integrated run submits five simultaneous confirmations, cancels, resumes, expires a lease and tries a stale worker. It uses real PostgreSQL, object files, raster QA, captions, FFmpeg, audio composition and 180 × 320 scenes with synthetic providers. A deliberately unverified Drive response prevents a handoff. Retrying with all generation and shot rendering forbidden reuses 42 receipts and hands off 18 files. Repairing s01/l2 adds one image call and no other external work. The test checks the private Ready list and zero social publication records. Full HD samples use the separate media harness. The tests do not certify a live account or public deployment.

## Rollback

Disable new API approvals and planning first. Pause or drain existing work and preserve pending requests for reconciliation. Keep the worker on the current version until active jobs stop safely, then disable the worker flag. Verify absence of new claims, inspect outstanding reservations and retain private objects, approvals and Drive links. If a binary rollback is necessary use the pre-release API and worker images recorded in Railway, leaving unrelated services unchanged. There is no down migration. The previous UI cannot manage Parallax boards, so keep the compatible version available for recovery. Never replay a paid request with an unresolved outcome.
