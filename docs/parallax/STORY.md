# Parallax story and artwork planning

## Who directs each part

The writing model selected in Motion Studio handles Thai adaptation, source checks, the narrative arc, and the first storyboard. It uses the existing Studio planner and its script and source tools. The Parallax-specific instruction in `api/src/parallax-board.ts` changes the target length, visual direction and chapter layout. It asks the writer to keep verified facts distinct from fictional premises, to spell out numbers and foreign words for Thai speech, and to give each chapter a visual action, continuity, sound decision, and identifiable subjects. Storyboard direction inherits this model and its effort. No separate planner invocation is required for splitting chapters.

The painting model and effort are independent of the writing effort. The operator can choose from Studio's supported pairs. A manual choice such as max is validated against the exact provider and model. Once the owner approves production, the worker's art director uses the global script, project identity, relevant character descriptions, and reviewed shot brief to prepare English image and depth instructions. The image provider receives still image requests. Camera moves, joins, titles and subtitles remain separate from image pixels.

## Timing and story beats

| Target | Suggested shots | Allowed shots |
|---|---:|---:|
| 30 s | 6 | 5–8 |
| 60 s | 12 | 10–14 |
| 90 s | 18 | 15–21 |
| 120 s | 24 | 20–28 |
| 180 s | 36 | 30–42 |

The writer works within the existing limit of 14 chapters. For longer pieces, it groups related sentences into a chapter, separates intended shots with newlines, and describes the actions in order. The board keeps the original chapter ID and legacy beat of each shot, plus an editorial beat for the director. Available editorial beats are hook, context, curiosity, development, escalation, reveal, climax, resolution and CTA. A short film can combine functions.

The deterministic splitter ranks authored newlines, punctuation, changes of thought and phrase boundaries near timed actions. It avoids cutting through a sound trigger or a known multiword name. A chapter is always preserved as a unit or divided into smaller shots. Auto mode may accept fewer viable breaks within the duration band. If a manual count cannot be reached safely, or if the chapter count exceeds the shot count, the planner must revise the phrasing. No filler or invented facts are added.

At review time each shot receives a portion of the requested duration based on its text length and beat. Reveals get a little extra time. A warning identifies estimated speech durations more than 25% from the target and highlights potential pronunciation issues such as abbreviations, digits and English words. These are planning estimates. The audio worker derives final cut points and spoken keywords from the recorded speech and actual alignment. The narration track governs the final duration.

One primary cue is selected per shot. The zero-based occurrence lets two identical words trigger different moments. Editing the text re-evaluates the cue. A missing keyword falls back to a Thai word from the revised text, and an out-of-range occurrence returns to the first match. Review the result before approving. A scene can carry a separate native title, fact card or label of up to 64 characters. Short titles default to an editable opening card. Remove it by clearing the field.

## Visual continuity

| Preset | Design cue | Preferred development move |
|---|---|---|
| Cinematic Realistic | Practical rim light and aerial haze | Push |
| Anime | Cel outlines and painted skies | Tilt |
| 3D Cartoon | Sculpted forms and broad bounce | Subtle orbit |
| Paper Cut | Fibrous flat shapes and shadows | Truck right |
| Graphic Novel | Ink contrast and restrained color | Hold |
| Watercolor Storybook | Transparent washes and soft outlines | Drift |
| Miniature World | Scale diorama with macro optics | Focus |
| Historical Painting | Oil glazing and period props | Pan |
| Custom Style | Owner prompt or uploaded reference required | Push |

The style bible keeps the palette, lighting, props, locations, motion constraints and depth guidance together. Scene direction and the narrative beat can override the default development move. Camera presets are bounded by the renderer. The board selects atmospheric cues from the visual setting and suppresses identical consecutive effects. It considers location, ambience, spoken reveal, mood and continuity when choosing outgoing transitions. Most boundaries remain cuts. Manual controls provide access to the full supported preset list.

With consistency enabled, only names occurring in at least two planned shots receive reference IDs. The writer is asked to list build, face, hair, wardrobe, color key, age and identifying traits. If it omits a structured trait, the continuity notes remain available and missing ages stay unspecified. A location ID is shared by shots with the same location name. Neither character nor location metadata proves visual identity. An owner must check the rendered composites for drift.

A depth plan groups intact objects in far-to-near order. Three planes contain the background, main subject and near framing element. Four add an environment plane. Five separate distant scenery. Six add a second subject or prop. In Auto mode the director can assign 7–8 planes to cinematic shots and 9–12 to complex openings, reveals and climaxes. Repeat a role only when it contains independent objects at different depths. One subject and its attached props stay together. Owners can override the count for one Auto scene, or set a uniform count from 3 to 12 at creation. The first layer is stationary and opaque. Every other layer specifies RGBA, a normalized anchor, movement bounds and a motion instruction. Layer order and depth are validated again at review. These are pre-generation plans. The image adapter and renderer check the resulting raster files separately.

## Validation and evidence

Run from the API directory.

```sh
node --import tsx --test src/parallax-board*.test.ts
```

The tests cover all nine styles, all five duration bands, manual and adaptive shots, depth order and transparency, repeated cue selection, continuity, settings toggles, allowed model efforts and prompt validation. The 30-second sample in `api/tests/parallax-sample.ts` describes an original fictional lantern story. It exercises six shots, 18 layers, three effects, two ambiences and one music track without a recurring character sheet. These checks exercise the planning contract only. No live models or real account credentials are used.

The integration case loads the project migrations into disposable PGlite, submits the fixture through the Studio draft endpoint, checks that missing consent blocks the planner, and reopens the stored review board through its owner endpoint. Two synthetic Responses API replies complete the planner. The quote counts 6 main images and 18 depth planes. The production flag remains off, the job ID remains empty and the creative call table remains empty.
