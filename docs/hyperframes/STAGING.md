# Build, staged validation and rollback

## Scope

This branch was tested in an isolated local staging setup with PostgreSQL, disposable asset directories, worker fixtures, fake providers and the Studio browser UI. Railway exposed only production. No hosted environment, deployment, migration, new service, provider account, real job, external post or production setting was created. Keep all three flags off until the owner has reviewed the evidence, approved any costs and authorized a specific rollout.

| Path | motion-api | Worker with the same setting | Default |
|---|---|---|---|
| Classic | `HF_CLASSIC_ENABLED` | motion-worker | absent or false |
| Lemo | `HF_LEMO_ENABLED` | lemo-worker | absent or false |
| Parallax | `HF_PARALLAX_ENABLED` | lemo-worker | absent or false |

Only the exact string `true` enables a path. Each existing production and provider gate must still pass. There are no new API keys. No change is needed in the private executor, Re:Video, trend worker, publishing or bucket policies. A normal Git checkout, even after a deploy, has no compiled plates. Enabling a worker without the verified bank deliberately blocks Hybrid before new media work. Keep the API flag off until all consuming replicas are prepared.

## 1. Build a release artifact outside the serving systems

Use a disposable non-root Linux builder with no account secrets, internal network or user data. Fetch only the pinned dependencies in the first step. Use Node 22, Python 3.12, Debian Chromium 156.0.8078.79 at `/usr/bin/chromium` and FFmpeg 7.1.5 as in the verification run. Ensure the OS browser sandbox is available and enforce network isolation at the container boundary.

```sh
cd worker/hyperframes
npm ci --ignore-scripts --no-audit --no-fund
python3 install.py
# Disconnect network access for all subsequent media steps.
env -i PATH="$PATH" HOME="$HOME" TMPDIR=/tmp python3 build.py
env -i PATH="$PATH" HOME="$HOME" TMPDIR=/tmp python3 verify.py
cd ../..
node api/tests/hyperframes.contract.cjs
```

Install the API development dependencies from its lockfile before the final contract check. The review container required `HF_TRUSTED_LOCAL_TEST=true` for Chromium on the fixed in-repo fixtures only. Do not carry this setting to a service or use this exception with user content. Run the sandboxed build and supply-chain scans again on the release builder. The player runs only in this builder. The generated moving frames are the only rendering assets added to worker images.

* The exact tag, commit, archive SHA-512, JS SHA-256 and driver integrity are in [runtime.lock.json](../../worker/hyperframes/runtime.lock.json) and [package-lock.json](../../worker/hyperframes/package-lock.json). Keep upstream license and notice records with build provenance. The optional CLI experiments are documented in [UPSTREAM.md](UPSTREAM.md).
* Compare two independent builds. Verify 45 transparent 540×960 frames per cue and the reviewed [worker hashes](../../worker/motion_worker/hyperframes.py). A checksum difference needs investigation, the relevant visual checks, an explicitly reviewed change to the pins and fresh approval. Never edit a signed package to make it pass.
* Retain a signed artifact containing only `bank/manifest.json` and `focus.mov`, `data.mov` and `cinematic.mov`. Restore those files under `worker/hyperframes/bank` in the build context before building the worker images. They total about 30.4 MiB. Use the worker subdirectory for Classic and the repository root with `lemo-worker/Dockerfile` for Lemo. Both Docker ignore lists exclude the browser tooling. Check the image as its runtime user for read access to the bank and absence of the builder, browser bundle and secrets. Inspect the resulting image digest and bill of materials. Keep the bank read-only. A direct Railway checkout lacks these ignored files. Use a prepared image or controlled CI build context.
* Rebuild both consumers whenever the shared recipe changes. The current Lemo watch list includes `worker/motion_worker` and does not include every bank-only change. A release must explicitly verify both images. The local test host did not build or start these final Railway images.

## 2. Set the rate card on motion-api

`HF_ESTIMATES_JSON` is a single JSON object with optional `classic`, `lemo` and `parallax` keys. Each enabled feature needs its own current, approved estimate. For example, the following is an **expired test fixture**. It intentionally cannot authorize production.

```json
{
  "parallax": {
    "version": "0.10.45",
    "usd_per_shot": 0.01,
    "source": "EXPIRED LOCAL TEST ONLY",
    "checked_at": "2020-01-01T00:00:00Z",
    "valid_until": "2020-01-02T00:00:00Z"
  }
}
```

Use a conservative per-selected-shot price based on the staged host and maximum permitted duration. Price the entire selected shot, including its re-encode. Review storage and transfer outside this estimate when necessary. Missing or expired data blocks new Hybrid approvals. The receipt distinguishes confirmed lines from estimates, licensing and pending storage. Lemo reserves part of the compute envelope for the original sandbox. Its compute allocation must cover at least twice the extra estimate. The API revision and signed quote include the rate snapshot. A rate change before approval requires new review. The test price and the [benchmark projections](PERFORMANCE.md) are unsuitable as live operator rates.

## 3. Hosted staging and decision gates

1. Re-read Railway deployments and pending changes by service. Confirm the Git branch and SHA for motion-api, motion-worker and lemo-worker independently. Review the additional Classic changes since [the baseline](BEFORE.md). Preserve other staged work. Keep the old images and runtime settings for rollback. Confirm no new schema requirement.
2. Provision isolated staging only with permission. Use a separate database, queue, storage prefix, mock providers, fake delivery and no publishing credentials. Rehearse the DB and browser tests in [TESTS.md](TESTS.md) with egress blocked. Run full worker health and eligibility checks, failure injection and restart tests under the Railway memory, CPU and disk limits.
3. Roll out compatible workers first with every flag disabled. Confirm health, heartbeats, image digests and queue claims. Wait for old consumers to drain, including restart and failover replicas. An old worker could silently ignore a new package. Deploy motion-api with flags off and confirm existing drafts and approvals retain their original behavior.
4. For one feature at a time, enable all matching worker replicas first and inspect their bank against the API recipe. Then enable that feature in the API. Check flag-off defaults, explicit Hybrid selection, stable quotes across reloads, invalidation after edits, actual receipts and cache hits. Validate the resulting files on a physical phone and a dedicated desktop. Verify no repeated provider calls after cancellation, lost responses, simultaneous approvals, local faults and restarts.
5. Before any paid test, obtain an approved quote and scope. Review Thai speech, text, faces, layer edges and motion with owner-approved real assets. Confirm sandbox boundaries, private storage access and infrastructure invoices. Do not promote native, 60 fps or automatic selection based on the fixture results. No production canary is proposed until these checks and owner authorization are complete.

## 4. Roll back only the affected feature

* Turn its motion-api flag off first to stop new Hybrid work. Preserve all other feature flags. On an unsubmitted draft, use **ใช้ Legacy และขอราคาใหม่**. The server removes only the opt-in, invalidates the old revision and requests a new review. Existing source material and completed requests remain in place.
* Drain in-flight approved work on the matching worker version while it remains safe. During an emergency, stop the affected queue consumer safely and retain the old image with its specific verified bank. A disabled or incompatible worker must refuse the signed Hybrid package. Never force a Legacy fallback into an approved job. A stopped Hybrid job can resume on the compatible worker after validation and the existing approval checks. For Parallax, edit the stopped job into a reviewed draft before a change of renderer. Submitted Classic and Lemo packages stay immutable. There is no automatic cross-renderer migration of those jobs.
* Confirm the owner sees the failed stage, the status of the old request and any remaining price. Inspect unresolved external work using the original provider identity and durable receipts. Allow a local Lemo retry only for the exact signed compute operation with a released lease. Preserve pending external reservations. Reuse only verified inputs. A lost local Classic directory can require redrawing local frames. Do not delete caches, approvals or ledger rows.
* After there are no remaining Hybrid jobs for the feature, turn the matching worker flag off. For a binary rollback, restore the previous compatible image only after confirming it cannot claim an outstanding Hybrid job. Validate health, Legacy queue consumption, ready clips and paid-call counts. No database rollback or asset purge is needed.
