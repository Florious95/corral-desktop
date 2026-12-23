use serde::Serialize;
use serde_json::Value;
use std::io::Read;
use std::net::Ipv4Addr;
use std::time::Duration;

const MAX_REQUEST: usize = 4096;
const MAX_RESPONSE: usize = 65536;

#[derive(Debug, Serialize)]
pub struct Reply {
    status: u16,
    body: String,
}

pub fn is_tailscale(ip: Ipv4Addr) -> bool {
    matches!(ip.octets(), [100, 64..=127, _, _])
}

fn endpoint(host: &str, port: &Value, secure: bool) -> Result<String, &'static str> {
    let ip: Ipv4Addr = host.parse().map_err(|_| "unsupported_route")?;
    let port = port
        .as_u64()
        .filter(|n| (1..=65535).contains(n))
        .ok_or("unsupported_route")?;
    if !(ip.is_loopback() || ip.is_private() || is_tailscale(ip)) {
        return Err("unsupported_route");
    }
    let scheme = if secure { "https" } else { "http" };
    Ok(format!("{scheme}://{ip}:{port}"))
}

async fn request(
    host: String,
    port: Value,
    secure: bool,
    timeout_ms: i64,
    body: Option<String>,
) -> Result<Reply, &'static str> {
    let base = endpoint(&host, &port, secure)?;
    if body.as_ref().is_some_and(|text| text.len() > MAX_REQUEST) {
        return Err("invalid_request");
    }
    let timeout = Duration::from_millis(timeout_ms.clamp(100, 10000) as u64);
    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .timeout_connect(timeout)
            .timeout(timeout)
            .build();
        let result = match body {
            Some(text) => agent
                .post(&format!("{base}/pair/identify"))
                .set("Content-Type", "application/json")
                .send_bytes(text.as_bytes()),
            None => agent.get(&format!("{base}/pair/whoami")).call(),
        };
        let response = match result {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(_) => return Err("unreachable"),
        };
        let status = response.status();
        let mut bytes = Vec::new();
        response
            .into_reader()
            .take((MAX_RESPONSE + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "unreachable")?;
        if bytes.len() > MAX_RESPONSE {
            return Err("invalid_response");
        }
        let body = String::from_utf8(bytes).map_err(|_| "invalid_response")?;
        Ok(Reply { status, body })
    })
    .await
    .map_err(|_| "unreachable")?
}

#[tauri::command]
pub async fn host_whoami(
    host: String,
    port: Value,
    secure: bool,
    timeout_ms: i64,
) -> Result<Reply, &'static str> {
    request(host, port, secure, timeout_ms, None).await
}

#[tauri::command]
pub async fn host_identify(
    host: String,
    port: Value,
    secure: bool,
    timeout_ms: i64,
    body: String,
) -> Result<Reply, &'static str> {
    request(host, port, secure, timeout_ms, Some(body)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread;
    use tauri::async_runtime::block_on;

    #[test]
    fn accepts_only_literal_private_or_loopback_routes() {
        for host in [
            "127.55.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.0.1",
            "100.64.0.0",
            "100.127.255.255",
        ] {
            assert_eq!(
                endpoint(host, &65535.into(), true).unwrap(),
                format!("https://{host}:65535")
            );
        }
        for host in [
            "127.0.0.1@other",
            "127.1",
            "0177.0.0.1",
            "localhost",
            "::1",
            "169.254.1.2",
            "172.15.0.1",
            "172.32.0.1",
            "100.63.0.1",
            "100.128.0.1",
            "192.0.2.1",
        ] {
            assert_eq!(
                endpoint(host, &1.into(), false).unwrap_err(),
                "unsupported_route"
            );
        }
        for port in [0.into(), (-1).into(), 65536.into(), 1.5.into(), "80".into()] {
            assert_eq!(
                endpoint("127.0.0.1", &port, false).unwrap_err(),
                "unsupported_route"
            );
        }
    }

    fn server(
        serve: impl FnOnce(TcpStream, String, String) + Send + 'static,
    ) -> (Value, thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&stream);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).unwrap() > 0);
            }
            let headers = headers.to_ascii_lowercase();
            assert!(!headers.contains("authorization:"));
            let len = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap_or("0")
                .parse()
                .unwrap();
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            serve(stream, headers, String::from_utf8(body).unwrap());
        });
        (port.into(), handle)
    }

    #[test]
    fn whoami_returns_redirect_without_following_it() {
        let (port, task) = server(|mut stream, headers, body| {
            assert!(headers.starts_with("get /pair/whoami http/"));
            assert!(body.is_empty());
            write!(
                stream,
                "HTTP/1.1 302 Found\r\nLocation: /unused\r\nContent-Length: 4\r\n\r\nnext"
            )
            .unwrap();
        });
        let reply = block_on(host_whoami("127.0.0.1".into(), port, false, 2000)).unwrap();
        task.join().unwrap();
        assert_eq!(reply.status, 302);
        assert_eq!(reply.body, "next");
    }

    #[test]
    fn identify_passes_exact_json_bytes_and_preserves_non_success() {
        let body = "é".repeat(2048);
        let (port, task) = server(|mut stream, headers, body| {
            assert!(headers.starts_with("post /pair/identify http/"));
            assert!(headers.contains("content-type: application/json\r\n"));
            assert_eq!(body, "é".repeat(2048));
            write!(stream, "HTTP/1.1 403 Denied\r\nContent-Length: 2\r\n\r\nno").unwrap();
        });
        let result = block_on(host_identify(
            "127.0.0.1".into(),
            port.clone(),
            false,
            2000,
            format!("{body}X"),
        ));
        assert_eq!(result.unwrap_err(), "invalid_request");
        let reply = block_on(host_identify("127.0.0.1".into(), port, false, 2000, body)).unwrap();
        task.join().unwrap();
        assert_eq!(reply.status, 403);
        assert_eq!(reply.body, "no");
    }

    #[test]
    fn caps_actual_response_even_without_content_length() {
        for size in [65536, 65537] {
            let (port, task) = server(move |mut stream, _, _| {
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}",
                    "a".repeat(size)
                )
                .unwrap();
            });
            let result = block_on(host_whoami("127.0.0.1".into(), port, false, 2000));
            task.join().unwrap();
            if size == 65536 {
                assert_eq!(result.unwrap().body.len(), size);
            } else {
                assert_eq!(result.unwrap_err(), "invalid_response");
            }
        }
    }

    #[test]
    fn timeout_applies_while_reading_the_body() {
        let (port, task) = server(|mut stream, _, _| {
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\na").unwrap();
            thread::sleep(Duration::from_millis(300));
            let _ = stream.write_all(b"b");
        });
        let result = block_on(host_whoami("127.0.0.1".into(), port, false, -1));
        task.join().unwrap();
        assert_eq!(result.unwrap_err(), "unreachable");
    }
}
