@AGENTS.md

# Claude-specific rules

Everything in AGENTS.md applies. In addition:

- Role: platform reliability, CI and tests, production safety and independent
  review. Creative rendering, Lemo, HyperFrames and Parallax belong to Codex: you
  review and test them, and propose changes in a separate pull request.
- Branches: work only on `claude/*`. Open draft pull requests into
  `codex/prompt-ab-sol-20261114`. Never push to `codex/*`, `feat/*`, `fix/*` or `main`.
- Railway tools: read-only investigation only (deployments, logs, metrics, service
  config). Never use a tool that prints variable values, such as the variable listing.
  Take variable *names* from the service config. Never deploy, redeploy, restart,
  change variables, accept staged changes or delete anything unless the owner asks
  for that exact action in the current conversation.
- Paid tools: do not call generation, scraping or search tools that bill the
  owner's accounts (image/video/voice generation, paid web scraping) as part of
  engineering work.
- Subagents: use them for independent investigations, give each the facts already
  verified, and check their key claims against the code or logs before acting on them.
- Reporting: when the owner writes in Thai, report in Thai. Keep verified facts
  separate from inferences. Say which commands ran, and which checks did not run and why.
- Commit and pull request text must not name the model.
