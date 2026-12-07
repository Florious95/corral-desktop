# Native self-contained runtime / Windows parity

## Reused implementation and artifacts

- Windows source: `tmux桌面端@7cb91b05d5b894ca18fc0e14e7adfff05fe10a58`, `src-tauri/src/wsl.rs` and `src/App.jsx`: version-bound install → ready service → durable token → authenticated listing; never equate a PID with readiness.
- Pi payload is copied verbatim from `src-tauri/resources/nodeprobe-pi-activity.js` (c28855ea…, 6844 bytes). Swift installer is ported from that repository's `native/Sources/Services/PiProbeInstaller.swift`. Its canonical/compatibility paths and legacy duplicate cleanup are retained; existing directory permissions/user extensions are preserved and writes are atomic.
- DMG creation reuses the existing `scripts/create-dmg.sh`, not a new installer framework.
- Core [`eb28663d8`](https://github.com/Florious95/corral-core/pull/127) includes the accepted workspace/file, socket/catalog, and passive Antigravity manual-name lineage. Claude's native `busy`, `shell` and `waiting` are working. Darwin Antigravity projects activity from a confirmed foreground presence UUID and bounded read-only SQLite lookups on existing scans. No new wire schema, screen capture, process launch, or polling timer is required; ambiguous or untrusted state stays unknown. Existing name/title authority is unchanged.
- Exact Core/Nodeprobe source and executable pins live in `Resources/RuntimeSources.json`. The accepted Nodeprobe `2f38ecf6e` binary is reused, not rebuilt or re-signed. Core's embedded capability, Runtime manifest, production corpora and Pi extension all have to agree.

## Build (arm64 macOS)

Use the [Corral Runtime 605538d9 Release](https://github.com/Florious95/corral-core/releases/tag/runtime-605538d9-eb28663d8). `prepare-runtime.py` assembles explicit verified inputs; it does not download or rebuild them. Keep the exact old release for rollback, not as a substitute for the pinned build.

```sh
WORK=$(mktemp -d /tmp/corral-runtime-inputs.XXXXXX)
TAG=runtime-605538d9-eb28663d8
git clone --filter=blob:none --sparse --depth=1 --branch "$TAG" \
  https://github.com/Florious95/corral-core.git "$WORK/core"
git -C "$WORK/core" sparse-checkout set server/internal/nodeprobe tools/nodeprobe/fixtures
git -C "$WORK/core" fetch --filter=blob:none --depth=1 origin \
  refs/tags/nodeprobe-2f38ecf6e:refs/tags/nodeprobe-2f38ecf6e
git -C "$WORK/core" rev-parse 'nodeprobe-2f38ecf6e^{commit}'
# A shallow native-main checkout does not include Windows-main history.
git fetch --filter=blob:none --depth=1 https://github.com/Florious95/corral-desktop.git \
  7cb91b05d5b894ca18fc0e14e7adfff05fe10a58
mkdir "$WORK/downloads"
gh release download "$TAG" --repo Florious95/corral-core --dir "$WORK/downloads"
(cd "$WORK/downloads" && shasum -a 256 -c SHA256SUMS)
python3 Scripts/prepare-runtime.py \
  --core-repository "$WORK/core" \
  --daemon "$WORK/downloads/agentmirrord-darwin-arm64" \
  --windows-repository "$PWD" \
  --nodeprobe "$WORK/downloads/nodeprobe-darwin-arm64" \
  --output "$WORK/assembled-Runtime"
python3 Scripts/verify-runtime.py "$WORK/assembled-Runtime"
tar -xzf "$WORK/downloads/Corral-Runtime-605538d9-darwin-arm64.tar.gz" -C "$WORK"
printf '%s  %s\n' 605538d9160493e80876713370e55c3b4dc429fa43aa78aafa6b7398264287f4 \
  "$WORK/Runtime/runtime-manifest.json" | shasum -a 256 -c -
python3 Scripts/verify-runtime.py "$WORK/Runtime"
```

This expects a clean Native source checkout and verified Git/Release objects. Use the source commit/tree and all checksums in `PROVENANCE.json`; do not use a global `nodeprobe` or substitute rebuilt bytes. Fresh preparation records the daemon input pathname in `core-build.txt`, so its manifest can differ even when all executable/resource bytes match. Only the downloaded archive has the exact published manifest. ARM64 packages rely on system tmux; do not bundle tmux or a non-system dylib closure. Python, Git and Go are assembly tools, not bundled dependencies.

**Distribution notices:** preserve the verified `Corral-Runtime-605538d9-ThirdPartyNotices.tar.gz` with any redistributed Runtime or App/DMG containing it, as material delivered with the binary. It covers the 43 linked Go modules, Go and Rust standard libraries and six Rust runtime crates. Keep it outside the exact content-addressed Runtime. Follow-up: embed the verified notices under `Contents/Resources/Acknowledgements` in future Desktop packaging; this source-pin update does not change packaging behavior.

`package-app.sh` without `CORRAL_NATIVE_RUNTIME_RESOURCES` remains the external-daemon development build. `package-dmg.sh` requires a complete verified runtime and sets `CorralSelfContainedRuntime`; missing resources cannot silently produce an App-only DMG. Root app signing deliberately omits `--deep`, which would change the accepted nodeprobe bytes. Developer ID/notarization is not implied by this ad-hoc development DMG.

## Startup and ownership

The App shows its native window, then performs installation/process work on a non-MainActor runtime actor. Resources are validated and atomically installed under the app's private Application Support `runtime/<manifest hash>` directory, so ejecting the DMG does not remove the service executable. Pi is installed at:

- `~/.pi/agent/extensions/nodeprobe-pi-activity.js`
- `~/.pi/agent/plugins/agentmirror-probe/index.js` (compatibility)

A user-domain launchd job owns the daemon, survives UI exit, and restarts unsuccessful exits. Normal installations listen on `:<port>` (all interfaces) so the LAN/Tailscale addresses advertised by `/pair/whoami` are reachable; the native client still connects over loopback. DEBUG acceptance explicitly selects loopback-only. Ownership receipts include the listener configuration, so upgrading an older owned loopback job applies the new policy even if daemon bytes are unchanged. Only a matching private ownership receipt and registered program may be upgraded/stopped. A listening externally managed9900 is reused, never killed/replaced. The daemon owns its durable state/token file; secrets are not launchd arguments. UTF-8 locale is explicit: launchd's C locale would turn tmux's inventory separators and Unicode into underscores, breaking nodeprobe.

Self-contained normal launch always chooses local discovery. Explicit developer endpoints retain their previous behavior. A private DEBUG bootstrap mode requires the existing validated acceptance directory and a non9900 loopback endpoint; home, discovery, activity, storage and launchd label are derived from that directory, never production paths.

## Pi contract (not a new protocol)

The official extension writes per-PID schema-v2 state and answers a Unix-socket nonce challenge. Nodeprobe verifies the live process/channel, Core joins tmux structural identity, and the native client receives normal listing/delta. This is not terminal ANSI registration over a new socket. Existing Pi processes that have not loaded the extension still need official reload or their next launch; installing a file cannot inject code into a running process. Bare Pi outside a discoverable tmux PTY is not magically made mirrorable.

## Tests and real-package acceptance

```sh
CORRAL_NATIVE_RUNTIME_RESOURCES="$WORK/Runtime" Scripts/package-app.sh
CORRAL_NATIVE_APP_BUNDLE="$PWD/.build/CorralNativeDev.app" \
CORRAL_TEST_RUNTIME_RESOURCES="$WORK/Runtime" \
swift test -Xswiftc -O --filter \
  'BundledRuntimeTests|RuntimeBundlePolicyTests|BundledRuntimeListenerTests|SidebarHoverFloatTests|Issue14TabFolderTrackingTests|MultiTabCoexistenceTests|NativeWorkspaceTests'
```

Use a newly built isolated bundle, never an installed App. Use system tmux and private HOME/state/token/port/socket, with a unique owned launchd label where needed. Do not replace `/Applications/CorralDev.app` or make requests to production port 9900 as part of validation. The Runtime-only cutover and Native source pin alignment do not themselves validate new desktop UI on the installed app.

`CORRAL_TEST_RUNTIME_RESOURCES=/path/to/verified-runtime swift test -Xswiftc -O --filter BundledRuntimeListenerTests` additionally verifies the actual Core on a private port: loopback sandbox, migration of the old receipt/job, HTTP200 on active physical IPv4 addresses, and idempotent reopen. It never touches production9900.

Negative checks include corrupt bytes, outer-manifest attempts to bless a Core-incompatible plugin, symlink escape and preservation of unrelated user extensions. A private existing listener is reused without creating a service job/token or changing that service's state directory. Missing-token authentication is not bypassed. Runtime samples and process identity receipts must remain separate from unit-test assertions.

## Boundaries

- Existing external daemons are not silently upgraded; their capability/version issues remain visible and require owner-authorized deployment.
- This does not install Pi/LLM provider credentials or launch arbitrary agents for the user; it discovers existing accessible tmux nodes and equips future/reloaded Pi with the official plugin.
- Physical OS input, Developer ID signing and notarization require their own authorized acceptance; do not label them green from these app-local checks.
