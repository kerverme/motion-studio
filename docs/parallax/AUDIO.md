# Parallax narration, captions and final composition

## Production controls

The approved board determines every spoken character and requested sound. The worker uses the existing ElevenLabs client and Studio billing ledger. It never calls a video generation model. Each external POST has one attempt. An unknown response requires reconciliation, even if a worker restarts. A request that ElevenLabs refused is recorded as free, and the job shows the reason. The worker keeps separate content-addressed files for each speech segment, its alignment, effects, ambience and the score. A subsequent quote can reuse earlier matching receipts from the same draft. Changes to camera or transitions do not change narration content.

| Approved unit | Invocation | Scope |
|---|---|---|
| Narration | One timestamped request per scene, billed units equal Unicode code points in the text | Selected Studio voice and model |
| Narrative effect | 2 seconds per nonempty prompt | ElevenLabs text-to-sound v3 |
| Ambience | 5 seconds per nonempty prompt | ElevenLabs text-to-sound v3 with local seam crossfades |
| Instrumental score | Requested duration in seconds, one track for the project | ElevenLabs music v1 |

The owner must confirm commercial music rights on the specific account before setting the worker variable `PARALLAX_MUSIC_LICENSE_ID` to a non-secret rights record identifier. Its SHA-256 fingerprint is stored with the music request and receipt. The worker cannot verify a licence contract. Without the variable, the approval screen shows a red tick box for a draft with music: the owner confirms the account's commercial music rights for that clip, and the approval stores the statement, the time and the record `owner-confirmed:<draft id>` in the job package. The worker uses that record in place of the variable, and its fingerprint stays the same for repairs of the same draft. Approval stays disabled until the box is ticked. A standing variable always takes precedence. No third-party track or unrelated episode music is imported. Changing the fingerprint invalidates a cached score. Save a new plan with music disabled or obtain an updated approval for the replacement.

## The audio clock

The approved text is passed verbatim to the voice engine. Review highlighted names, numbers and abbreviations before approval. Dialogue v4 uses the existing dialogue body and punctuation. Speech models retain explicit voice settings, otherwise apply a small beat-dependent pace change. There are no speculative emotion tags.

Assemble decoded segments at 44.1 kHz. Scene boundaries use sample offsets to avoid accumulating encoded MP3 container padding. Validate and retain the provider character times, including repeated keyword choices. A missing cue, mismatched text or invalid timestamps stop production. The Thai worker tokenizer supplies phrase and word timing. Sources without an alignment require correction. The worker rejects audio outside 65–125% of the requested duration or longer than 225 seconds before spending on effects and music. The timeline follows the recorded voice, including pauses.

Each scene has `round(end × fps) − round(start × fps)` frames. Directional motion follows the outgoing camera. The editor streams decoded YUV to H.264 and retains at most two short transition handles. Effects and holds consume existing timeline frames. J-cuts advance incoming sound relative to picture. L-cuts advance picture relative to the outgoing sound. Speech remains continuous across each boundary. Occlusion uses the outgoing scene’s actual RGBA foreground, which must be restored with the clip on resume. Nonzero transition handles emit a PNG preview at the cut. A match cut depends on aligned composition across planned shots. The worker does not synthesize missing views.

The sound mix consists of narration, ambience, cue-aligned effects and one continuous score. The bed follows the voice envelope. Loop seams and audio tails fade locally. The encoded file must contain H.264 and stereo AAC at 44.1 kHz. QA verifies frame count, dimensions, rate, decoded voice onset within 350 ms of the first word of each scene, minimum 6 dB whole-scene narration margin, A/V duration difference within 50 ms, and no detected 100 ms black or 2.5 second silent intervals. The target is −14 LUFS. Accepted integrated loudness is −17.5 to −10.5 LUFS with true peak at or below −0.5 dBTP. These measurements cannot establish speech intelligibility, pronunciation or artistic quality. Listen to representative outputs during a separately approved provider trial.

Native Kanit captions are rendered with libass. The portrait text block sits above the bottom platform controls. SRT remains available with captions off. Short titles, reviewed facts and labels use escaped text in a separate native layer. Never send captions or overlays to image generation.

## Reproduction

Use the worker’s Python environment, repository root and FFmpeg with libass and libx264. The following command creates local artificial tones and test frames, checks timing and composition, and has no external provider calls.

```sh
PYTHONPATH=lemo-worker:worker python3 -m unittest discover -s lemo-worker/tests -p test_parallax_audio.py -v
```

Paid ElevenLabs generation, music licensing and real-accent listening tests remain outside this offline test.
