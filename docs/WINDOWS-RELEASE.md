# Windows release

Never publish a candidate on tag push. `.github/workflows/release.yml` has two explicit manual actions and both require the exact dispatched `main` commit SHA. Do not move `main` in the middle of an acceptance cycle; if it moves, stage and test the new commit.

## Stage and independently test

1. Dispatch `candidate` on `main` with its full SHA. `windows-latest` builds NSIS, MSI, and the portable ZIP, smoke-tests NSIS, and uploads the original bytes and `SHA256SUMS` to an unpublished draft. No package is uploaded as a public-repository Actions artifact. The job summary reports the draft ID and SHA-256 of `SHA256SUMS`.
2. A collaborator with repository write access downloads the four draft assets. Verify `SHA256SUMS` against the summary and every package against it. A draft is not a published release or a public download.
3. In a clean **isolated** Windows x64 machine with WebView2 and its own WSL2 Ubuntu, independently test NSIS clean install and in-place upgrade from the current public NSIS, including the real WSL service upgrade and PTY round trip. Verify app/installer branding, Antigravity discovery and ordinary/pinned Tab state. In 0.1.22, check that New Agent offers the Antigravity CLI launcher but not its GUI mode. Separately test the MSI and the extracted portable ZIP. Do not use shared production WSL distros or `:9900`. Record the source SHA, draft ID, checksum-manifest SHA-256 and outcomes for the reviewer. CI smoke alone is not acceptance.

## Promote the same draft

Before dispatching a promotion, configure `windows-release` with **Florious95** as a required reviewer. Leave **Prevent self-review** off so the sole account can explicitly approve its own dispatch, and disable administrator bypass. Under **Selected branches and tags**, add exactly one rule: **Branch** `main` (not a tag rule or Protected branches only). The approved job uses its built-in `GITHUB_TOKEN`; no PAT or secret is needed. It checks the actual environment rules before any write, so a missing or auto-created empty environment cannot publish.

Only after independent acceptance and authorization, dispatch `publish` on `main` with the same source SHA, the draft ID, and the accepted SHA-256 of `SHA256SUMS`. The owner must match those inputs to the independent acceptance record before approving the environment job; a single GitHub account does not replace independent testing. The job checks the draft state, target commit, exact asset set and all digests, then creates the `windows-v*` tag and publishes the same draft as the latest release. It does not build or upload anything. A retry can reuse an exact matching tag if the previous promotion failed after tagging. Leave a failed candidate unpublished; remove an incomplete draft before re-staging, and never replace assets of an accepted draft.
