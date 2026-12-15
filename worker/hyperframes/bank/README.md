# Optional, offline build artifacts

A normal checkout has no compiled effects and needs no browser. Use the isolated build in [STAGING.md](../../../docs/hyperframes/STAGING.md) to create the three transparent MOV files and manifest before assembling a Hybrid worker image. Never populate this directory from uploads, generated code or external mounts. Keep it read-only in the worker.
