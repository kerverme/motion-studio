# Parallax image provider

Reviewed on 2026-12-14. Software tests use an in-process HTTPS double and synthetic PNGs. Paid generation, the production project's billing and quota, and visual quality on provider outputs remain **NOT TESTED**. No Google SDK installation is required.

## Credential and endpoint boundary

The existing Lemo Gemini adapter sends a developer key to Google's Generative Language API. Parallax uses that same worker-side `GEMINI_API_KEY` first. Neither a variable name nor successful text generation proves image access. Keep the key on the server. Keep it out of the browser, URLs, storage keys, logs and persisted receipts.

| Step | Developer API contract |
|---|---|
| Model visibility | `GET https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3` with `x-goog-api-key`. Exact model name and advertised generation method required. |
| Approved generation | Synchronous `POST https://generativelanguage.googleapis.com/v1beta/interactions` with the same authentication and `Api-Revision: 2026-05-20`. Exact model `gemini-nano-banana-3`. |
| Retention | `store=false`. No server-side conversation chain. The service's general handling terms still apply. |
| Output | Ordered inline PNG blocks from model output steps in a completed interaction. No remote output URL fetching. No automatic provider or model substitution. |

The [Google Cloud guide](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-nano-banana-3) and [transparency guide](https://docs.cloud.google.com/gemini/platform/models/capabilities/transparent-images) also document a Google Cloud project path with `locations/global` and OAuth. This adapter does **not** send the developer key to that path. A Cloud-only deployment would need an explicit additional adapter, identity configuration, price review and approval.

For the chosen Developer API contract, see [model details](https://aistudio.google.com/docs/models/gemini-nano-banana-3), [model metadata](https://aistudio.google.com/api-reference/models/get-model), [image generation and decomposition](https://aistudio.google.com/docs/image-generation#layer-decomposition), [Interactions reference](https://aistudio.google.com/api-reference/interactions-api/create-interaction) and [retention](https://aistudio.google.com/docs/interactions-overview#data-storage-retention).

## Operator checks

1. Verify the key belongs to a billed Gemini Developer API project with the model, Interactions access and sufficient regional/account quota. No key should be pasted into a ticket or review.
2. Verify `images.probe()` in the worker's own environment. Only the catalog GET runs. The positive result lasts five minutes or until a key change. An error is cached briefly. The probe always reports `generation_verified=false`.
3. Check current rates and quotas. Configure the server's `PARALLAX_CAPS_JSON` image amounts in USD per **output** for each tier, including input and reasoning overhead. Confirm the total and item limits before approving any generation.
4. Keep `PARALLAX_PACKED_VERIFIED` off for routine jobs until a separately authorized test establishes that native outputs maintain registration, scale and quality on this account. Validate individual layer repair independently. Retain evidence and verify charging against the provider's records. No implicit upgrade to packed requests, 4K or a different model.

| Probe or generation code | Action |
|---|---|
| `missing_key`, `auth` | Check key restrictions and project permissions. |
| `http_400`, `http_400_invalid_argument`, `http_400_token_limit` | Check the rejected request against the current image API contract. The adapter records a local reason only. An unknown result requires inspection. |
| `model_unavailable` | Check exact model visibility and allowed generation methods on this Developer API project. |
| `rate_limited` | Wait for quota recovery and check the original reservation. Respect numeric Retry-After when present. |
| `timeout`, `network`, 5xx, `invalid_response`, `invalid_output`, `response_too_large` after submission | Treat charging as unresolved. Inspect the original receipt and provider billing before authorizing a replacement. No automatic second POST. |
| `invalid_reference`, `invalid_reference_size`, `reference_limit` | Supply bounded PNG/JPEG inputs. Provide the exact original canvas for plate, extraction or native decomposition. |

## Quote and verification plan

[Standard Developer API pricing](https://aistudio.google.com/docs/pricing#gemini-nano-banana-3) on the review date was USD 30 per million image output tokens, USD 1.50 per million input tokens and USD 7.50 per million text or reasoning output tokens. Grounding is omitted. Each layer, including the background, counts as an output. Recheck rates before enabling generation.

| Tier | Portrait pixels | Image tokens per output | USD per output | 12 main images + 48 layers |
|---|---|---:|---:|---:|
| 1K | 756 × 1344 | 1,120 | 0.0336 | 2.016 |
| 2K | 1530 × 2720 | 1,680 | 0.0504 | 3.024 |

These are image-output subtotals only. Add references, repairs, input tokens, reasoning and the separately budgeted script, art direction and sound. A provider invoice is the source of actual USD. The adapter reports observed output counts and vetted token counters. It never reports estimated list cost as a verified charge. If a response has an unexpected count, the error carries observed counts when parseable. Production must retain the reservation until reconciliation.

A separate proposed account qualification uses one 1K main image and a native four-layer split. Inspect the original, recomposition, three rendered keyframes and foreground edges on a contrasting background. The five images have a **USD 0.168 output subtotal**. One further standalone extraction to exercise selective repair would add USD 0.0336. Repeat only after review at 2K, with a USD 0.252 five-image output subtotal. No call is authorized by this document. Obtain a fresh spending ceiling covering all tokens and any other work before each run.

## Image and safety contract

- Main and reference images request one opaque scene. Plate repair requests one inpainted opaque background. Individual foreground repair requests one transparent registered subject. Decomposition omits the background argument and names all 3–6 groups in far-to-near order. The first returned image must be opaque.
- Up to 14 local reference files, 18 MiB per input, five megapixels, 4096 pixels per side and 32 MiB combined after re-encoding. The user prompt limit is 24 KiB. References are decoded and re-encoded to strip unrelated metadata. Worker paths must remain inside the configured work directory. Never pass user-controlled filenames into this interface.
- One generation at a time per worker process, minimum one second between starts. Multiple replicas need a shared cap before scaling. Only HTTPS to a fixed origin, no redirects, no remote assets, no automatic generation retries. The response timeout is 360 seconds per socket read. The JSON body limit is the request size, plus 1 MiB, plus 24 MiB for each expected image and for up to three interim images, capped at 320 MiB. A completed interaction may carry interim thinking images and the submitted input, so a limit sized only for the requested outputs discarded a 2K main image the provider had already generated. Only image blocks in `model_output` steps are written. A rejected size records the advertised byte count, never the body.
- Request version 2 uses `generation_config.thinking_level` and `response_format.image_size`. [Google's image guide](https://aistudio.google.com/docs/image-generation#thinking-levels) excludes `max_output_tokens` from image requests. Studio reservations authorize the work internally. Google determines the final invoice.
- Require 8-bit RGB/RGBA PNG, correct registered canvas, valid CRCs and a decoded raster. Reject blank main images, opaque or empty cutouts, duplicate layers, and partial or unexpected responses. All outputs pass local validation before publication. Compare the composite against the source separately in the renderer. Character identity, plausible inpainting and fidelity still require visual review.
- The worker uses Pillow 13.0.0 for the image boundary. See the [PNG EXIF advisory](https://github.com/python-pillow/Pillow/security/advisories/GHSA-g4qv-2jxx-769h) and [IFD memory advisory](https://github.com/python-pillow/Pillow/security/advisories/GHSA-wqgw-9xfh-qf2g). Restrict decoding to PNG and JPEG. The adapter avoids running EXIF transpose on older Pillow installations.

Run the isolated offline contract tests from the repository root.

```bash
PYTHONPATH=worker:lemo-worker python3 -m unittest discover -s lemo-worker/tests -p test_parallax_images.py -v
```
