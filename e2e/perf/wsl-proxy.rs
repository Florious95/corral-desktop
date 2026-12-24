// Stands beside the app under test as "wsl.exe" (shared:release/paired).
// It shows the app one distro only, the disposable one, under the name
// "Ubuntu-perf"; passes calls for it on to the real wsl.exe; refuses all others;
// and keeps a ledger of time, kind and exit code. Arguments and output are never
// written down: they can hold the pairing token.
//
// wsl-proxy.txt beside it: line 1 the real wsl.exe, line 2 the disposable distro.
#![cfg_attr(windows, windows_subsystem = "windows")]
use std::io::Write;
use std::path::PathBuf;
use std::process::{exit, Command};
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
    let code = hidden(real).arg("-d").arg(distro).args(&args[2..]).status().ok().and_then(|s| s.code()).unwrap_or(1);
    note(&code.to_string());
    exit(code);
}
