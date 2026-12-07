# Windows release

Never publish a candidate on tag push. `.github/workflows/release.yml` has two explicit manual actions and both require the exact dispatched `main` commit SHA. Do not move `main` in the middle of an acceptance cycle; if it moves, stage and test the new commit.

## Stage and independently test

1. Dispatch `candidate` on `main` with its full SHA. `windows-latest` builds NSIS, MSI, and the portable ZIP, smoke-tests NSIS, and uploads the original bytes and `SHA256SUMS` to an unpublished draft. No package is uploaded as a public-repository Actions artifact. The job summary reports the draft ID and SHA-256 of `SHA256SUMS`.
2. A collaborator with repository write access downloads the four draft assets. Verify `SHA256SUMS` against the summary and every package against it. A draft is not a published release or a public download.
3. In a clean **isolated** Windows x64 machine with WebView2 and its own WSL2 Ubuntu, independently test NSIS clean install and in-place upgrade from the current public NSIS, including the real WSL service upgrade and PTY round trip. Verify app/installer branding, Antigravity discovery and ordinary/pinned Tab state, and that there is no Antigravity launch option. Separately test the MSI and the extracted portable ZIP. Do not use shared production WSL distros or `:9900`. Record the source SHA, draft ID, checksum-manifest SHA-256 and outcomes for the reviewer. CI smoke alone is not acceptance.

## Promote the same draft

Before any publication, a repository owner must configure `windows-release` with required independent reviewers, prevent self-review and administrator bypass, and permit deployments only from `main`. Store a repository-scoped Contents-write credential as **only the environment secret** `CORRAL_WINDOWS_PUBLISH_TOKEN`; do not define a repository or organization secret of that name. The promotion job's normal GitHub token is read-only. If the environment credential is absent, it stops before writing.

Only after independent acceptance and authorization, dispatch `publish` on `main` with the same source SHA, the draft ID, and the accepted SHA-256 of `SHA256SUMS`. The environment reviewer must match those inputs to the actual acceptance record before approving. The job checks the draft state, target commit, exact asset set and all digests, then creates the `windows-v*` tag and publishes the same draft. It does not build or upload anything. A retry can reuse an exact matching tag if the previous promotion failed after tagging. Leave a failed candidate unpublished; remove an incomplete draft before re-staging, and never replace assets of an accepted draft.
