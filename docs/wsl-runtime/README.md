# Corral Windows WSL runtime

This is a Linux/amd64 bundle, not a repack of the Darwin Release. Core starts at
`eb28663d84d5157d35bb59f9872e911baaf6bd1e` (Runtime 605538d9) and Nodeprobe at
`2f38ecf6eae6779fb0f132e96dc9ee2b4e332415`. This does not change the Web dependency
at `deps/corral-core` or the Darwin capability. Runtime source patches ship here
so the Linux bytes can be rebuilt without relying on a mutable feature branch.

| Source | Patch applied to the base above | Built commit | Verify staged tree |
| --- | --- | --- | --- |
| Core | `core-linux-amd64.patch` | `497df691f3f2a38fa52f0ef2f16417c9b0d6b051` | `457a260cd5c669c3bfc3a748b77b3e98530138bf` |
| Nodeprobe | `nodeprobe-linux-amd64.patch` | `17d116df186870e0569b6fc4cac0c9e1357532ad` | `1e8bbe85c1ffb7678b65e9682c9c5bb4933f965e` |

## Rebuild and verify

Use two separate checkouts of `https://github.com/Florious95/corral-core` at those
bases. Apply the corresponding patch with `git apply --index` in each checkout
and compare `git write-tree` to the table. Use isolated Linux x64, Go 1.27.1,
Rust 1.95.0 plus its `x86_64-unknown-linux-musl` standard library, and the system
C compiler. Set `D`, `S`, and `N` to the Desktop, Core and Nodeprobe roots and
`OUT` to an empty staging directory. Use the pinned Go/Cargo module checksums.

```sh
(cd "$N/tools/nodeprobe" && cargo test --locked && \
  RUSTFLAGS='-C target-feature=+crt-static -C link-self-contained=yes' \
  cargo build --locked --release --target x86_64-unknown-linux-musl)
cp "$N/tools/nodeprobe/target/x86_64-unknown-linux-musl/release/nodeprobe" \
  "$OUT/nodeprobe-linux-amd64"
(cd "$S/server" && go mod verify && \
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -p 5 -mod=readonly -trimpath \
  -buildvcs=false -ldflags='-s -w' -o "$OUT/agentmirrord-linux-amd64" ./cmd/agentmirrord)
cp "$S/server/internal/nodeprobe/accepted-source-linux-amd64.json" \
  "$OUT/agentmirrord-nodeprobe-manifest.json"
cp "$S/tools/nodeprobe/fixtures/providers.tsv" "$OUT/nodeprobe-providers.tsv"
cp "$S/tools/nodeprobe/fixtures/titles.tsv" "$OUT/nodeprobe-titles.tsv"
cp "$D/src-tauri/resources/nodeprobe-pi-activity.js" "$OUT/"
python3 "$D/docs/wsl-runtime/collect-notices.py" "$S" "$N" \
  "$OUT/agentmirrord-linux-amd64" > "$OUT/Corral-WSL-ThirdPartyNotices.txt"
(cd "$D/src-tauri/resources" && sha256sum -c "$D/docs/wsl-runtime/SHA256SUMS")
(cd "$OUT" && grep -v 'agentmirrord-build.json$' "$D/docs/wsl-runtime/SHA256SUMS" | sha256sum -c -)
```

Use the Core corpus bytes, not the separate Nodeprobe development fixtures.
The Pi file is the exact Windows-accepted extension, not the similarly named
source fixture. The manifest embeds its checked checksum along with the probe
and both corpora. Changing any of those coordinates requires a new Linux
manifest, a daemon rebuild, an updated revision, and a retest. Both ELFs must
have no interpreter dependency. The origin commit/tree is recorded outside the
ELF (the build intentionally disables path-dependent VCS metadata).

`node scripts/verify-agentmirrord-resource.mjs` authenticates the Linux resource
set and installer probe pin. Run the two commands below only in a disposable
Linux/amd64 Docker container with `--network none` and no host volumes or
forwarded ports. Install `tmux`, `procps`, a C compiler and Python `websockets`; the
installer probe also needs `rustc`. `BASELINE` is the resource directory from
Desktop `windows-v0.1.15`; `RELEASE_016` is from `windows-v0.1.16`.

```sh
python3 "$D/scripts/verify-wsl-runtime.py" "$D/src-tauri/resources"
python3 "$D/scripts/verify-wsl-install.py" "$D/src-tauri/resources" "$BASELINE" \
  "$D/src-tauri/src/wsl.rs" "$D/src-tauri/Cargo.toml"
python3 "$D/scripts/verify-wsl-install.py" "$D/src-tauri/resources" "$RELEASE_016" \
  "$D/src-tauri/src/wsl.rs" "$D/src-tauri/Cargo.toml" '0.1.16+wsl-eb28663d-v1'
```

To exercise the ownership guard locally without WSL, Docker or any host
listener, run `python3 scripts/verify-wsl-ownership.py src-tauri/resources
src-tauri/src/wsl.rs src-tauri/Cargo.toml` from the Desktop checkout. It runs
the real installer against a temporary home and child process; only procfs
and systemd inputs are supplied as fixtures.

Linux retains ordinary tmux naming and has no Antigravity launcher or title
reader. It reports activity only when a unique foreground `agy`/`antigravity`
process in the pane actually holds an exclusive flock on
`antigravity-cli/presence/<UUID>.lock`. The UUID selects exactly one row in the
same root's `conversation_summaries.db`, through the shared read-only SQLite
WAL reader. `RUNNING/1/0` maps to `working`, `IDLE/0/0` maps to `idle`; a
missing lock, unreadable database or inconsistent row leaves the existing
`unknown` fallback. This uses no process-load or filesystem timestamp guesses.
Darwin continues to use its existing activity and title projector.

The Linux lock and schema were verified against [official CLI 1.5.25, build
4542227695927296](https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-x64/cli_linux_x64.tar.gz)
(ELF SHA256 `f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449`).
The runtime verifier exercises real tmux, flock and a live SQLite WAL across
both discovery streams without requiring a Google login or live API.

`agentmirrord` and upstream `AGENTMIRROR_*` environment variables consumed by the
binary are runtime contracts, not product names. The managed Windows launch
supplies its own Corral state and uploads directories and reads only its own
Corral pairing file.

Those component gates do not replace the installed Windows/WebView2 checks.
Use a separate Windows+WSL VM to verify a fresh install and an in-place update of
0.1.15 against the exact NSIS file intended for publication. Do not run the
installer against a live user distro and do not publish a tag before acceptance.
