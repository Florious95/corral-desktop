# Corral Windows WSL runtime

The Windows bundle installs a static Linux/amd64 daemon and probe. Desktop
0.1.23 uses the revision marker `0.1.23+wsl-62219b8b-v1`. The Web codec at
`deps/corral-core` and the Darwin capability retain their own independent pins.

| Source | Base commit in [corral-core](https://github.com/Florious95/corral-core) | Patch | Staged tree after patch |
| --- | --- | --- | --- |
| Core | `62219b8b4f4ee34817e160dfde1be7e347c389d4` | `core-linux-amd64.patch` | `6568875e040e61a960038eaf007497a0c1f6afed` |
| Nodeprobe | `8fabc9cc29172a39b0f4c9c3d1484c9dde9151be` | `nodeprobe-linux-amd64.patch` | `4ddb014fa82e1bb94ad16aea05011e2e484ddc86` |

`agentmirrord-build.json` records both local build commits and trees. The
Linux manifest names the upstream probe commit and tree. Its file hashes
cover the patched sources, including the Linux `agy` alias. The table above
and the patches suffice to reconstruct the inputs without those local commits.

Core `62219b8b` retains paged session history and fork lists, batches tmux
setup and resolves independent companion commands in parallel. Its pristine
`SOURCE_PROVENANCE.json` covers the base inputs, not the patched tree.
The unchanged `core-linux-amd64.patch` (SHA-256
`e02bcde45541673e2087abb955ada3a9cd7b25ff10f142cbcc43f582c3c0301a`)
retains Linux activity, probe support and redraw behavior.

A resize releases input for that pane or a known sibling when tmux confirms
the requested size. An opening session
still holds input until its first picture and subscription are ready. Waiting
for a redraw frees a pane job slot. Captures reclaim slots ahead of new jobs
under the existing limits of two per connection and eight extra per host.

An unmarked redraw may publish after visible text and 150 ms without any bytes.
Control sequences alone cannot qualify. A wrapped row, out-of-grid cursor or
concurrent output invalidates an early capture. Further output can qualify
again before the original 800 ms deadline. Synchronized output still follows
DEC 2026. When a program pauses mid-redraw, the rest arrives as ordered deltas.

## Rebuild and verify

Keep the 0.1.22 probe, Pi extension, both tables and capability manifest
byte-for-byte. Set `D` to the Desktop root, `S` to the local Core repository
and `OUT` to an empty staging directory, all absolute paths. Use an isolated
Go 1.27.1 darwin/arm64 toolchain and private module cache on macmini.

```sh
set -eu
base=62219b8b4f4ee34817e160dfde1be7e347c389d4
tree=6568875e040e61a960038eaf007497a0c1f6afed
export CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOTOOLCHAIN=local
test "$(go version)" = 'go version go1.27.1 darwin/arm64'
(cd "$D/src-tauri/resources" && awk '$2 ~ /^nodeprobe-/ || $2 ~ /-manifest[.]json$/' "$D/docs/wsl-runtime/SHA256SUMS" | shasum -a 256 -c -)
for pass in 1 2; do
  work="$OUT/core-$pass"
  git clone --no-checkout "$S" "$work"
  git -C "$work" checkout --detach "$base"
  git -C "$work" apply --index "$D/docs/wsl-runtime/core-linux-amd64.patch"
  test "$(git -C "$work" write-tree)" = "$tree"
  stamp=$(git -C "$work" show -s --format=%aI "$base")
  GIT_AUTHOR_DATE="$stamp" GIT_COMMITTER_DATE="$stamp" git -C "$work" \
    -c user.name="Corral Windows" -c user.email=windows@corral.invalid \
    commit --no-gpg-sign -m "Apply WSL Linux amd64 patch for Corral 0.1.23"
  test "$(git -C "$work" rev-parse HEAD)" = 493ba0dd3d52c0201df39bb1a554c39617fa7288
  cmp "$work/server/internal/nodeprobe/accepted-source-linux-amd64.json" \
    "$D/src-tauri/resources/agentmirrord-nodeprobe-manifest.json"
  export GOCACHE="$OUT/go-build-$pass" GOMODCACHE="$OUT/go-mod-$pass"
  (cd "$work/server" && go build -p 5 -mod=readonly -trimpath -buildvcs=false \
    -ldflags='-s -w' -o "$OUT/service-$pass" ./cmd/agentmirrord && go mod verify)
done
cmp "$OUT/service-1" "$OUT/service-2"
cp "$OUT/service-1" "$OUT/agentmirrord-linux-amd64"
(cd "$OUT" && awk '$2 ~ /^agentmirrord-linux-/' "$D/docs/wsl-runtime/SHA256SUMS" | shasum -a 256 -c -)
(cd "$D/src-tauri/resources" && shasum -a 256 -c "$D/docs/wsl-runtime/SHA256SUMS")
(cd "$D" && node scripts/verify-agentmirrord-resource.mjs)
```

The installer checks the packaged daemon and probe hashes before stopping
the incumbent. The installed-version check is unchanged. The daemon pin
inside `install_script` must equal the build record's `sha256`.

### Reproducing the retained probe separately

Use a clean Nodeprobe checkout `N` at the commit above, private `RUSTUP_HOME`
and `CARGO_HOME`, and Rust 1.95.0 with `x86_64-unknown-linux-musl`.

```sh
set -eu
git -C "$N" apply --index "$D/docs/wsl-runtime/nodeprobe-linux-amd64.patch"
test "$(git -C "$N" write-tree)" = 4ddb014fa82e1bb94ad16aea05011e2e484ddc86

export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export RUSTFLAGS='-C target-feature=+crt-static -C link-self-contained=yes'
for pass in 1 2; do
  export CARGO_TARGET_DIR="$OUT/probe-build-$pass"
  (cd "$N/tools/nodeprobe" && cargo build --locked --release --target x86_64-unknown-linux-musl)
  cp "$CARGO_TARGET_DIR/x86_64-unknown-linux-musl/release/nodeprobe" "$OUT/probe-$pass"
done
cmp "$OUT/probe-1" "$OUT/probe-2"
cp "$OUT/probe-1" "$OUT/nodeprobe-linux-amd64"
cp "$OUT/core-1/server/internal/nodeprobe/accepted-source-linux-amd64.json" "$OUT/agentmirrord-nodeprobe-manifest.json"
cp "$OUT/core-1/tools/nodeprobe/fixtures/providers.tsv" "$OUT/nodeprobe-providers.tsv"
cp "$OUT/core-1/tools/nodeprobe/fixtures/titles.tsv" "$OUT/nodeprobe-titles.tsv"
cp "$D/src-tauri/resources/nodeprobe-pi-activity.js" "$OUT/"
(cd "$OUT" && awk '$2 ~ /^nodeprobe-/ || $2 ~ /-manifest[.]json$/' "$D/docs/wsl-runtime/SHA256SUMS" | shasum -a 256 -c -)
```

### Build results and notices

Both clean daemon builds produced 30,437,536 identical bytes (SHA-256
`f05cf0113c12d22b8d6009c635f7a0c090bd7747b22bb8ee696a312ef425112c`). The probe remains
1,147,720 bytes. The daemon embeds the exact Linux manifest in the patch.
Changing a probe input requires a new manifest, daemon rebuild, installer pin,
revision and runtime checks.
`collect-notices.py` uses the linked Go modules, locked Rust crates, compiler
licenses and Debian musl/GCC notice files. This build regenerated the Go
notices (adding the BurntSushi TOML v1.5.0 license) and retained the probe and
Debian texts. On Debian with the same toolchain inputs run

```sh
python3 "$D/docs/wsl-runtime/collect-notices.py" "$OUT/core-1" "$N" \
  "$OUT/agentmirrord-linux-amd64" > "$OUT/Corral-WSL-ThirdPartyNotices.txt"
cmp "$OUT/Corral-WSL-ThirdPartyNotices.txt" "$D/src-tauri/resources/Corral-WSL-ThirdPartyNotices.txt"
```

## Disposable Linux checks

Run the Linux Go and Nodeprobe tests and the two verifiers only inside an
isolated Linux/amd64 environment. For the 5090 upgrade check use the disposable,
non-default WSL distribution `corral-parity-s4` with Windows interop and drive
automount disabled. Preinstall tmux, procps, iproute2, a C compiler, rustc,
Python 3.11+ with websockets and the official Pi CLI in /usr/local/bin or
/usr/bin. Stage the checkouts, offline dependencies and both resource sets
inside that distribution. Set `BASELINE` to the resource directory at Desktop
`4dc551e1cc43e66065e581673a4ac3b2d4625e2c` (0.1.22).

WSL distributions share a network. Enter a private network and PID namespace
with a fresh procfs before declaring isolation. The installer check runs the
old service on **private loopback port 9900**. Never run it against host
loopback. A Docker container with `--network none`, no host volumes or
forwarded ports, also satisfies the two scripts' isolation guard. The scripts
check the active network interfaces and require loopback alone.

```sh
# Inside corral-parity-s4 with D and BASELINE exported
unshare --net --pid --fork --mount-proc sh -eu <<'ISOLATED'
ip link set lo up
export CORRAL_WSL_PRIVATE_NAMESPACE=1
python3 "$D/scripts/verify-wsl-runtime.py" "$D/src-tauri/resources"
python3 "$D/scripts/verify-wsl-install.py" "$D/src-tauri/resources" "$BASELINE" \
  "$D/src-tauri/src/wsl.rs" "$D/src-tauri/Cargo.toml" '0.1.22+wsl-bdecfc08-v1'
ISOLATED
```

The runtime check requires the conversation, window, GUI and slash capabilities,
the Antigravity CLI launcher and exactly five GUI providers: Pi, Claude Code,
Codex, Grok and Antigravity. Cursor, Copilot and the plain terminal have no
GUI mode. It creates a real Pi session through the daemon, finds it in the
listing and waits for a windowed subscription. It checks the daemon has no
controlling terminal (`setsid --wait`, `tty_nr=0`) and requires Pi to switch to
TUI and back to a new RPC window with the same session ID. For each provider, verify
creation and switching separately on the target WSL shell with the required
CLI and companions. A launcher is not proof of session continuity.

For the upgrade check, verify that corrupting either
packaged executable leaves the incumbent running and the marker unchanged.
Check the unrelated process, all five installed files, the exact new marker,
repair after interruption and a second install with no rewrites. Unregister only
the disposable distribution after verification.

To exercise the ownership guard separately in the isolated environment, run
`python3 scripts/verify-wsl-ownership.py src-tauri/resources
src-tauri/src/wsl.rs src-tauri/Cargo.toml` from the Desktop checkout. It runs
the real installer against a temporary home and child process; only procfs
and systemd inputs are supplied as fixtures.

Linux retains ordinary tmux naming and has no Antigravity title reader.
It reports activity only when a unique foreground `agy`/`antigravity` process
in the pane actually holds an exclusive flock on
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
0.1.22 against the exact NSIS file intended for publication. Do not run the
installer against a live user distro and do not publish a tag before acceptance.
