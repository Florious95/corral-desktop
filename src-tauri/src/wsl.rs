use serde::Serialize;
#[cfg(windows)]
use std::io::{Read, Write};
#[cfg(windows)]
use std::net::{SocketAddr, TcpStream};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use std::path::Path;

#[cfg(windows)]
use tauri::{path::BaseDirectory, Manager};

#[cfg(windows)]
const AGENTMIRRORD_RESOURCE: &str = "resources/agentmirrord-linux-amd64";
#[cfg(windows)]
const NODEPROBE_RESOURCE: &str = "resources/nodeprobe-linux-amd64";
#[cfg(any(windows, test))]
const NODEPROBE_SHA256: &str = "7af5fca2d1a04b359634335203d382b59ac1c2fcc6592f01ef14cab64622432c";
const AGENTMIRRORD_NAME: &str = "agentmirrord";
// Bump the resource revision even for same-semver runtime-only upgrades.
const AGENTMIRRORD_VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), "+wsl-16752321-v1");
#[cfg(windows)]
const SERVICE_READY_PORT: u16 = 9900;
#[cfg(any(windows, test))]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PROVIDERS_TSV: &str = include_str!("../resources/nodeprobe-providers.tsv");
const TITLES_TSV: &str = include_str!("../resources/nodeprobe-titles.tsv");
const PI_PROBE_SOURCE: &str = include_str!("../resources/nodeprobe-pi-activity.js");

// Every WSL operation may start a cold distribution. Keep all process and
// readiness waits off both the native event loop and the async executor.
async fn on_wsl_worker<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "wsl_task_failed".to_string())?
}

/// Snapshot of the WSL 2 environment used by the local Corral daemon.
#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub struct WslEnvironmentStatus {
    pub wsl_installed: bool,
    pub ubuntu_installed: bool,
    pub ubuntu_running: bool,
    pub tmux_installed: bool,
    pub service_installed: bool,
    pub service_running: bool,
    pub wsl_ip: Option<String>,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct UbuntuDistribution {
    name: String,
    running: bool,
}

#[cfg(any(windows, test))]
impl UbuntuDistribution {
    fn is_ubuntu(&self) -> bool {
        self.name.eq_ignore_ascii_case("ubuntu")
            || self.name.to_ascii_lowercase().starts_with("ubuntu-")
    }
}

/// Decode the output of `wsl.exe -l -v` without accepting arbitrary error text.
#[cfg(any(windows, test))]
fn decode_wsl_output(output: &[u8]) -> String {
    let nul_high_bytes = output.chunks_exact(2).filter(|pair| pair[1] == 0).count();
    let utf16le = output.starts_with(&[0xff, 0xfe])
        || (output.len() >= 4 && nul_high_bytes >= output.len() / 4);
    if utf16le {
        let offset = usize::from(output.starts_with(&[0xff, 0xfe])) * 2;
        let units: Vec<u16> = output[offset..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(output)
        .trim_start_matches('\u{feff}')
        .to_string()
}

/// Parse the strict `wsl.exe -l -v` table shape.
///
/// Every non-empty line after the header must be a three-column record, or a
/// four-column record with the leading default `*`. This deliberately rejects
/// warnings, error text, missing state/version columns, and WSL 1 records.
#[cfg(any(windows, test))]
fn parse_wsl_table(output: &[u8]) -> Option<Vec<UbuntuDistribution>> {
    let mut distributions = Vec::new();
    let mut saw_header = false;
    for line in decode_wsl_output(output).lines() {
        let fields: Vec<&str> = line
            .trim()
            .trim_start_matches('\u{feff}')
            .split_whitespace()
            .collect();
        if fields.is_empty() {
            continue;
        }
        if fields.len() == 3
            && fields[0] == "NAME"
            && fields[1] == "STATE"
            && fields[2] == "VERSION"
        {
            if saw_header {
                return None;
            }
            saw_header = true;
            continue;
        }
        if !saw_header {
            return None;
        }

        let (name, state, version) = match fields.as_slice() {
            ["*", name, state, version] => (*name, *state, *version),
            [name, state, version] => (*name, *state, *version),
            _ => return None,
        };
        if name.is_empty() || !matches!(state, "Running" | "Stopped") || version != "2" {
            return None;
        }
        distributions.push(UbuntuDistribution {
            name: name.to_string(),
            running: state == "Running",
        });
    }
    (saw_header && !distributions.is_empty()).then_some(distributions)
}

#[cfg(any(windows, test))]
fn find_ubuntu_distribution(output: &[u8]) -> Option<UbuntuDistribution> {
    parse_wsl_table(output)?
        .into_iter()
        .find(UbuntuDistribution::is_ubuntu)
}

#[cfg(any(windows, test))]
fn first_ip(output: &[u8]) -> Option<String> {
    String::from_utf8_lossy(output)
        .split_whitespace()
        .find_map(|candidate| candidate.parse::<std::net::IpAddr>().ok())
        .map(|ip| ip.to_string())
}

#[cfg(any(windows, test))]
fn hidden_command(program: &str) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(windows)]
fn run_wsl(args: &[&str]) -> Result<std::process::Output, String> {
    wsl_output(
        hidden_command("wsl.exe").args(args),
        std::time::Duration::from_secs(30),
    )
}

#[cfg(any(windows, test))]
type WslRunner<'a> = dyn FnMut(&[&str]) -> Result<std::process::Output, String> + 'a;

#[cfg(any(windows, test))]
fn wsl_output(
    command: &mut std::process::Command,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + timeout;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        // Callers use typed errors, never raw WSL stderr (which can contain credentials).
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "wsl_unavailable".to_string())?;
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout.read_to_end(&mut bytes).map(|_| bytes);
        let _ = send.send(result);
    });
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            result => {
                // Terminate and reap only the Windows launcher created by this call.
                let _ = child.kill();
                let _ = child.wait();
                return Err(if result.is_err() {
                    "wsl_wait_failed"
                } else {
                    "wsl_timeout"
                }.to_string());
            }
        }
    };
    let stdout = receive
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| "wsl_timeout".to_string())?
        .map_err(|_| "wsl_output_failed".to_string())?;
    Ok(std::process::Output {
        status,
        stdout,
        stderr: Vec::new(),
    })
}

#[cfg(windows)]
fn wsl_stdout(output: std::process::Output, failure: &str) -> Result<String, String> {
    if !output.status.success() {
        return Err(failure.to_string());
    }
    let value = String::from_utf8(output.stdout).map_err(|_| failure.to_string())?;
    let value = value.trim();
    (!value.is_empty() && !value.chars().any(char::is_control))
        .then(|| value.to_string())
        .ok_or_else(|| failure.to_string())
}

#[cfg(windows)]
fn resource_is_usable(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file() && metadata.len() > 0)
        .unwrap_or(false)
}

#[cfg(any(windows, test))]
fn install_script() -> String {
    format!(
        r#"set -eu
{WSL_SERVICE_OWNERSHIP}
owned=$(corral_owned_pids)
src="$1"
nodeprobe_src="$2"
dst="$HOME/.local/bin/{AGENTMIRRORD_NAME}"
nodeprobe_dst="$HOME/.local/bin/nodeprobe"
version_file="$dst.version"
providers="$HOME/tools/nodeprobe/fixtures/providers.tsv"
titles="$HOME/tools/nodeprobe/fixtures/titles.tsv"
extensions_dir="$HOME/.pi/agent/extensions"
extension="$extensions_dir/nodeprobe-pi-activity.js"
if test -x "$dst" \
    && test -f "$version_file" \
    && test "$(cat "$version_file")" = "{AGENTMIRRORD_VERSION}" \
    && test -x "$nodeprobe_dst" \
    && test "$(sha256sum "$nodeprobe_dst" | awk '{{print $1}}')" = "{NODEPROBE_SHA256}" \
    && test -s "$providers" \
    && test -s "$titles" \
    && test -s "$extension"; then
    exit 0
fi
# Reject a mismatched package before stopping any running service.
test "$(sha256sum "$src" | awk '{{print $1}}')" = "32e8ff57fad1f9e88c32c5e65ec4861c203cf545d5d30918fde0959cc57721aa"
test "$(sha256sum "$nodeprobe_src" | awk '{{print $1}}')" = "{NODEPROBE_SHA256}"
# Only stop foreground processes verified as Corral launches.
owned=$(corral_owned_pids)
for pid in $owned; do kill -TERM "$pid" 2>/dev/null || true; done
tries=0
while test -n "$owned"; do
    test "$tries" -lt 100
    tries=$((tries + 1))
    sleep 0.1
    owned=$(corral_owned_pids)
done
mkdir -p "$(dirname "$dst")" "$(dirname "$providers")" "$extensions_dir"
service_tmp="$dst.tmp.$$"
nodeprobe_tmp="$nodeprobe_dst.tmp.$$"
providers_tmp="$providers.tmp.$$"
titles_tmp="$titles.tmp.$$"
extension_tmp="$extension.tmp.$$"
version_tmp="$version_file.tmp.$$"
trap 'rm -f "$service_tmp" "$nodeprobe_tmp" "$providers_tmp" "$titles_tmp" "$extension_tmp" "$version_tmp"' EXIT
rm -f -- "$version_file"
install -m 0755 -- "$src" "$service_tmp"
mv -f -- "$service_tmp" "$dst"
install -m 0755 -- "$nodeprobe_src" "$nodeprobe_tmp"
mv -f -- "$nodeprobe_tmp" "$nodeprobe_dst"
umask 077
printf '%s' {providers} | tr -d '\r' > "$providers_tmp"
mv -f -- "$providers_tmp" "$providers"
printf '%s' {titles} | tr -d '\r' > "$titles_tmp"
mv -f -- "$titles_tmp" "$titles"
printf '%s' {probe_base64} | base64 -d > "$extension_tmp"
test -s "$extension_tmp"
chmod 0644 "$extension_tmp"
mv -f -- "$extension_tmp" "$extension"
test -x "$dst"
test -x "$nodeprobe_dst"
test -s "$providers"
test -s "$titles"
test -s "$extension"
# Publish the revision last so interrupted installs are retried on next launch.
printf '%s\n' "{AGENTMIRRORD_VERSION}" > "$version_tmp"
chmod 0600 "$version_tmp"
mv -f -- "$version_tmp" "$version_file"
"#,
        providers = shell_single_quote(PROVIDERS_TSV),
        titles = shell_single_quote(TITLES_TSV),
        probe_base64 = base64_encode(PI_PROBE_SOURCE.as_bytes()),
    )
}

#[cfg(any(windows, test))]
fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\r', "").replace('\'', "'\\''"))
}

#[cfg(any(windows, test))]
fn base64_encode(value: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(value.len().div_ceil(3) * 4);
    for chunk in value.chunks(3) {
        let first = chunk[0];
        let second = *chunk.get(1).unwrap_or(&0);
        let third = *chunk.get(2).unwrap_or(&0);
        output.push(ALPHABET[(first >> 2) as usize] as char);
        output.push(ALPHABET[((first & 0x03) << 4 | (second >> 4)) as usize] as char);
        output.push(if chunk.len() > 1 {
            ALPHABET[((second & 0x0f) << 2 | (third >> 6)) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            ALPHABET[(third & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    output
}

// Shared by the read-only check, the installer, and the launcher. Keep the
// numeric decisions on the Linux side so no unit, argv or token is printed.
#[cfg(any(windows, test))]
const WSL_SERVICE_OWNERSHIP: &str = r#"
corral_owned_pids() {
    unit=agentmirrord.service
    if command -v systemctl >/dev/null 2>&1; then
        for scope in --system --user; do
            load=$(systemctl "$scope" show --property=LoadState --value "$unit" 2>/dev/null || true)
            case "$load" in ''|not-found) ;; *) return 78 ;; esac
        done
    fi
    # A configured user unit may not have an accessible user manager.
    for dir in /etc/systemd/system /run/systemd/system /usr/local/lib/systemd/system /usr/lib/systemd/system /lib/systemd/system \
        /etc/systemd/user /usr/lib/systemd/user "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"; do
        if test -e "$dir/$unit" || test -L "$dir/$unit"; then return 78; fi
    done

    dst="$HOME/.local/bin/agentmirrord"
    pids=$(pgrep -x agentmirrord) || test "$?" -eq 1 || return 80
    for pid in $pids; do
        proc="/proc/$pid"
        # An arbitrary unit name also counts. user@UID.service is the session
        # manager's ancestor, not ownership of the daemon by a user unit.
        services=$(awk -F/ '{ for (i=1;i<=NF;i++) if ($i ~ /\.service$/ && $i !~ /^user@[0-9]+\.service$/) print $i }' "$proc/cgroup" 2>/dev/null) || {
            test ! -d "$proc" && continue
            return 80
        }
        if test -n "$services"; then return 78; fi
        exe=$(readlink "$proc/exe" 2>/dev/null) || {
            if test ! -d "$proc" || grep -q '^State:[[:space:]]*Z' "$proc/status" 2>/dev/null; then continue; fi
            return 80
        }
        if test "$exe" != "$dst"; then continue; fi
        test -O "$proc" || return 79
        # Recognize both the old foreground launcher and the current launch.
        # Inspect only the argument structure, never return the token argument.
        tr '\000' '\n' < "$proc/cmdline" 2>/dev/null | LC_ALL=C awk -v exe="$dst" -v state="$HOME/.config/corral" -v uploads="$HOME/Downloads/corral-uploads" '
            NR==1 { bin=($0==exe || $0=="agentmirrord") }
            NR==2 { listen=($0=="-listen") }
            NR==3 { localaddr=($0=="127.0.0.1:9900") }
            NR==4 { auth=($0=="-token") }
            NR==6 { stateflag=($0=="-state-dir") }
            NR==7 { statepath=($0==state) }
            NR==8 { uploadflag=($0=="-upload-dir") }
            NR==9 { uploadpath=($0==uploads) }
            END { exit !(bin && listen && localaddr && auth && (NR==5 || (NR==9 && stateflag && statepath && uploadflag && uploadpath))) }
        ' || {
            test "$(readlink "$proc/exe" 2>/dev/null || true)" != "$dst" && continue
            return 79
        }
        printf '%s\n' "$pid"
    done
}
"#;

#[cfg(any(windows, test))]
const OWNERSHIP_UNKNOWN: &str = "wsl_service_ownership_unknown";

#[cfg(any(windows, test))]
fn ownership_error(status: Option<i32>) -> Option<&'static str> {
    match status {
        Some(78) => Some("wsl_external_systemd_service"),
        Some(79) => Some("wsl_external_service"),
        Some(80) => Some(OWNERSHIP_UNKNOWN),
        _ => None,
    }
}

#[cfg(windows)]
fn install_wsl_service_windows(app: &tauri::AppHandle) -> Result<(), String> {
    const RESOURCE_UNAVAILABLE: &str = "wsl_service_resource_unavailable";
    let resource = app
        .path()
        .resolve(AGENTMIRRORD_RESOURCE, BaseDirectory::Resource)
        .map_err(|_| RESOURCE_UNAVAILABLE.to_string())?;
    let nodeprobe_resource = app
        .path()
        .resolve(NODEPROBE_RESOURCE, BaseDirectory::Resource)
        .map_err(|_| RESOURCE_UNAVAILABLE.to_string())?;
    if !resource_is_usable(&resource) {
        return Err(RESOURCE_UNAVAILABLE.to_string());
    }
    if !resource_is_usable(&nodeprobe_resource) {
        return Err(RESOURCE_UNAVAILABLE.to_string());
    }

    let list_output = run_wsl(&["-l", "-v"])?;
    if !list_output.status.success() {
        return Err("ubuntu_not_installed".to_string());
    }
    let ubuntu = find_ubuntu_distribution(&list_output.stdout)
        .ok_or_else(|| "ubuntu_not_installed".to_string())?;
    let windows_path = resource
        .to_str()
        .ok_or_else(|| RESOURCE_UNAVAILABLE.to_string())?;
    let linux_path_output = run_wsl(&["-d", &ubuntu.name, "-e", "wslpath", "-u", windows_path])?;
    let linux_path = wsl_stdout(linux_path_output, RESOURCE_UNAVAILABLE)?;
    if !linux_path.starts_with('/') || linux_path.contains("\n") {
        return Err(RESOURCE_UNAVAILABLE.to_string());
    }
    let nodeprobe_windows_path = nodeprobe_resource
        .to_str()
        .ok_or_else(|| RESOURCE_UNAVAILABLE.to_string())?;
    let nodeprobe_path_output = run_wsl(&[
        "-d",
        &ubuntu.name,
        "-e",
        "wslpath",
        "-u",
        nodeprobe_windows_path,
    ])?;
    let nodeprobe_linux_path =
        wsl_stdout(nodeprobe_path_output, RESOURCE_UNAVAILABLE)?;
    if !nodeprobe_linux_path.starts_with('/') || nodeprobe_linux_path.contains("\n") {
        return Err(RESOURCE_UNAVAILABLE.to_string());
    }

    let script = install_script();
    let output = run_wsl(&[
        "-d",
        &ubuntu.name,
        "-e",
        "sh",
        "-c",
        &script,
        "corral-wsl-install",
        &linux_path,
        &nodeprobe_linux_path,
    ])?;
    if !output.status.success() {
        return Err(ownership_error(output.status.code())
            .unwrap_or("wsl_service_install_failed").to_string());
    }

    let verify = bundled_service_check();
    if run_wsl(&["-d", &ubuntu.name, "-e", "sh", "-c", &verify])
        .is_ok_and(|output| output.status.success())
    {
        Ok(())
    } else {
        Err("wsl_service_install_verification_failed".to_string())
    }
}

#[cfg(any(windows, test))]
fn bundled_service_check() -> String {
    format!(
        r#"test -x "$HOME/.local/bin/{AGENTMIRRORD_NAME}" &&
test -x "$HOME/.local/bin/nodeprobe" &&
test "$(sha256sum "$HOME/.local/bin/nodeprobe" | awk '{{print $1}}')" = "{NODEPROBE_SHA256}" &&
test "$(cat "$HOME/.local/bin/{AGENTMIRRORD_NAME}.version" 2>/dev/null)" = "{AGENTMIRRORD_VERSION}" &&
test -s "$HOME/tools/nodeprobe/fixtures/providers.tsv" &&
test -s "$HOME/tools/nodeprobe/fixtures/titles.tsv" &&
test -s "$HOME/.pi/agent/extensions/nodeprobe-pi-activity.js""#
    )
}

#[cfg(any(windows, test))]
fn service_query(
    run: &mut WslRunner<'_>,
    distribution: &str,
    checks: &str,
) -> Result<std::process::Output, String> {
    let script = format!(
        r#"{WSL_SERVICE_OWNERSHIP}
owned=$(corral_owned_pids) || exit $?
running=0
installed=0
test -z "$owned" || running=1
if {verify}; then installed=1; fi
printf 'running=%s\ninstalled=%s\n' "$running" "$installed"
{checks}"#,
        verify = bundled_service_check()
    );
    let output = run(&["-d", distribution, "-e", "sh", "-c", &script])?;
    if let Some(error) = ownership_error(output.status.code()) {
        return Err(error.to_string());
    }
    Ok(output)
}

// Consume only the expected fields, in order. Never decode or log an entire
// response: the start query can end in arbitrary bytes from the token file.
#[cfg(any(windows, test))]
fn query_flag(bytes: &mut &[u8], key: &[u8]) -> Result<bool, String> {
    match bytes.strip_prefix(key) {
        Some([value @ (b'0' | b'1'), b'\n', rest @ ..]) => {
            *bytes = rest;
            Ok(*value == b'1')
        }
        _ => Err(OWNERSHIP_UNKNOWN.to_string()),
    }
}

#[cfg(any(windows, test))]
fn normalize_service_token(output: &[u8]) -> Result<String, String> {
    let token = std::str::from_utf8(output)
        .map_err(|_| "token_file_invalid".to_string())?
        .trim();
    if token.is_empty()
        || token.len() > 256
        || token
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err("token_file_invalid".to_string());
    }
    Ok(token.to_string())
}

#[cfg(any(windows, test))]
fn check_windows_environment(run: &mut WslRunner<'_>) -> Result<WslEnvironmentStatus, String> {
    let list_output = match run(&["-l", "-v"]) {
        Ok(output) if output.status.success() => output,
        Ok(_) | Err(_) => return Ok(WslEnvironmentStatus::default()),
    };
    let Some(distributions) = parse_wsl_table(&list_output.stdout) else {
        return Ok(WslEnvironmentStatus::default());
    };
    let Some(ubuntu) = distributions
        .into_iter()
        .find(UbuntuDistribution::is_ubuntu)
    else {
        return Ok(WslEnvironmentStatus {
            wsl_installed: true,
            ..WslEnvironmentStatus::default()
        });
    };

    let output = service_query(
        run,
        &ubuntu.name,
        r#"tmux=0
which tmux >/dev/null && tmux=1
printf 'tmux=%s\nip=%s\n' "$tmux" "$(hostname -I)""#,
    )?;
    if !output.status.success() {
        return Err(OWNERSHIP_UNKNOWN.to_string());
    }
    let mut fields = output.stdout.as_slice();
    let service_running = query_flag(&mut fields, b"running=")?;
    let service_installed = query_flag(&mut fields, b"installed=")?;
    let tmux_installed = query_flag(&mut fields, b"tmux=")?;
    let addresses = fields
        .strip_prefix(b"ip=")
        .and_then(|ip| ip.strip_suffix(b"\n"))
        .filter(|ip| !ip.contains(&b'\n'))
        .ok_or(OWNERSHIP_UNKNOWN)?;

    Ok(WslEnvironmentStatus {
        wsl_installed: true,
        ubuntu_installed: true,
        ubuntu_running: ubuntu.running,
        tmux_installed,
        service_installed,
        service_running,
        wsl_ip: first_ip(addresses),
    })
}

/// Install the bundled Linux daemon and its provider table into the Ubuntu home.
#[tauri::command]
pub async fn install_wsl_service(app: tauri::AppHandle) -> Result<(), String> {
    on_wsl_worker(move || install_wsl_service_blocking(app)).await
}

fn install_wsl_service_blocking(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        return install_wsl_service_windows(&app);
    }

    #[cfg(not(windows))]
    {
        let _ = app;
        Err("unsupported_platform: WSL2 is available on Windows only".to_string())
    }
}

/// Return the local WSL 2/Ubuntu/tmux/agentmirrord state.
#[tauri::command]
pub async fn check_wsl_environment() -> Result<WslEnvironmentStatus, String> {
    on_wsl_worker(check_wsl_environment_blocking).await
}

fn check_wsl_environment_blocking() -> Result<WslEnvironmentStatus, String> {
    #[cfg(windows)]
    {
        return check_windows_environment(&mut run_wsl);
    }

    #[cfg(not(windows))]
    {
        // Keep the command available in non-Windows builds so the frontend can
        // use one invoke path across desktop targets.
        Ok(WslEnvironmentStatus::default())
    }
}

/// Read the managed Corral token from the same WSL user that starts the daemon.
#[tauri::command]
pub async fn get_wsl_pairing_token() -> Result<String, String> {
    on_wsl_worker(read_pairing_token).await
}

fn read_pairing_token() -> Result<String, String> {
    #[cfg(windows)]
    {
        read_windows_pairing_token(&mut run_wsl)
    }
    #[cfg(not(windows))]
    {
        Err("unsupported_platform: WSL2 is available on Windows only".to_string())
    }
}

#[cfg(any(windows, test))]
fn read_windows_pairing_token(run: &mut WslRunner<'_>) -> Result<String, String> {
    let output = run(&["-l", "-v"]).map_err(|_| "wsl_unavailable".to_string())?;
    let ubuntu = find_ubuntu_distribution(&output.stdout)
        .filter(|_| output.status.success())
        .ok_or("ubuntu_not_installed")?;
    if !ubuntu.running {
        return Err("ubuntu_not_running".to_string());
    }
    read_wsl_service_token(run, &ubuntu.name)?.ok_or_else(|| "token_file_not_found".to_string())
}

#[cfg(any(windows, test))]
fn service_binary(command: Option<&str>) -> Option<&'static str> {
    (command.unwrap_or(AGENTMIRRORD_NAME) == AGENTMIRRORD_NAME).then_some(AGENTMIRRORD_NAME)
}

#[cfg(any(windows, test))]
fn generate_service_token() -> Result<String, String> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "token_generation_failed".to_string())?;
    let mut token = String::with_capacity(26);
    let mut buffer = 0_u16;
    let mut bits = 0_u8;
    for byte in bytes {
        buffer = (buffer << 8) | u16::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            token.push(ALPHABET[((buffer >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        token.push(ALPHABET[((buffer << (5 - bits)) & 31) as usize] as char);
    }
    Ok(token)
}

#[cfg(any(windows, test))]
const SERVICE_START_SCRIPT: &str = r#"set -e
export NODEPROBE_FIXTURES="$HOME/tools/nodeprobe/fixtures/titles.tsv" NODEPROBE_PROVIDERS="$HOME/tools/nodeprobe/fixtures/providers.tsv" AGENTMIRROR_NODEPROBE_PI_EXTENSION="$HOME/.pi/agent/extensions/nodeprobe-pi-activity.js"
test -s "$NODEPROBE_FIXTURES"
test -s "$NODEPROBE_PROVIDERS"
test -s "$AGENTMIRROR_NODEPROBE_PI_EXTENSION"
export AGENTMIRROR_NODEPROBE_BIN="$HOME/.local/bin/nodeprobe"
exec env -u AGENTMIRROR_TOKEN /usr/bin/setsid --wait "$HOME/.local/bin/agentmirrord" -listen 127.0.0.1:9900 -token "$2" -state-dir "$HOME/.config/corral" -upload-dir "$HOME/Downloads/corral-uploads"
"#;

#[cfg(any(windows, test))]
fn service_start_args<'a>(distribution: &'a str, service: &'a str, token: &'a str) -> [&'a str; 9] {
    [
        "-d",
        distribution,
        "-e",
        "sh",
        "-lc",
        SERVICE_START_SCRIPT,
        "--",
        service,
        token,
    ]
}

#[cfg(any(windows, test))]
const TOKEN_PATH_GUARD: &str = include_str!("wsl-token-path.sh");
#[cfg(any(windows, test))]
const TOKEN_REPAIR_SCRIPT: &str = include_str!("wsl-token-repair.py");

#[cfg(any(windows, test))]
const TOKEN_READ_SCRIPT: &str = r#"set -eu
corral_token_path
test -e "$path" || exit 81
head -c 257 -- "$path"
"#;

#[cfg(any(windows, test))]
const TOKEN_WRITE_SCRIPT: &str = r#"set -eu
corral_token_path
test ! -e "$path" || exit 86
umask 077
mkdir -p -- "$dir"
corral_token_path
tmp=$(mktemp "$dir/.token.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
printf '%s\n' "$1" > "$tmp"
chmod 600 -- "$tmp"
# Publish only if absent. A concurrent successful writer wins without rotation.
if ! ln -T -- "$tmp" "$path"; then
    test ! -e "$path" || exit 86
    exit 1
fi
"#;

#[cfg(any(windows, test))]
fn token_command(
    run: &mut WslRunner<'_>,
    distribution: &str,
    body: &str,
    args: &[&str],
) -> Result<std::process::Output, String> {
    let script = format!("{TOKEN_PATH_GUARD}\n{body}");
    let mut command = vec!["-d", distribution, "-e", "sh", "-c", &script, "corral-wsl-token"];
    command.extend_from_slice(args);
    run(&command)
}

#[cfg(any(windows, test))]
fn token_path_error(status: Option<i32>, otherwise: &str) -> String {
    match status {
        Some(82) => "token_ownership_repair_required",
        Some(83) => "token_file_unsafe",
        Some(84) => "token_file_permission_denied",
        _ => otherwise,
    }.to_string()
}

#[cfg(any(windows, test))]
fn token_result(status: Option<i32>, bytes: &[u8]) -> Result<Option<String>, String> {
    match status {
        Some(0) => normalize_service_token(bytes).map(Some),
        Some(81) => Ok(None),
        code => Err(token_path_error(code, "token_file_unavailable")),
    }
}

#[cfg(any(windows, test))]
fn read_wsl_service_token(
    run: &mut WslRunner<'_>,
    distribution: &str,
) -> Result<Option<String>, String> {
    let output = token_command(run, distribution, TOKEN_READ_SCRIPT, &[])?;
    token_result(output.status.code(), &output.stdout)
}

#[cfg(any(windows, test))]
fn write_wsl_service_token(
    run: &mut WslRunner<'_>,
    distribution: &str,
    token: &str,
) -> Result<(), String> {
    let output = token_command(run, distribution, TOKEN_WRITE_SCRIPT, &[token])?;
    match output.status.code() {
        Some(0 | 86) => Ok(()),
        code => Err(token_path_error(code, "token_file_write_failed")),
    }
}

#[cfg(any(windows, test))]
fn repair_wsl_token_ownership(run: &mut WslRunner<'_>, distribution: &str) -> Result<(), String> {
    const REPAIR_FAILED: &str = "token_ownership_repair_failed";
    if !run(&["-d", distribution, "-e", "/usr/bin/test", "-x", "/usr/bin/python3"])?.status.success() {
        return Err("token_repair_python_unavailable".to_string());
    }
    let output = run(&["-d", distribution, "-e", "sh", "-c", r#"printf '%s\n' "$(id -u)" "$(id -g)" "$HOME""#])?;
    let identity = std::str::from_utf8(&output.stdout).map_err(|_| REPAIR_FAILED.to_string())?;
    let fields: Vec<_> = identity.lines().collect();
    let [uid, gid, home] = fields.as_slice() else { return Err(REPAIR_FAILED.to_string()); };
    if !output.status.success() || !uid.parse::<u32>().is_ok_and(|uid| uid > 0)
        || gid.parse::<u32>().is_err() || !home.starts_with('/') || home.chars().any(char::is_control) {
        return Err("token_file_unsafe".to_string());
    }
    // No login shell or user code under root. The helper independently checks
    // the passwd home and chowns only pinned, verified Corral inodes.
    let repaired = run(&[
        "-d", distribution, "-u", "root", "-e", "/usr/bin/python3", "-I", "-S", "-c",
        TOKEN_REPAIR_SCRIPT, uid, gid, home,
    ])?;
    if repaired.status.success() {
        Ok(())
    } else {
        Err(token_path_error(repaired.status.code(), REPAIR_FAILED))
    }
}

#[cfg(any(windows, test))]
fn ensure_wsl_service_token(
    run: &mut WslRunner<'_>,
    distribution: &str,
    managed_running: bool,
    mut existing: Result<Option<String>, String>,
) -> Result<String, String> {
    if matches!(&existing, Err(error) if error == "token_ownership_repair_required") {
        repair_wsl_token_ownership(run, distribution)?;
        existing = read_wsl_service_token(run, distribution);
    }
    if let Some(token) = existing? {
        return Ok(token);
    }
    if managed_running {
        // A live daemon still holds its original token, not a newly written one.
        return Err("token_file_not_found".to_string());
    }
    write_wsl_service_token(run, distribution, &generate_service_token()?)?;
    read_wsl_service_token(run, distribution)?.ok_or_else(|| "token_file_write_failed".to_string())
}

#[cfg(windows)]
fn service_process_ready(distribution: &str) -> Result<bool, String> {
    let script = format!("{WSL_SERVICE_OWNERSHIP}\ncorral_owned_pids");
    let output = run_wsl(&["-d", distribution, "-e", "sh", "-c", &script])?;
    if !output.status.success() {
        return Err(ownership_error(output.status.code())
            .unwrap_or(OWNERSHIP_UNKNOWN).to_string());
    }
    Ok(!output.stdout.is_empty())
}

#[cfg(windows)]
fn service_loopback_ready_in_wsl(distribution: &str) -> bool {
    // Ubuntu ships Bash and timeout. No curl dependency, no credential and no
    // response body: this distinguishes a running daemon from a broken route.
    let script = r#"exec 3<>/dev/tcp/127.0.0.1/9900 || exit 1
printf 'GET /pair/whoami HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' >&3
IFS= read -r status <&3 || exit 1
case "$status" in 'HTTP/1.1 200 '*|'HTTP/1.0 200 '*) exit 0 ;; *) exit 1 ;; esac"#;
    run_wsl(&["-d", distribution, "-e", "timeout", "2", "bash", "-c", script])
        .map(|output| output.status.success())
        .unwrap_or(false)
}

#[cfg(any(windows, test))]
fn http_status_code(response: &[u8]) -> Option<u16> {
    let line = response
        .split(|byte| *byte == b'\r' || *byte == b'\n')
        .next()?;
    let mut fields = line.split(|byte| *byte == b' ' || *byte == b'\t');
    let version = fields.next()?;
    let status = fields.next()?;
    if !matches!(version, b"HTTP/1.0" | b"HTTP/1.1")
        || status.len() != 3
        || !status.iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    std::str::from_utf8(status).ok()?.parse().ok()
}

#[cfg(windows)]
fn service_http_status() -> Option<u16> {
    let address = SocketAddr::from(([127, 0, 0, 1], SERVICE_READY_PORT));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, std::time::Duration::from_millis(40))
    else {
        return None;
    };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(40)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(40)));
    if stream
        .write_all(b"GET /pair/whoami HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return None;
    }
    let mut response = [0_u8; 512];
    let Ok(read) = stream.read(&mut response) else {
        return None;
    };
    http_status_code(&response[..read])
}

#[cfg(any(windows, test))]
fn wait_for_service_ready(
    mut status: impl FnMut() -> Option<u16>,
    mut launcher_running: impl FnMut() -> Result<bool, String>,
    timeout: std::time::Duration,
) -> Result<(), String> {
    // Probe the real public endpoint immediately, then every 25ms. A process
    // being present is not readiness; the first successful HTTP response is.
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if !launcher_running()? {
            return Err("service_start_failed: launcher exited before readiness".to_string());
        }
        match status() {
            Some(502) => return Err("service_port_occupied_502".to_string()),
            Some(200) => return Ok(()),
            _ => std::thread::sleep(std::time::Duration::from_millis(25)),
        }
    }
    Err("service_start_failed".to_string())
}

#[cfg(windows)]
fn verify_service_token(distribution: &str, expected: &str) -> Result<(), String> {
    if read_wsl_service_token(&mut run_wsl, distribution)?.as_deref() == Some(expected) {
        Ok(())
    } else {
        Err("service_token_not_ready".to_string())
    }
}

#[cfg(any(windows, test))]
struct PendingServiceStart {
    ubuntu: UbuntuDistribution,
    service: &'static str,
    managed_running: bool,
    token: String,
}

#[cfg(any(windows, test))]
fn prepare_wsl_service(
    run: &mut WslRunner<'_>,
    service_cmd: Option<&str>,
    http_status: impl FnOnce() -> Option<u16>,
) -> Result<Option<PendingServiceStart>, String> {
    let service = service_binary(service_cmd).ok_or("unsupported_service_command")?;
    let ubuntu = run(&["-l", "-v"])
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| find_ubuntu_distribution(&output.stdout))
        .ok_or("ubuntu_not_installed")?;

    // The token reader runs last. Its exit code and all remaining bytes belong
    // to that read, even if a malformed token contains newlines or field names.
    let checks = format!(
        r#"test "$installed" = 1 || exit 0
printf 'token='
{TOKEN_PATH_GUARD}
{TOKEN_READ_SCRIPT}"#
    );
    let output = service_query(run, &ubuntu.name, &checks)?;
    let mut fields = output.stdout.as_slice();
    let managed_running = query_flag(&mut fields, b"running=")?;
    if !query_flag(&mut fields, b"installed=")? {
        return Err("wsl_service_not_installed".to_string());
    }
    let status = http_status();
    match status {
        Some(502) => return Err("service_port_occupied_502".to_string()),
        Some(_) if !managed_running => return Err("service_port_occupied".to_string()),
        _ => {}
    }
    let bytes = fields.strip_prefix(b"token=").ok_or(OWNERSHIP_UNKNOWN)?;
    let existing = token_result(output.status.code(), bytes);
    let token = ensure_wsl_service_token(run, &ubuntu.name, managed_running, existing)?;
    if status == Some(200) {
        return Ok(None);
    }
    Ok(Some(PendingServiceStart {
        ubuntu,
        service,
        managed_running,
        token,
    }))
}

/// Start a whitelisted session service in the Ubuntu WSL distribution.
///
/// WSL can assign a controlling TTY even with null stdio. Start a new Linux
/// session so Pi's shell probes do not inherit that TTY. Keep wsl.exe alive
/// with --wait even when setsid must fork: WSL can tear down orphaned jobs.
/// The login shell loads the user's PATH so binaries installed under
/// `~/.local/bin` are resolvable; service and token stay positional arguments.
#[tauri::command]
pub async fn start_wsl_service(app: tauri::AppHandle, service_cmd: Option<String>) -> Result<(), String> {
    on_wsl_worker(move || start_wsl_service_blocking(app, service_cmd)).await
}

fn start_wsl_service_blocking(app: tauri::AppHandle, service_cmd: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        let _ = app;
        let Some(PendingServiceStart {
            ubuntu,
            service,
            managed_running,
            token,
        }) = prepare_wsl_service(&mut run_wsl, service_cmd.as_deref(), service_http_status)?
        else {
            return Ok(());
        };

        // Reuse the managed process while it is coming up.
        let mut launcher = None;
        if !managed_running {
            // DETACHED_PROCESS would make Windows ignore CREATE_NO_WINDOW.
            let child = hidden_command("wsl.exe")
                .args(service_start_args(&ubuntu.name, service, &token))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|error| format!("wsl_service_start_failed: {error}"))?;
            launcher = Some(child);
        }

        let ready = wait_for_service_ready(
            service_http_status,
            || match launcher.as_mut() {
                Some(child) => child.try_wait()
                    .map(|exit| exit.is_none())
                    .map_err(|_| "wsl_service_wait_failed".to_string()),
                None => Ok(true), // An existing daemon is not owned by this launch.
            },
            std::time::Duration::from_secs(10),
        );
        if let Err(error) = ready {
            if error == "service_start_failed"
                && service_process_ready(&ubuntu.name)?
                && service_loopback_ready_in_wsl(&ubuntu.name)
            {
                return Err("wsl_service_windows_unreachable".to_string());
            }
            return Err(error);
        }
        // Ensure the token file is visible before returning so the frontend
        // can authenticate without a race.
        verify_service_token(&ubuntu.name, &token)
    }

    #[cfg(not(windows))]
    {
        let _ = (app, service_cmd);
        Err("unsupported_platform: WSL2 is available on Windows only".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        find_ubuntu_distribution, first_ip, generate_service_token, hidden_command,
        http_status_code, install_script, normalize_service_token,
        parse_wsl_table, service_binary,
        service_start_args, WslEnvironmentStatus, CREATE_NO_WINDOW, NODEPROBE_SHA256,
        PI_PROBE_SOURCE, SERVICE_START_SCRIPT, TITLES_TSV, TOKEN_PATH_GUARD, TOKEN_READ_SCRIPT,
        TOKEN_WRITE_SCRIPT,
    };

    const UBUNTU: &[u8] = b"NAME STATE VERSION\nUbuntu Running 2\n";

    fn replies<const N: usize>(
        outputs: [(i32, &[u8]); N],
    ) -> impl FnMut(&[&str]) -> Result<std::process::Output, String> + '_ {
        let mut outputs = outputs.into_iter();
        move |_| {
            let (code, bytes) = outputs.next().expect("unexpected WSL launch");
            #[cfg(unix)]
            let status = std::os::unix::process::ExitStatusExt::from_raw(code << 8);
            #[cfg(windows)]
            let status = std::os::windows::process::ExitStatusExt::from_raw(code as u32);
            Ok(std::process::Output {
                status,
                stdout: bytes.to_vec(),
                stderr: Vec::new(),
            })
        }
    }

    #[test]
    fn warm_start_uses_one_list_and_one_query_per_command() {
        let mut respond = replies([
            (0, UBUNTU),
            (0, b"running=1\ninstalled=1\ntmux=1\nip=bad 10.0.0.2 ::1\n"),
            (0, UBUNTU),
            (0, b"running=1\ninstalled=1\ntoken=ABC\n"),
            (0, UBUNTU),
            (0, b"ABC\n"),
        ]);
        let mut launches = Vec::new();
        let mut run = |args: &[&str]| {
            launches.push(match args {
                ["-l", "-v"] => "list",
                ["-d", "Ubuntu", "-e", "sh", "-c", _, ..] => "query",
                _ => panic!("unexpected WSL arguments"),
            });
            respond(args)
        };
        let snapshot = super::check_windows_environment(&mut run).unwrap();
        assert!(snapshot.ubuntu_running && snapshot.service_running && snapshot.service_installed);
        assert!(snapshot.tmux_installed);
        assert_eq!(snapshot.wsl_ip.as_deref(), Some("10.0.0.2"));
        assert!(super::prepare_wsl_service(&mut run, None, || Some(200))
            .unwrap()
            .is_none());
        assert_eq!(super::read_windows_pairing_token(&mut run).unwrap(), "ABC");
        assert_eq!(launches, ["list", "query", "list", "query", "list", "query"]);
    }

    #[test]
    fn list_failures_keep_command_specific_results_but_query_timeouts_propagate() {
        let mut timeout = |_: &[&str]| Err("wsl_timeout".to_string());
        assert_eq!(
            super::check_windows_environment(&mut timeout).unwrap(),
            WslEnvironmentStatus::default()
        );
        let start = super::prepare_wsl_service(&mut timeout, None, || panic!("early probe"));
        assert_eq!(start.err().as_deref(), Some("ubuntu_not_installed"));
        assert_eq!(
            super::read_windows_pairing_token(&mut timeout).unwrap_err(),
            "wsl_unavailable"
        );
        let mut run = |args: &[&str]| {
            if args == ["-l", "-v"] {
                replies([(0, UBUNTU)])(args)
            } else {
                Err("wsl_timeout".to_string())
            }
        };
        assert_eq!(
            super::check_windows_environment(&mut run).unwrap_err(),
            "wsl_timeout"
        );
        let start = super::prepare_wsl_service(&mut run, None, || panic!("early probe"));
        assert_eq!(start.err().as_deref(), Some("wsl_timeout"));
        assert_eq!(
            super::read_windows_pairing_token(&mut run).unwrap_err(),
            "wsl_timeout"
        );
    }

    #[test]
    fn snapshot_rejects_incomplete_duplicate_unknown_and_failed_queries() {
        let complete = b"running=0\ninstalled=0\ntmux=1\nip=\n";
        for (code, bytes) in [
            (0, &complete[..complete.len() - 1]),
            (0, b"running=0\ninstalled=0\nip=\n"),
            (0, b"running=1\nrunning=0\ninstalled=0\ntmux=1\nip=\n"),
            (0, b"running=0\ninstalled=0\ntmux=1\nip=\nextra=1\n"),
            (0, b"running=2\ninstalled=0\ntmux=1\nip=\n"),
            (1, complete),
        ] {
            let mut run = replies([(0, UBUNTU), (code, bytes)]);
            assert_eq!(
                super::check_windows_environment(&mut run).unwrap_err(),
                super::OWNERSHIP_UNKNOWN
            );
        }
        let mut run = replies([(0, b"NAME STATE VERSION\nUbuntu Stopped 2\n"), (0, complete)]);
        let snapshot = super::check_windows_environment(&mut run).unwrap();
        assert!(snapshot.ubuntu_installed && snapshot.tmux_installed);
        assert!(!snapshot.ubuntu_running && !snapshot.service_installed && !snapshot.service_running);
        assert!(snapshot.wsl_ip.is_none());

        let mut run = replies([(0, UBUNTU), (0, b"running=1\ninstalled=1\ntmux=0\nip=::1\n")]);
        let snapshot = super::check_windows_environment(&mut run).unwrap();
        assert!(snapshot.ubuntu_running && snapshot.service_installed && snapshot.service_running);
        assert!(!snapshot.tmux_installed);
        assert_eq!(snapshot.wsl_ip.as_deref(), Some("::1"));
    }

    #[test]
    fn start_refuses_ownership_and_installation_before_probing_or_handling_tokens() {
        for (code, reason) in [
            (78, "wsl_external_systemd_service"),
            (79, "wsl_external_service"),
            (80, "wsl_service_ownership_unknown"),
            (1, "wsl_service_ownership_unknown"),
        ] {
            let mut run = replies([(0, UBUNTU), (code, b"token=unsafe")]);
            let start = super::prepare_wsl_service(&mut run, None, || panic!("early probe"));
            assert_eq!(start.err().as_deref(), Some(reason));
            let mut run = replies([(0, UBUNTU), (code, b"")]);
            assert_eq!(super::check_windows_environment(&mut run).unwrap_err(), reason);
        }
        let mut run = replies([(0, UBUNTU), (0, b"running=0\ninstalled=0\n")]);
        let start = super::prepare_wsl_service(&mut run, None, || panic!("early probe"));
        assert_eq!(start.err().as_deref(), Some("wsl_service_not_installed"));
    }

    #[test]
    fn port_refusals_precede_token_errors_and_token_bytes_cannot_set_flags() {
        let managed = b"running=1\ninstalled=1\ntoken=".as_slice();
        for (code, bytes, status, reason) in [
            (81, managed, 502, "service_port_occupied_502"),
            (82, managed, 502, "service_port_occupied_502"),
            (
                83,
                b"running=0\ninstalled=1\ntoken=",
                200,
                "service_port_occupied",
            ),
            (81, managed, 200, "token_file_not_found"),
            (83, managed, 200, "token_file_unsafe"),
            (84, managed, 200, "token_file_permission_denied"),
            (1, managed, 200, "token_file_unavailable"),
            (
                0,
                b"running=1\ninstalled=1\ntoken=\xff",
                200,
                "token_file_invalid",
            ),
            (
                0,
                b"running=1\ninstalled=1\ntoken=ABC\nrunning=0\n",
                200,
                "token_file_invalid",
            ),
        ] {
            let mut run = replies([(0, UBUNTU), (code, bytes)]);
            let start = super::prepare_wsl_service(&mut run, None, || Some(status));
            assert_eq!(start.err().as_deref(), Some(reason));
        }
    }

    #[test]
    fn token_writes_and_repairs_are_separate_and_reread_the_winning_file() {
        let mut run = replies([
            (0, UBUNTU),
            (81, b"running=0\ninstalled=1\ntoken="),
            (86, b""),
            (0, b"CONCURRENT"),
        ]);
        let pending = super::prepare_wsl_service(&mut run, None, || None)
            .unwrap()
            .unwrap();
        assert_eq!(pending.ubuntu.name, "Ubuntu");
        assert_eq!(pending.service, "agentmirrord");
        assert!(!pending.managed_running);
        assert_eq!(pending.token, "CONCURRENT");
        let mut run = replies([
            (0, UBUNTU),
            (82, b"running=1\ninstalled=1\ntoken="),
            (0, b""),
            (0, b"1000\n1000\n/home/default\n"),
            (0, b""),
            (0, b"REPAIRED"),
        ]);
        let pending = super::prepare_wsl_service(&mut run, None, || None)
            .unwrap()
            .unwrap();
        assert!(pending.managed_running);
        assert_eq!(pending.token, "REPAIRED");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn merged_shell_queries_use_the_guarded_token_only_after_installation() {
        use std::fs;
        use std::os::unix::fs::{symlink, PermissionsExt};

        let home = tempfile::tempdir().unwrap();
        let write = |name: &str, contents: &str, mode| {
            let path = home.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, contents).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        };
        write(".local/bin/agentmirrord", "service", 0o755);
        write(".local/bin/nodeprobe", "probe", 0o755);
        write("tools/nodeprobe/fixtures/providers.tsv", "provider", 0o600);
        write("tools/nodeprobe/fixtures/titles.tsv", "title", 0o600);
        write(
            ".pi/agent/extensions/nodeprobe-pi-activity.js",
            "extension",
            0o644,
        );
        write(".config/corral/token", "ABC\n", 0o600);

        // Replace the Linux tools, keeping the actual shell, file guards,
        // reads and exit statuses in the path exercised by the commands.
        let mut run = |args: &[&str]| {
            if args == ["-l", "-v"] {
                return replies([(0, UBUNTU)])(args);
            }
            let ["-d", "Ubuntu", "-e", "sh", "-c", script, ..] = args else {
                panic!("unexpected WSL command");
            };
            let script = format!(
                r#"systemctl() {{ echo not-found; }}
pgrep() {{ return 1; }}
sha256sum() {{ echo {NODEPROBE_SHA256}; }}
which() {{ return 1; }}
hostname() {{ echo '10.0.0.1 ::1'; }}
{script}"#
            );
            super::wsl_output(
                hidden_command("sh")
                    .env_clear()
                    .env("HOME", home.path())
                    .args(["-c", &script]),
                std::time::Duration::from_secs(2),
            )
        };
        let start = super::prepare_wsl_service(&mut run, None, || panic!("early probe"));
        assert_eq!(start.err().as_deref(), Some("wsl_service_not_installed"));
        write(
            ".local/bin/agentmirrord.version",
            super::AGENTMIRRORD_VERSION,
            0o600,
        );
        let snapshot = super::check_windows_environment(&mut run).unwrap();
        assert!(snapshot.service_installed && !snapshot.service_running && !snapshot.tmux_installed);
        assert_eq!(snapshot.wsl_ip.as_deref(), Some("10.0.0.1"));
        let start = super::prepare_wsl_service(&mut run, None, || None)
            .unwrap()
            .unwrap();
        assert_eq!(start.token, "ABC");
        let token = home.path().join(".config/corral/token");
        fs::remove_file(&token).unwrap();
        assert_eq!(
            super::read_windows_pairing_token(&mut run).unwrap_err(),
            "token_file_not_found"
        );
        symlink(home.path().join(".local/bin/nodeprobe"), token).unwrap();
        let start = super::prepare_wsl_service(&mut run, None, || None);
        assert_eq!(start.err().as_deref(), Some("token_file_unsafe"));
    }

    #[test]
    fn blocking_wsl_work_yields_to_the_caller_until_completion() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};
        let (release, wait) = std::sync::mpsc::channel();
        let mut future = Box::pin(super::on_wsl_worker(move || {
            wait.recv_timeout(std::time::Duration::from_secs(2))
                .map_err(|_| "test_release_timeout".to_string())?;
            Ok(42)
        }));
        let mut context = Context::from_waker(Waker::noop());
        // A blocking implementation would never return from this poll.
        assert!(matches!(future.as_mut().poll(&mut context), Poll::Pending));
        release.send(()).unwrap();
        assert_eq!(tauri::async_runtime::block_on(future), Ok(42));
    }

    #[test]
    fn readiness_fails_immediately_when_launcher_exits() {
        let result = super::wait_for_service_ready(
            || panic!("do not probe a launcher that already exited"),
            || Ok(false),
            std::time::Duration::from_secs(10),
        );
        assert_eq!(result, Err("service_start_failed: launcher exited before readiness".into()));
    }

    #[test]
    fn readiness_requires_http_and_preserves_failure_and_deadline() {
        let timeout = std::time::Duration::from_secs(1);
        let mut replies = [None, Some(200)].into_iter();
        assert_eq!(super::wait_for_service_ready(|| replies.next().flatten(), || Ok(true), timeout), Ok(()));
        assert_eq!(super::wait_for_service_ready(|| Some(502), || Ok(true), timeout), Err("service_port_occupied_502".into()));
        assert_eq!(super::wait_for_service_ready(|| None, || Ok(true), std::time::Duration::ZERO), Err("service_start_failed".into()));
    }

    #[test]
    #[cfg(unix)]
    fn wsl_output_drains_pipes_and_preserves_exit_status() {
        let output = super::wsl_output(
            hidden_command("sh").args(["-c", "head -c 131072 /dev/zero; exit 7"]),
            std::time::Duration::from_secs(2),
        ).unwrap();
        assert_eq!(output.stdout.len(), 131072);
        assert_eq!(output.status.code(), Some(7));
    }

    #[test]
    #[cfg(unix)]
    fn wsl_output_times_out_a_stuck_launcher() {
        let started = std::time::Instant::now();
        let result = super::wsl_output(
            hidden_command("sh").args(["-c", "exec sleep 5"]),
            std::time::Duration::from_millis(50),
        );
        assert_eq!(result.unwrap_err(), "wsl_timeout");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn ownership_exit_codes_preserve_the_external_service_diagnosis() {
        assert_eq!(super::ownership_error(Some(78)), Some("wsl_external_systemd_service"));
        assert_eq!(super::ownership_error(Some(79)), Some("wsl_external_service"));
        assert_eq!(super::ownership_error(Some(80)), Some("wsl_service_ownership_unknown"));
        assert_eq!(super::ownership_error(Some(1)), None);
        assert_eq!(super::ownership_error(None), None);
    }

    #[test]
    fn windows_launcher_has_no_window_flag() {
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
    }

    #[test]
    fn http_status_parser_requires_an_http_status_line() {
        assert_eq!(http_status_code(b"HTTP/1.1 200 OK\r\n"), Some(200));
        assert_eq!(http_status_code(b"HTTP/1.1 502 Bad Gateway\r\n"), Some(502));
        assert_eq!(http_status_code(b"HTTP/1.1 nope\r\n"), None);
        assert_eq!(http_status_code(b"garbage"), None);
    }

    #[test]
    fn parses_running_ubuntu_from_wsl_table() {
        let output =
            b"  NAME            STATE           VERSION\n* Ubuntu-22.04    Running         2\n";
        assert_eq!(
            find_ubuntu_distribution(output),
            Some(super::UbuntuDistribution {
                name: "Ubuntu-22.04".to_string(),
                running: true,
            })
        );
    }

    #[test]
    fn parses_stopped_ubuntu_and_ip() {
        let output = b"NAME STATE VERSION\nUbuntu Stopped 2\n";
        let distribution = find_ubuntu_distribution(output).unwrap();
        assert!(!distribution.running);
        assert_eq!(
            first_ip(b"172.22.16.3 127.0.0.1\n"),
            Some("172.22.16.3".to_string())
        );
    }

    #[test]
    fn rejects_wsl_error_output() {
        let output = b"wsl: error Ubuntu is not installed\n";
        assert!(parse_wsl_table(output).is_none());
        assert!(find_ubuntu_distribution(output).is_none());
    }

    #[test]
    fn rejects_empty_and_malformed_tables() {
        assert!(parse_wsl_table(b"").is_none());
        assert!(parse_wsl_table(b"NAME STATE VERSION\n").is_none());
        assert!(parse_wsl_table(b"Ubuntu Stopped 2\n").is_none());
        assert!(parse_wsl_table(b"NAME STATE VERSION\n* Ubuntu Running\n").is_none());
        assert!(parse_wsl_table(b"* Ubuntu Running 1\n").is_none());
    }

    #[test]
    fn bundled_install_script_is_atomic_and_contains_provider_defaults() {
        let script = install_script();
        assert!(script.contains("version_file=\"$dst.version\""));
        assert!(script.contains("test \"$(cat \"$version_file\")\""));
        assert!(script.contains("exit 0"));
        assert!(script.contains("install -m 0755 -- \"$src\" \"$service_tmp\""));
        assert!(script.contains("install -m 0755 -- \"$nodeprobe_src\" \"$nodeprobe_tmp\""));
        assert!(script.contains("mv -f -- \"$nodeprobe_tmp\" \"$nodeprobe_dst\""));
        assert!(script.contains("mv -f -- \"$service_tmp\" \"$dst\""));
        assert!(script.contains("pgrep -x agentmirrord"));
        assert!(script.contains("readlink \"$proc/exe\""));
        assert!(script.contains("test -O \"$proc\""));
        assert!(script.find("owned=$(corral_owned_pids)").unwrap() < script.find("kill -TERM").unwrap());
        assert!(script.contains("kill -TERM \"$pid\""));
        assert!(script.contains("cursor-agent\tcursor\tCursor\tpath-segment"));
        assert!(script.contains("pi\tpi\tPi"));
        assert!(script.contains("printf '%s' ") && script.contains("| tr -d '\\r' > \"$titles_tmp\""));
        assert!(script.contains("test -s \"$titles\""));
        assert!(script.contains("mv -f -- \"$titles_tmp\" \"$titles\""));
        assert!(script.contains("extension=\"$extensions_dir/nodeprobe-pi-activity.js\""));
        assert!(script.contains("| base64 -d > \"$extension_tmp\""));
        assert!(script.contains("chmod 0644 \"$extension_tmp\""));
        assert!(PI_PROBE_SOURCE.contains("pi.on(\"agent_start\""));
        assert!(script.contains("test -x \"$dst\""));
        assert!(script.contains("test -x \"$nodeprobe_dst\""));
        assert!(script.contains(NODEPROBE_SHA256));
        assert!(script.contains("test -s \"$titles\""));
        assert!(!script.contains("touch \"$titles\""));
        assert!(!TITLES_TSV.contains('\r'));
        assert!(!TITLES_TSV.is_empty());
        assert!(script.trim_end().ends_with("mv -f -- \"$version_tmp\" \"$version_file\""));
        assert!(script.find("sha256sum \"$nodeprobe_src\"").unwrap()
            < script.find("kill -TERM \"$pid\"").unwrap());
        let syntax = hidden_command("sh")
            .args(["-n", "-c", &script])
            .status()
            .expect("shell is available");
        assert!(syntax.success(), "generated install script must parse");
    }

    #[test]
    fn service_name_is_strictly_whitelisted() {
        assert_eq!(service_binary(None), Some("agentmirrord"));
        assert_eq!(service_binary(Some("agentmirrord")), Some("agentmirrord"));
        assert_eq!(service_binary(Some("rm -rf /")), None);
        assert_eq!(service_binary(Some("agentmirrord --config")), None);
    }

    #[test]
    fn token_scripts_use_a_common_guard_and_parse() {
        assert!(TOKEN_READ_SCRIPT.contains("head -c 257"));
        for body in [TOKEN_READ_SCRIPT, TOKEN_WRITE_SCRIPT] {
            assert!(body.contains("corral_token_path"));
            let syntax = hidden_command("sh")
                .args(["-n", "-c", &format!("{TOKEN_PATH_GUARD}\n{body}")])
                .status()
                .expect("shell is available");
            assert!(syntax.success(), "token script must parse");
        }
    }

    #[test]
    fn service_start_has_explicit_token_and_listen_flags() {
        assert!(SERVICE_START_SCRIPT.contains("-listen 127.0.0.1:9900"));
        assert!(!SERVICE_START_SCRIPT.contains("0.0.0.0"));
        assert!(SERVICE_START_SCRIPT.contains("export NODEPROBE_FIXTURES=\"$HOME/tools/nodeprobe/fixtures/titles.tsv\""));
        assert!(SERVICE_START_SCRIPT.contains("NODEPROBE_PROVIDERS=\"$HOME/tools/nodeprobe/fixtures/providers.tsv\""));
        assert!(SERVICE_START_SCRIPT.contains("AGENTMIRROR_NODEPROBE_PI_EXTENSION=\"$HOME/.pi/agent/extensions/nodeprobe-pi-activity.js\""));
        assert!(SERVICE_START_SCRIPT.contains("test -s \"$NODEPROBE_FIXTURES\""));
        assert!(SERVICE_START_SCRIPT.contains("test -s \"$NODEPROBE_PROVIDERS\""));
        assert!(SERVICE_START_SCRIPT.contains("test -s \"$AGENTMIRROR_NODEPROBE_PI_EXTENSION\""));
        assert!(SERVICE_START_SCRIPT.contains("AGENTMIRROR_NODEPROBE_BIN=\"$HOME/.local/bin/nodeprobe\""));
        assert_eq!(
            service_start_args("Ubuntu", "agentmirrord", "TOKEN123"),
            [
                "-d",
                "Ubuntu",
                "-e",
                "sh",
                "-lc",
                SERVICE_START_SCRIPT,
                "--",
                "agentmirrord",
                "TOKEN123",
            ]
        );
    }

    #[test]
    fn service_start_detaches_the_tty_but_waits_for_the_daemon() {
        // setsid may fork when the WSL shell is a process group leader. The
        // launcher must still wait; the managed process retains its exact argv.
        assert_eq!(
            SERVICE_START_SCRIPT.lines().last(),
            Some(r#"exec env -u AGENTMIRROR_TOKEN /usr/bin/setsid --wait "$HOME/.local/bin/agentmirrord" -listen 127.0.0.1:9900 -token "$2" -state-dir "$HOME/.config/corral" -upload-dir "$HOME/Downloads/corral-uploads""#)
        );
    }

    #[test]
    fn generated_service_token_is_128_bit_base32() {
        let token = generate_service_token().unwrap();
        assert_eq!(token.len(), 26);
        assert!(token
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || (b'2'..=b'7').contains(&byte)));
    }

    #[test]
    fn default_status_reports_service_not_installed() {
        let status = WslEnvironmentStatus::default();
        assert!(!status.service_installed);
        assert_eq!(
            serde_json::to_value(status)
                .unwrap()
                .get("service_installed"),
            Some(&serde_json::Value::Bool(false))
        );
    }

    #[test]
    fn normalizes_service_token_without_exposing_invalid_content() {
        assert_eq!(
            normalize_service_token(b" ABCDEFGHIJKLMNOPQRSTUVWXYZ234567\n"),
            Ok("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".to_string())
        );
        assert_eq!(
            normalize_service_token(b""),
            Err("token_file_invalid".to_string())
        );
        assert_eq!(
            normalize_service_token(b"bad token\n"),
            Err("token_file_invalid".to_string())
        );
        assert_eq!(
            normalize_service_token(&vec![b'a'; 257]),
            Err("token_file_invalid".to_string())
        );
        assert_eq!(normalize_service_token(b"abcdef0123456789\r\n").unwrap(), "abcdef0123456789");
    }
}
