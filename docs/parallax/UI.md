# Reviewing a Parallax video in Studio

Select **Parallax 2.5D** under **เครื่องมือสร้างภาพ** in the Studio composer. The option appears when the server advertises `parallax: true`. Opening an existing Parallax draft also loads the optional client at `/app/parallax.js`. Classic, Lemo and Text to Video do not load it on startup.

1. Choose a writing model and a painting model. The storyboard inherits the writer. Choosing the same model keeps separate reasoning controls for the two roles. The painting model directs the image work. Nano Banana 3 produces the images.
2. Choose a style, duration and shot or layer counts. The 60-second preview assumes 12 shots with four layers each, before the director picks the actual depths. Auto lets the owner override individual scenes. Review all added plane descriptions before requesting a new quote. This estimate excludes references and repairs. Advanced settings include an optional style reference, voice ID, camera direction, subtitles and audio. The server must advertise support for 60 fps before it is offered.
3. Approve research, writing and planning separately. The planning charge is outside the production budget. A production readiness warning can still allow planning. The review screen shows reported planning usage when available. See [clip costs](COSTS.md) for how the USD and THB breakdown relates to the approval limit.
4. Review the storyboard, sources and pronunciation warnings. Each scene has image, motion, narration, timing, overlay and sound controls. Clear the overlay text to remove it. The cue occurrence is one-based on screen. Times are estimates until the worker aligns the recorded narration. Check factual changes yourself before approval.
5. After a change, select **บันทึกและขอราคาใหม่**. The server determines what can be reused and returns a new revision. The production approval checkbox is cleared. No production approval is offered when prices are unavailable, the provider is blocked or the budget is insufficient. An amount shown as unknown is never a zero-cost promise.
6. Approve production only after reviewing the current quote, including spend already reserved. If an approval response is lost, use **ตรวจสถานะอีกครั้ง** to fetch durable state. The client blocks additional submissions until the read succeeds.
7. Reopen `/app#parallax-job=<draft UUID>` to see the saved draft or job. The tracker polls active jobs every four seconds. Stage totals, current scene, progress and costs come from the server. Open main-image and composite thumbnails to inspect available assets.
8. Review the updated rates and use a new quote when prices have changed. Resume a stopped job within the original authorization, or choose a scene and asset and request a repair quote. Requesting a repair quote starts a new revision and can close the preceding stopped job. Production requires a fresh confirmation. When an earlier paid outcome is unresolved the tracker allows status checks only.

## Local verification

Run from the repository root with the API dependencies, a compatible Chromium executable and `playwright-core` available to Node.

```sh
export CHROME_BIN=/path/to/chromium
PARALLAX_UI_OUTPUT=/tmp/parallax-ui node api/tests/parallax.browser.cjs
node api/tests/classic-confirm.browser.cjs
```

The first test opens the Studio HTML and JS in Chromium at 1440 and 390 CSS pixels wide. It uses the real storyboard builder and validation schema with intercepted HTTP fixtures. It exercises feature visibility, planning consent, reference upload, reasoning choices, editable scene details, quotes, duplicate approval, reconnect, previews, cancellation, resume, failed-scene repair, blocked outcomes and delivery. Screenshots use desktop and mobile names with optional `-review` and `-progress` suffixes. The mobile configuration screenshot uses an extended viewport to include the full form. Interactions use 390 × 844.

These browser tests perform no paid requests and do not verify production credentials, provider media quality or delivery to a live Drive account.
