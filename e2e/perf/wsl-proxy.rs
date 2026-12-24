// Stands beside the app under test as "wsl.exe" (shared:release/paired).
// It shows the app one distro only, the disposable one, under the name
// "Ubuntu-perf"; passes calls for it on to the real wsl.exe; refuses all others;
// and keeps a ledger of time, kind and exit code. Arguments and output are never
// written down: they can hold the pairing token.
//
// With a file "trace.on" beside it, the service's own timing lines go to
// service-trace.txt: the times, sizes and pane numbers named below, nothing else.
//
// wsl-proxy.txt beside it: line 1 the real wsl.exe, line 2 the disposable distro.
#![cfg_attr(windows, windows_subsystem = "windows")]
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{exit, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

const SHOWN: &str = "Ubuntu-perf";

fn hidden(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

fn kind(args: &[String]) -> &'static str {
    let has = |s: &str| args.iter().any(|a| a.contains(s));
    if args.len() == 2 && args[0] == "-l" { "list" }
    else if has("exec env -u AGENTMIRROR_TOKEN") { "start" }
    else if has("corral-wsl-install") { "install" }
    else if has("corral-wsl-token") { "token" }
    else if has("corral_owned_pids") { "owner" }
    else if has("wslpath") { "path" }
    else if has("which") { "tmux" }
    else if has("hostname") { "address" }
    else if has("sha256sum") { "version" }
    else { "other" }
}

/// One line of the service's log, cut down to numbers; None for all other lines.
fn timing(line: &str) -> Option<String> {
    const KEPT: [&str; 14] = ["recv_ms", "start_ms", "done_ms", "queue_ms", "resize", "rows", "cols", "actual_rows", "actual_cols", "captures", "wrapped_rejected", "deadline_reached", "elapsed_ms", "success"];
    let fields: Vec<(&str, &str)> = line.split_whitespace().filter_map(|f| f.split_once('=')).collect();
    let get = |key: &str| fields.iter().find(|(k, _)| *k == key).map(|(_, v)| *v);
    let what = get("msg").filter(|m| m.starts_with("perf_") && m.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))?;
    let time = get("time").filter(|t| t.len() < 40 && t.bytes().all(|b| b.is_ascii_digit() || b"-+:.TZ".contains(&b)))?;
    let pane: String = get("ref")?.rsplit_once('%')?.1.chars().take_while(char::is_ascii_digit).collect();
    let mut out = format!("{time} {what} pane=%{pane}");
    for (key, value) in &fields {
        if KEPT.contains(key) && (*value == "true" || *value == "false" || value.trim_start_matches('-').bytes().all(|b| b.is_ascii_digit())) { out += &format!(" {key}={value}"); }
    }
    Some(out)
}

fn main() {
    let dir: PathBuf = std::env::current_exe().unwrap().parent().unwrap().into();
    let setup = std::fs::read_to_string(dir.join("wsl-proxy.txt")).unwrap_or_default();
    let mut lines = setup.lines().map(str::trim);
    let (real, distro) = (lines.next().unwrap_or(""), lines.next().unwrap_or(""));
    let args: Vec<String> = std::env::args().skip(1).collect();
    let what = kind(&args);
    let note = |event: &str| {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("wsl-ledger.txt")) {
            let _ = f.write_all(format!("{at} {what} {event}\n").as_bytes());
        }
    };
    if real.is_empty() || !distro.starts_with("corral-perf-") { note("refused"); exit(1); }
    note("call");
    if what == "list" {
        let Ok(out) = hidden(real).args(["-l", "-v"]).output() else { note("failed"); exit(1) };
        // The real program answers in UTF-16; every name here is plain ASCII.
        let text: String = out.stdout.iter().filter(|b| **b != 0 && b.is_ascii()).map(|b| *b as char).collect();
        let state = text.lines().map(|l| l.trim().trim_start_matches('*').split_whitespace().collect::<Vec<_>>()).find(|f| f.first() == Some(&distro)).and_then(|f| f.get(1).map(|s| s.to_string()));
        let Some(state) = state else { note("absent"); exit(1) };
        print!("  NAME         STATE    VERSION\r\n* {SHOWN}  {state}  2\r\n");
        note("0");
        return;
    }
    if args.len() < 3 || args[0] != "-d" || args[1] != SHOWN { note("refused"); exit(1); }
    if what == "start" && dir.join("trace.on").exists() {
        let Ok(mut child) = hidden(real).arg("-d").arg(distro).args(&args[2..]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn() else { note("failed"); exit(1) };
        let mut log = BufReader::new(child.stderr.take().unwrap());
        let mut line = Vec::new();
        while log.read_until(b'\n', &mut line).unwrap_or(0) > 0 {
            if let Some(kept) = timing(&String::from_utf8_lossy(&line)) {
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("service-trace.txt")) { let _ = f.write_all(format!("{kept}\n").as_bytes()); }
            }
            line.clear();
        }
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        note(&code.to_string());
        exit(code);
    }
    let code = hidden(real).arg("-d").arg(distro).args(&args[2..]).status().ok().and_then(|s| s.code()).unwrap_or(1);
    note(&code.to_string());
    exit(code);
}
