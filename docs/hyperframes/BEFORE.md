# Baseline before integration

Read-only Railway production inventory and Git heads, 15 December 2026 UTC. The production GitHub branch is `codex/prompt-ab-sol-20261114`. Source comparison and local test base are at `65cdb1792c153b4a818d2ec38f3b51ea8a94463b`.

| Service | Successful deployment | Git commit |
|---|---|---|
| motion-api | bfbf11f4-0418-4c4a-ac1c-1a2000f5baa9 | 65cdb179 |
| lemo-worker | 9bc4f507-f91c-4700-9f2a-e5c9add92f4a | 65cdb179 |
| motion-worker | 7db548f7-2a68-4f3c-a112-018022900890 | 00094d6dcf8a990cd98082f93b39e4e0a6b418f3 |

Classic's pipeline.py matches the branch, but related ledger, database, delivery and rendering code differ. The separately deployed trend service and private Lemo render executor are outside the rollout. This is a source and service metadata audit. No production database writes or live paid generation.

```
Studio → draft / sources / writing model + reasoning → storyboard → review
       → server estimate → immutable approval and package → PostgreSQL jobs
       ├─ episode → Classic → timed script → Pillow scenes + captions → concat
       ├─ lemo → scene brain → guarded HTML → private executor → MP4s → ASS
       └─ lemo_director → director → image + plane pack → camera → joins → ASS
                               ↓
          FFmpeg mix and mux → QA → private assets → delivery → episode
```

* API `studio.ts`, `studio-queue.ts`, `planner-checkpoint.ts`, `storyboard.ts` preserve the selected writer, effort, evidence, references and draft attempts. The creative plan assigns styles and shot timing. `creative-routes.ts` rechecks revision, prices, model and allocations before inserting a job. `parallax-routes.ts` has a separate board, quote and package digest.
* `worker/motion_worker/pipeline.py` reuses approved ElevenLabs audio, aligns the timeline, renders H.264 at 1080×1920/30 with Thai shaping, existing iris transitions and series branding, then mixes music and SFX. `lemo_worker/render.py` keeps the selected OpenAI, Claude or Gemini scene brain, reference and typography contract, private sandbox and per-scene result receipts. A timed-out request can still be running. Verified files, scene sources, narration, and partial results must survive. `lemo_worker/parallax/production.py` keeps Nano Banana 3, the existing 3–6 planes, alpha validation, camera and foreground sidecars.
* Data remains in existing JSONB draft, package and checkpoint records, creative_approvals and creative_calls (migration 026), receipt and repair records (052) and the existing object store / private Drive paths. No migration, replacement of providers, new cloud service or changes to Re:Video, publishing, audio or delivery are indicated.
* Candidate benefit is a local, deterministic, frame-addressed graphic on a selected shot. Preserve renderer-specific semantics, including Thai captions, masks and depth, and use a separate key for the derivative. Never move generated HTML into a worker with provider credentials. Unverified or expensive effects need evidence before rollout.
