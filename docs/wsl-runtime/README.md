# Corral Windows WSL runtime

The Windows bundle installs a static Linux/amd64 daemon and probe. Desktop
0.1.18 uses the revision marker `0.1.18+wsl-cef138af-v1`. The Web codec at
`deps/corral-core` and the Darwin capability retain their own independent pins.

| Source | Base commit in [corral-core](https://github.com/Florious95/corral-core) | Patch | Staged tree after patch |
| --- | --- | --- | --- |
| Core | `cef138affef5f6da3c5f6390ea95d3b8be23c7fc` | `core-linux-amd64.patch` | `e450036edd7d66e7eca2e90a2274b492746fa737` |
| Nodeprobe | `8fabc9cc29172a39b0f4c9c3d1484c9dde9151be` | `nodeprobe-linux-amd64.patch` | `4ddb014fa82e1bb94ad16aea05011e2e484ddc86` |

`agentmirrord-build.json` records both local build commits and trees. The
Linux manifest names the upstream probe commit and tree. Its file hashes
cover the patched sources, including the Linux `agy` alias. The table above
and the patches suffice to reconstruct the inputs without those local commits.

## Rebuild and verify

Use separate checkouts at the two base commits. Set `D`, `S`, and `N` to
absolute Desktop, Core and Nodeprobe roots and `OUT` to an empty staging
directory. On macmini use an isolated Go 1.27.1 darwin/arm64 installation,
Rust 1.95.0 with the `x86_64-unknown-linux-musl` target, and private
`GOMODCACHE`, `RUSTUP_HOME` and `CARGO_HOME` directories.

```sh
set -eu
git -C "$N" apply --index "$D/docs/wsl-runtime/nodeprobe-linux-amd64.patch"
git -C "$S" apply --index "$D/docs/wsl-runtime/core-linux-amd64.patch"
test "$(git -C "$N" write-tree)" = 4ddb014fa82e1bb94ad16aea05011e2e484ddc86
test "$(git -C "$S" write-tree)" = e450036edd7d66e7eca2e90a2274b492746fa737

export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export RUSTFLAGS='-C target-feature=+crt-static -C link-self-contained=yes'
for pass in 1 2; do
  export CARGO_TARGET_DIR="$OUT/probe-build-$pass"
  (cd "$N/tools/nodeprobe" && cargo build --locked --release --target x86_64-unknown-linux-musl)
  cp "$CARGO_TARGET_DIR/x86_64-unknown-linux-musl/release/nodeprobe" "$OUT/probe-$pass"
done
cmp "$OUT/probe-1" "$OUT/probe-2"
cp "$OUT/probe-1" "$OUT/nodeprobe-linux-amd64"
cp "$S/server/internal/nodeprobe/accepted-source-linux-amd64.json" "$OUT/agentmirrord-nodeprobe-manifest.json"
cp "$S/tools/nodeprobe/fixtures/providers.tsv" "$OUT/nodeprobe-providers.tsv"
cp "$S/tools/nodeprobe/fixtures/titles.tsv" "$OUT/nodeprobe-titles.tsv"
cp "$D/src-tauri/resources/nodeprobe-pi-activity.js" "$OUT/"
(cd "$OUT" && awk '$2 ~ /^nodeprobe-/ || $2 ~ /-manifest[.]json$/' "$D/docs/wsl-runtime/SHA256SUMS" | shasum -a 256 -c -)

export CGO_ENABLED=0 GOOS=linux GOARCH=amd64
for pass in 1 2; do
  export GOCACHE="$OUT/go-build-$pass"
  (cd "$S/server" && go build -p 5 -mod=readonly -trimpath -buildvcs=false \
    -ldflags='-s -w' -o "$OUT/service-$pass" ./cmd/agentmirrord && go mod verify)
done
cmp "$OUT/service-1" "$OUT/service-2"
cp "$OUT/service-1" "$OUT/agentmirrord-linux-amd64"
(cd "$OUT" && awk '$2 ~ /^agentmirrord-linux-/' "$D/docs/wsl-runtime/SHA256SUMS" | shasum -a 256 -c -)
(cd "$D/src-tauri/resources" && shasum -a 256 -c "$D/docs/wsl-runtime/SHA256SUMS")
(cd "$D" && node scripts/verify-agentmirrord-resource.mjs)
```

For this revision both clean builds produced the same bytes for each executable.
The probe is 1,147,720 bytes and the daemon is 28,577,952 bytes. The daemon
embeds the exact Linux manifest in the patch. A changed input requires a new
manifest, daemon rebuild, installer pin, revision and runtime checks.
`collect-notices.py` uses the linked Go modules, locked Rust crates, compiler
licenses and Debian musl/GCC notice files. Cross-build collection retained the
Debian license texts from the preceding bundle. The regenerated notice was
byte-identical. On Debian with the same toolchain inputs run

```sh
python3 "$D/docs/wsl-runtime/collect-notices.py" "$S" "$N" \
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
`85d562336f250ec6c6e328e3ebee0f74b2f028c4` (0.1.18). Keep older baselines
available by passing their exact version markers as the fifth installer argument.

WSL distributions share a network. Enter a private network and PID namespace
with a fresh procfs before declaring isolation. The installer check runs the
old service on **private loopback port 9900**. Never run it against host
loopback. A Docker container with `--network none`, no host volumes or
forwarded ports, also satisfies the two scripts' isolation guard. The scripts
check the active network interfaces and require loopback alone.

```sh
# Inside corral-parity-s4 with D, S, N and BASELINE exported
unshare --net --pid --fork --mount-proc sh -eu <<'ISOLATED'
ip link set lo up
export CORRAL_WSL_PRIVATE_NAMESPACE=1
python3 "$D/scripts/verify-wsl-runtime.py" "$D/src-tauri/resources"
python3 "$D/scripts/verify-wsl-install.py" "$D/src-tauri/resources" "$BASELINE" \
  "$D/src-tauri/src/wsl.rs" "$D/src-tauri/Cargo.toml" '0.1.18+wsl-eb28663d-v2'
ISOLATED
```

The runtime check requires the two negotiated conversation capabilities, a
new Pi session created through the daemon, a matching conversation entry in
the listing and a ready windowed subscription. The installer checks a corrupt
probe before shutdown, the unrelated process, all five installed files, the
exact new marker and a second install with no rewrites. Unregister only
the disposable distribution after verification.

To exercise the ownership guard separately in the isolated environment, run
`python3 scripts/verify-wsl-ownership.py src-tauri/resources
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
0.1.18 against the exact NSIS file intended for publication. Do not run the
installer against a live user distro and do not publish a tag before acceptance.
