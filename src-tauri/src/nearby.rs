use mdns_sd::{instance_name_unescaped, ServiceDaemon, ServiceEvent};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::num::NonZeroU16;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tauri::{async_runtime, ipc::Channel, State};
use tokio::io::AsyncReadExt;
use tokio::sync::{watch, Mutex};

const SERVICE: &str = "_agentmirror._tcp.local.";

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Source {
    Lan,
    Tailscale,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sighting {
    host: Ipv4Addr,
    port: NonZeroU16,
    advertised_host_id: Option<String>,
    source: Source,
}

#[derive(Default)]
struct Scan {
    id: u32,
    task: Option<async_runtime::JoinHandle<()>>,
}

pub struct Scans {
    fixture: Option<PathBuf>,
    current: Mutex<Scan>,
    cancel: watch::Sender<()>,
}

impl Scans {
    pub fn new() -> Self {
        Self {
            fixture: std::env::var_os("CORRAL_NEARBY_FIXTURE")
                .filter(|path| !path.is_empty())
                .map(PathBuf::from),
            current: Mutex::default(),
            cancel: watch::channel(()).0,
        }
    }

    pub fn interrupt(&self) {
        self.cancel.send_replace(());
    }

    // Serialize replacement and wait for the old daemon and child to exit before starting either source.
    async fn start(&self, on_sighting: Channel<Sighting>) -> u32 {
        let mut current = self.current.lock().await;
        self.interrupt();
        let sink = Sink {
            on_sighting,
            cancel: self.cancel.clone(),
            stopped: self.cancel.subscribe(),
            local: HashSet::new(),
        };
        if let Some(previous) = current.task.take() {
            let _ = previous.await;
        }
        current.id = current.id.wrapping_add(1);
        current.task = Some(async_runtime::spawn(sink.run(self.fixture.clone())));
        current.id
    }

    pub async fn stop(&self, id: Option<u32>) {
        let mut current = self.current.lock().await;
        if id.is_some_and(|id| id != current.id) {
            return;
        }
        self.interrupt();
        if let Some(task) = current.task.take() {
            let _ = task.await;
        }
    }
}

#[tauri::command]
pub async fn start_nearby_scan(
    scans: State<'_, Scans>,
    on_sighting: Channel<Sighting>,
) -> Result<u32, ()> {
    Ok(scans.start(on_sighting).await)
}

#[tauri::command]
pub async fn stop_nearby_scan(scans: State<'_, Scans>, scan_id: u32) -> Result<(), ()> {
    scans.stop(Some(scan_id)).await;
    Ok(())
}

struct Sink {
    on_sighting: Channel<Sighting>,
    cancel: watch::Sender<()>,
    stopped: watch::Receiver<()>,
    local: HashSet<Ipv4Addr>,
}

impl Sink {
    fn stopped(&self) -> bool {
        self.stopped.has_changed().unwrap_or(true)
    }

    fn send(&self, item: Sighting) {
        if !self.stopped()
            && !self.local.contains(&item.host)
            && self.on_sighting.send(item).is_err()
        {
            self.cancel.send_replace(());
        }
    }

    async fn run(mut self, fixture: Option<PathBuf>) {
        if self.stopped() {
            return;
        }
        if let Some(path) = fixture {
            self.replay(path).await;
            return;
        }

        let Ok(interfaces) = if_addrs::get_if_addrs() else {
            return;
        };
        for interface in interfaces {
            if let IpAddr::V4(ip) = interface.ip() {
                self.local.insert(ip);
            }
        }
        if !self.stopped() {
            tokio::join!(self.lan(), self.tailscale());
        }
    }

    async fn replay(&self, path: PathBuf) {
        #[derive(Deserialize)]
        struct Fixture {
            sightings: Vec<Entry>,
        }
        #[derive(Deserialize)]
        struct Entry {
            #[serde(flatten)]
            sighting: Sighting,
            #[serde(default, rename = "delayMs")]
            delay: u64,
        }

        let mut stop = self.stopped.clone();
        let bytes = tokio::select! {
            biased;
            _ = stop.changed() => return,
            bytes = tokio::fs::read(path) => bytes,
        };
        let Ok(bytes) = bytes else { return };
        let Ok(mut fixture) = serde_json::from_slice::<Fixture>(&bytes) else {
            return;
        };
        if fixture.sightings.iter().any(|entry| {
            entry.sighting.source == Source::Tailscale
                && entry.sighting.advertised_host_id.is_some()
        }) {
            return;
        }
        fixture.sightings.sort_by_key(|entry| entry.delay);
        let started = tokio::time::Instant::now();
        for entry in fixture.sightings {
            tokio::select! {
                biased;
                _ = stop.changed() => break,
                _ = tokio::time::sleep(Duration::from_millis(entry.delay).saturating_sub(started.elapsed())) => self.send(entry.sighting),
            }
        }
    }

    async fn lan(&self) {
        let Ok(daemon) = ServiceDaemon::new() else {
            return;
        };
        if let Ok(events) = daemon.browse(SERVICE) {
            let mut stop = self.stopped.clone();
            loop {
                let event = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    event = events.recv_async() => event,
                };
                let Ok(event) = event else { break };
                if let ServiceEvent::ServiceResolved(info) = event {
                    let Some(port) = NonZeroU16::new(info.get_port()) else {
                        continue;
                    };
                    let id = advertised_id(info.get_property_val_str("id"), info.get_fullname());
                    for host in info.get_addresses_v4() {
                        self.send(Sighting {
                            host,
                            port,
                            advertised_host_id: Some(id.clone()),
                            source: Source::Lan,
                        });
                    }
                }
            }
        }
        if let Ok(done) = daemon.shutdown() {
            let _ = done.recv_async().await;
        }
    }

    async fn tailscale(&self) {
        let Some(executable) = tailscale_path() else {
            return;
        };
        let mut command = tokio::process::Command::new(executable);
        #[cfg(windows)]
        command.creation_flags(windows::Win32::System::Threading::CREATE_NO_WINDOW.0);
        command.args(["status", "--json"]);
        let Some(bytes) = status_output(command, self.stopped.clone()).await else {
            return;
        };
        for peer in peers(&bytes) {
            self.send(peer);
        }
    }
}

fn advertised_id(txt: Option<&str>, fullname: &str) -> String {
    txt.filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| instance_name_unescaped(fullname))
}

fn tailscale_path() -> Option<PathBuf> {
    #[cfg(windows)]
    for name in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(name) {
            let path = PathBuf::from(root).join("Tailscale").join("tailscale.exe");
            if path.is_file() {
                return Some(path);
            }
        }
    }
    let program = format!("tailscale{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&program))
        .find(|path| path.is_file())
}

async fn status_output(
    mut command: tokio::process::Command,
    mut stop: watch::Receiver<()>,
) -> Option<Vec<u8>> {
    if stop.has_changed().unwrap_or(true) {
        return None;
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let mut bytes = Vec::new();
    let success = tokio::select! {
        biased;
        _ = stop.changed() => false,
        _ = tokio::time::sleep(Duration::from_secs(3)) => false,
        result = async {
            stdout.read_to_end(&mut bytes).await?;
            child.wait().await
        } => result.is_ok_and(|status| status.success()),
    };
    if !success {
        let _ = child.kill().await;
        return None;
    }
    Some(bytes)
}

fn peers(bytes: &[u8]) -> Vec<Sighting> {
    let Ok(status) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return vec![];
    };
    let Some(peers) = status["Peer"].as_object() else {
        return vec![];
    };
    peers
        .values()
        .filter_map(|peer| {
            let host = peer["TailscaleIPs"]
                .as_array()?
                .iter()
                .filter_map(|ip| ip.as_str()?.parse().ok())
                .find(|ip| crate::host_identity::is_tailscale(*ip))?;
            Some(Sighting {
                host,
                port: NonZeroU16::new(9900).unwrap(),
                advertised_host_id: None,
                source: Source::Tailscale,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    };
    use tauri::ipc::InvokeResponseBody;
    use tokio::sync::mpsc;
    use tokio::time::timeout;

    #[test]
    fn lan_prefers_txt_and_falls_back_to_the_unescaped_instance() {
        let fullname = r"my\.host._agentmirror._tcp.local.";
        assert_eq!(advertised_id(Some("host_123"), fullname), "host_123");
        assert_eq!(advertised_id(None, fullname), "my.host");
    }

    #[test]
    fn takes_only_first_shared_ipv4_of_each_peer_including_offline_peers() {
        let status = br#"{"Self":{"TailscaleIPs":["100.90.0.2"]},"Peer":{
            "a":{"Online":false,"TailscaleIPs":["fd7a::1","10.0.0.1","100.64.0.3","100.80.0.9"]},
            "b":{"TailscaleIPs":["100.128.0.1","100.63.0.1","xyz","::1"]},
            "c":{"TailscaleIPs":null}
        }}"#;
        let values = serde_json::to_value(peers(status)).unwrap();
        assert_eq!(
            values,
            json!([{"host":"100.64.0.3","port":9900,"advertisedHostId":null,"source":"tailscale"}])
        );
        assert!(peers(b"malformed").is_empty());
        assert!(peers(br#"{"Peer":null}"#).is_empty());
    }

    fn channel() -> (
        Channel<Sighting>,
        mpsc::UnboundedReceiver<serde_json::Value>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let channel = Channel::new(move |body| {
            let InvokeResponseBody::Json(text) = body else {
                panic!("expected JSON")
            };
            tx.send(serde_json::from_str(&text).unwrap()).unwrap();
            Ok(())
        });
        (channel, rx)
    }

    #[test]
    fn excludes_local_candidates_and_suppresses_delivery_after_interrupt() {
        let scans = Scans::new();
        let (on_sighting, mut events) = channel();
        let sink = Sink {
            on_sighting,
            stopped: scans.cancel.subscribe(),
            cancel: scans.cancel.clone(),
            local: HashSet::from(["100.90.0.1".parse().unwrap()]),
        };
        let sighting = |host: &str| Sighting {
            host: host.parse().unwrap(),
            port: NonZeroU16::new(5001).unwrap(),
            advertised_host_id: None,
            source: Source::Tailscale,
        };
        sink.send(sighting("100.90.0.1"));
        sink.send(sighting("100.90.0.2"));
        scans.interrupt();
        sink.send(sighting("100.90.0.3"));
        assert_eq!(events.try_recv().unwrap()["host"], "100.90.0.2");
        assert!(events.try_recv().is_err());
    }

    fn fixture() -> (Scans, PathBuf) {
        let path =
            std::env::temp_dir().join(format!("corral-nearby-{}.json", getrandom::u64().unwrap()));
        (
            Scans {
                fixture: Some(path.clone()),
                ..Scans::new()
            },
            path,
        )
    }

    #[test]
    fn missing_or_malformed_fixture_never_delivers_even_a_valid_prefix() {
        let (scans, path) = fixture();
        async_runtime::block_on(async {
            for contents in [
                None,
                Some("{"),
                Some(
                    r#"{"sightings":[
                {"host":"127.0.0.1","port":3210,"advertisedHostId":"abc","source":"lan"},
                {"host":"localhost","port":0,"advertisedHostId":null,"source":"other"}]}"#,
                ),
            ] {
                if let Some(contents) = contents {
                    std::fs::write(&path, contents).unwrap();
                }
                let (out, mut events) = channel();
                scans.start(out).await;
                assert!(timeout(Duration::from_secs(1), events.recv())
                    .await
                    .unwrap()
                    .is_none());
            }
        });
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn replacing_stopping_and_closing_scans_cancel_delayed_fixture_events() {
        let (scans, path) = fixture();
        let now = json!({"host":"127.0.0.1","port":3210,"advertisedHostId":"abc","source":"lan"});
        let later = json!({"host":"127.0.0.2","port":3211,"advertisedHostId":null,"source":"tailscale","delayMs":30000});
        std::fs::write(&path, json!({"sightings":[later, now]}).to_string()).unwrap();
        async_runtime::block_on(async {
            let (out, mut first) = channel();
            let old = scans.start(out).await;
            assert_eq!(
                timeout(Duration::from_secs(1), first.recv())
                    .await
                    .unwrap()
                    .unwrap(),
                now
            );
            let (out, mut second) = channel();
            let new = timeout(Duration::from_secs(1), scans.start(out))
                .await
                .unwrap();
            assert_ne!(new, old);
            assert!(first.recv().await.is_none());
            scans.stop(Some(old)).await;
            assert_eq!(
                timeout(Duration::from_secs(1), second.recv())
                    .await
                    .unwrap()
                    .unwrap(),
                now
            );
            timeout(Duration::from_secs(1), scans.stop(Some(new)))
                .await
                .unwrap();
            assert!(second.recv().await.is_none());

            let (out, mut last) = channel();
            scans.start(out).await;
            assert_eq!(
                timeout(Duration::from_secs(1), last.recv())
                    .await
                    .unwrap()
                    .unwrap(),
                now
            );
            scans.interrupt();
            assert!(timeout(Duration::from_secs(1), last.recv())
                .await
                .unwrap()
                .is_none());
            scans.stop(None).await;
        });
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_channel_cancels_the_scan_before_any_more_sightings() {
        let (scans, path) = fixture();
        let item =
            json!({"host":"127.0.0.2","port":3210,"advertisedHostId":null,"source":"tailscale"});
        std::fs::write(&path, json!({"sightings":[item,item]}).to_string()).unwrap();
        let count = Arc::new(AtomicU32::new(0));
        let sent = count.clone();
        async_runtime::block_on(async {
            scans
                .start(Channel::new(move |_| {
                    sent.fetch_add(1, Ordering::Relaxed);
                    Err(tauri::Error::Io(std::io::ErrorKind::BrokenPipe.into()))
                }))
                .await;
            let task = scans.current.lock().await.task.take().unwrap();
            timeout(Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap();
        });
        assert_eq!(count.load(Ordering::Relaxed), 1);
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn mock_cli_drains_stdout_and_reaps_a_stalled_process() {
        async_runtime::block_on(async {
            let (_cancel, stop) = watch::channel(());
            let mut success = tokio::process::Command::new("head");
            success.args(["-c", "131072", "/dev/zero"]);
            assert_eq!(
                status_output(success, stop.clone()).await.unwrap().len(),
                131072
            );
            let mut stalled = tokio::process::Command::new("sleep");
            stalled.arg("10");
            let start = tokio::time::Instant::now();
            assert!(
                timeout(Duration::from_secs(5), status_output(stalled, stop))
                    .await
                    .unwrap()
                    .is_none()
            );
            assert!(start.elapsed() >= Duration::from_secs(3));
        });
    }

    #[cfg(unix)]
    #[test]
    fn cancelling_mock_cli_does_not_wait_for_its_deadline() {
        async_runtime::block_on(async {
            let (cancel, stop) = watch::channel(());
            let mut mock = tokio::process::Command::new("sleep");
            mock.arg("10");
            let output = status_output(mock, stop);
            tokio::pin!(output);
            tokio::select! {
                biased;
                _ = &mut output => panic!("the mock process must be running"),
                _ = tokio::task::yield_now() => cancel.send_replace(()),
            }
            assert!(timeout(Duration::from_secs(1), output)
                .await
                .unwrap()
                .is_none());
        });
    }
}
