# Reading a clip's cost

Studio displays USD and Thai baht together at the owner's fixed rate of **$1 = ฿34**. It multiplies the unrounded dollar subtotal by 34 before formatting it. For example, 12 main images and 51 layers at 1K have an estimated output charge of $2.1168 or ฿71.97. This example excludes reference images, input and reasoning tokens, script, audio and rendering.

## Before confirmation

The review separates earlier work from the additional production request. The estimate includes only items that have a known price or a supported calculation. Each row shows its model, unit and status. The approval limit is a separate figure. The owner must still approve the exact current revision. The display calculation cannot approve work, open a production gate or change a charge.

Auto normally uses 3–6 layers. It supports 7–8 for cinematic depth and up to 12 for a complex opening, reveal or climax. Owners can set 3–12 layers for the entire clip at creation. For a single Auto scene, change its count, review the far-to-near descriptions and save for a fresh quote. Increasing depth creates additional outputs and can exceed the existing limit.

A verified native split can produce [3–6 layers](https://aistudio.google.com/docs/image-generation#layer-decomposition). For 7–12 layers the worker requests a background plate followed by individual foreground layers. Both paths charge by output. A reused output creates no additional image item. Existing saved boards keep their original plan until edited.

## After delivery

Open the finished draft, Ready clip or Used clip. The delivery's own job identifies the costs. A repaired Parallax clip includes earlier receipts for the same draft up to its own approval. Newer edits do not increase an older delivery's total. If the provider has supplied a verified amount, even zero, it takes precedence. Reservations are excluded. The estimate uses model-specific usage when available. Unknown amounts stay visible and the total is marked as partial.

Classic records a separate drawing usage counter inside its total for new planning runs. Earlier Classic records without this split keep a single combined script and drawing row. Lemo uses the actual scene-writing calls. The Parallax art director and the image generator are separate line items. Old audio records use the matching narration manifest and text length where available. A credit count by itself cannot establish a dollar amount.

## Display rate snapshot, 15 December 2026

| Service | Estimate basis |
| --- | --- |
| [OpenAI](https://developers.openai.com/api/docs/pricing) | Standard input, cached reads, cache writes and output per model. Each reported OpenAI web search adds $0.01. Older rate cards include [6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) and [6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra). |
| [Claude](https://platform.claude.com/docs/en/about-claude/pricing) | Published per-model input, output, cached reads and five-minute cache writes. |
| [Gemini](https://aistudio.google.com/docs/pricing) | Supported text models use reported input, cached input, output and thinking tokens. Nano Banana 3 standard image output costs $0.0336 at 1K and $0.0504 at 2K. Add reported input at $1.50 and thinking at $7.50 per million tokens. |
| [ElevenLabs](https://elevenlabs.io/pricing/api) | Reference rates for supported models are $0.08 per thousand narration characters, $0.12 per minute of sound effects and $0.15 per minute of music. A track count alone cannot establish its runtime. |
| Rendering | Use a measured charge or a configured estimate, when available. No inferred Railway bill from elapsed time. |

Rates are maintained in the reporting code. The Studio price table can supply an estimate when an approved rate is validated. Public rates can differ from subscription pricing, provider discounts, cache lifetimes, long-context multipliers, taxes and bank charges. No live exchange-rate or billing calls are made when opening a clip.
