---
name: GitHub artifact downloads
description: Download workflow evidence when the authenticated GitHub proxy and direct archive URL behave differently.
---

An authenticated repository does not guarantee that `gh run download` can use
the absolute artifact archive URL returned in GitHub metadata. In this environment
that command can return HTTP 401 while relative `gh api` requests work.

**Why:** Repository metadata uses the authenticated Replit GitHub proxy, but the
absolute archive URL can point to a different host. This is not evidence that
GitHub needs reconnecting or that the repository is unavailable.

**How to apply:** Request the archive with
`gh api repos/OWNER/REPO/actions/artifacts/ARTIFACT_ID/zip > /tmp/evidence.zip`,
then inspect/extract the ZIP in a temporary directory. Keep authentication inside
the CLI; never inspect credentials or store downloaded evidence in Git history.

The same host mismatch can affect `gh run view` and `gh run watch`: their
follow-up jobs request may hit unauthenticated public GitHub limits even while
relative API requests still have authenticated quota.

**Why:** The CLI followed an absolute jobs URL outside the proxy; reconnecting
the user's account would not resolve that request path.

**How to apply:** Read status and jobs with relative `gh api
repos/OWNER/REPO/actions/runs/RUN_ID` and its `/jobs` suffix. Use a bounded,
low-frequency status watcher rather than the CLI's three-second default.
Job logs use the relative `actions/jobs/JOB_ID/logs` endpoint; add
`--allow-escape-sequences` after `gh api` when log output contains ANSI controls.
