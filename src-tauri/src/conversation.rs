use percent_encoding::percent_decode_str;
use reqwest::{header::CONTENT_TYPE, multipart, Client, Method, RequestBuilder, Response, Url};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request};
use tempfile::{NamedTempFile, TempDir};
use tokio::io::AsyncWriteExt;
use tokio::sync::{oneshot, Mutex};

const FILE_LIMIT: usize = 20 * 1024 * 1024;
const EXPORT_LIMIT: usize = 64 * 1024 * 1024;

fn endpoint(route: &str, path: &str) -> Result<Url, &'static str> {
    let invalid = "invalid_route";
    let (_, authority) = route.split_once(':').ok_or(invalid)?;
    if !authority.starts_with("//")
        || authority.starts_with("///")
        || route.trim() != route
        || route.contains(char::is_control)
        || route.contains('\\')
    {
        return Err(invalid);
    }
    let mut url = Url::parse(route).map_err(|_| invalid)?;
    let scheme = match url.scheme() {
        "ws" => "http",
        "wss" => "https",
        _ => return Err(invalid),
    };
    url.set_scheme(scheme).map_err(|_| invalid)?;
    url.set_password(None).map_err(|_| invalid)?;
    url.set_username("").map_err(|_| invalid)?;
    if url.host_str().ok_or(invalid)? == "localhost" {
        url.set_host(Some("127.0.0.1")).map_err(|_| invalid)?;
    }
    url.set_path(path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn request(
    method: Method,
    url: Url,
    token: &str,
    seconds: u64,
) -> Result<RequestBuilder, &'static str> {
    if token.trim().is_empty() || token.contains(char::is_control) {
        return Err("unauthorized");
    }
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(seconds))
        .build()
        .map_err(transport_error)?;
    Ok(client.request(method, url).bearer_auth(token))
}

fn transport_error(err: reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "deadline"
    } else {
        "network"
    }
}

async fn bounded(
    mut response: Response,
    max: usize,
    overflow: &'static str,
) -> Result<Vec<u8>, &'static str> {
    if response.content_length().is_some_and(|n| n > max as u64) {
        return Err(overflow);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if bytes.len() + chunk.len() > max {
            return Err(overflow);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn conversation_history(
    route: String,
    token: String,
    body: String,
) -> Result<String, String> {
    if body.len() > 4096 {
        return Err("too_large".into());
    }
    let url = endpoint(&route, "/conversation/history")?;
    let response = request(Method::POST, url, &token, 15)?
        .header(CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(transport_error)?;
    let status = response.status().as_u16();
    let bytes = bounded(response, 128 * 1024, "too_large").await?;
    if status == 200 {
        return String::from_utf8(bytes).map_err(|_| "network".into());
    }
    #[derive(serde::Deserialize)]
    struct ErrorCode {
        error: String,
    }
    if let Ok(ErrorCode { error }) = serde_json::from_slice(&bytes) {
        if (1..=64).contains(&error.len())
            && error
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        {
            return Err(error);
        }
    }
    Err(format!("http_{status}"))
}

fn attachment_name(name: &str) -> String {
    if name.is_empty() {
        return "attachment".into();
    }
    name.chars()
        .take(120)
        .map(|c| {
            if c.is_control() || matches!(c, '"' | '\\' | '/') {
                '_'
            } else {
                c
            }
        })
        .collect()
}

fn decode_header(request: &Request<'_>, name: &str) -> String {
    request
        .headers()
        .get(name)
        .and_then(|header| percent_decode_str(header.to_str().ok()?).decode_utf8().ok())
        .unwrap_or_default()
        .into_owned()
}

#[tauri::command]
pub async fn conversation_upload(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("file_size".into());
    };
    upload(
        &decode_header(&request, "x-corral-route"),
        &decode_header(&request, "x-corral-token"),
        &decode_header(&request, "x-corral-name"),
        &decode_header(&request, "x-corral-mime"),
        bytes,
    )
    .await
}

async fn upload(
    route: &str,
    token: &str,
    name: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<String, String> {
    if !(1..=FILE_LIMIT).contains(&bytes.len()) {
        return Err("file_size".into());
    }
    let url = endpoint(route, "/upload")?;
    let post = request(Method::POST, url, token, 60)?;
    let mime = content_type
        .parse::<mime::Mime>()
        .ok()
        .filter(|m| m.type_() != mime::STAR && m.subtype() != mime::STAR)
        .unwrap_or(mime::APPLICATION_OCTET_STREAM);
    let file = multipart::Part::bytes(bytes.to_vec())
        .file_name(attachment_name(name))
        .mime_str(mime.as_ref())
        .map_err(|_| "network")?;
    let response = post
        .multipart(multipart::Form::new().part("file", file))
        .send()
        .await
        .map_err(transport_error)?;
    let status = response.status().as_u16();
    let bytes = bounded(response, 16 * 1024, "response_size").await?;
    if status != 200 {
        return Err(format!("http_{status}"));
    }
    #[derive(serde::Deserialize)]
    struct Upload {
        path: String,
    }
    let Upload { path } = serde_json::from_slice(&bytes).map_err(|_| "invalid_path")?;
    if !path.starts_with('/') || path.len() > 4096 || path.contains(char::is_control) {
        return Err("invalid_path".into());
    }
    Ok(path)
}

#[derive(Serialize)]
pub struct Choice {
    ticket: String,
    name: String,
}

struct Export {
    ticket: String,
    destination: PathBuf,
    stage: Stage,
}

enum Stage {
    Chosen,
    // Dropping the sender interrupts both the HTTP request and the body stream.
    Downloading { _cancel: oneshot::Sender<()> },
    Ready(TempDir),
}

#[derive(Default)]
pub struct Exports {
    active: Mutex<Option<Export>>,
    panel: Mutex<()>,
}

impl Exports {
    async fn choose(&self, destination: PathBuf) -> Result<Choice, &'static str> {
        let name = destination
            .file_name()
            .ok_or("save_failed")?
            .to_string_lossy()
            .into_owned();
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| "save_failed")?;
        let ticket = format!("{:032x}", u128::from_le_bytes(random));
        *self.active.lock().await = Some(Export {
            destination,
            ticket: ticket.clone(),
            stage: Stage::Chosen,
        });
        Ok(Choice { ticket, name })
    }

    async fn download(
        &self,
        ticket: &str,
        route: &str,
        token: &str,
        session_id: &str,
        session_ref: &str,
    ) -> Result<usize, &'static str> {
        let (cancel, cancelled) = oneshot::channel();
        {
            let mut active = self.active.lock().await;
            let item = active
                .as_mut()
                .filter(|item| item.ticket == ticket && matches!(item.stage, Stage::Chosen))
                .ok_or("unknown_ticket")?;
            item.stage = Stage::Downloading { _cancel: cancel };
        }
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err("cancelled"),
            _ = tokio::time::sleep(Duration::from_secs(60)) => Err("deadline"),
            result = download_html(route, token, session_id, session_ref) => result,
        };
        let mut active = self.active.lock().await;
        let item = active
            .as_mut()
            .filter(|item| item.ticket == ticket)
            .ok_or("cancelled")?;
        match result {
            Ok((folder, bytes)) => {
                item.stage = Stage::Ready(folder);
                Ok(bytes)
            }
            Err(code) => {
                *active = None;
                Err(code)
            }
        }
    }

    async fn finish(&self, ticket: &str, keep: bool) -> Result<bool, &'static str> {
        let item = {
            let mut active = self.active.lock().await;
            if !active.as_ref().is_some_and(|item| item.ticket == ticket) {
                return Ok(false);
            }
            active.take().unwrap()
        };
        if keep {
            let Stage::Ready(folder) = item.stage else {
                return Err("save_failed");
            };
            tauri::async_runtime::spawn_blocking(move || {
                save_html(folder.path(), &item.destination)
            })
            .await
            .map_err(|_| "save_failed")?
            .map_err(|_| "save_failed")?;
        }
        Ok(true)
    }
}

#[tauri::command]
pub async fn conversation_export_choose(
    app: tauri::AppHandle,
    exports: tauri::State<'_, Exports>,
) -> Result<Option<Choice>, &'static str> {
    let _panel = exports.panel.lock().await;
    *exports.active.lock().await = None;
    let path = tauri::async_runtime::spawn_blocking(move || destination(app))
        .await
        .map_err(|_| "save_failed")??;
    match path {
        Some(path) => exports.choose(path).await.map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn conversation_export_download(
    exports: tauri::State<'_, Exports>,
    ticket: String,
    route: String,
    token: String,
    session_id: String,
    session_ref: String,
) -> Result<usize, &'static str> {
    exports
        .download(&ticket, &route, &token, &session_id, &session_ref)
        .await
}

#[tauri::command]
pub async fn conversation_export_finish(
    exports: tauri::State<'_, Exports>,
    ticket: String,
    keep: bool,
) -> Result<bool, &'static str> {
    exports.finish(&ticket, keep).await
}

fn export_url(route: &str, id: &str, session_ref: &str) -> Result<Url, &'static str> {
    if id.is_empty()
        || id.len() > 128
        || id.starts_with('-')
        || matches!(id, "." | "..")
        || id.contains(['/', '\\'])
        || id.contains(char::is_control)
        || session_ref.is_empty()
    {
        return Err("invalid_session");
    }
    let mut url = endpoint(route, "/artifacts")?;
    url.path_segments_mut()
        .map_err(|_| "invalid_route")?
        .extend([id, "export"]);
    url.query_pairs_mut().append_pair("ref", session_ref);
    Ok(url)
}

const STAGED_HTML: &str = "session.html";

async fn download_html(
    route: &str,
    token: &str,
    id: &str,
    session_ref: &str,
) -> Result<(TempDir, usize), &'static str> {
    let url = export_url(route, id, session_ref)?;
    let mut response = request(Method::GET, url, token, 60)?
        .send()
        .await
        .map_err(transport_error)?;
    if response.status() != 200 {
        return Err("http_failed");
    }
    let html = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<mime::Mime>().ok())
        .is_some_and(|mime| mime.essence_str() == "text/html");
    if !html {
        return Err("unexpected_format");
    }
    if response
        .content_length()
        .is_some_and(|n| n > EXPORT_LIMIT as u64)
    {
        return Err("too_large");
    }
    let folder = private_folder().map_err(|_| "file_failed")?;
    let mut file = tokio::fs::File::create_new(folder.path().join(STAGED_HTML))
        .await
        .map_err(|_| "file_failed")?;
    let mut bytes = 0;
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        bytes += chunk.len();
        if bytes > EXPORT_LIMIT {
            return Err("too_large");
        }
        file.write_all(&chunk).await.map_err(|_| "file_failed")?;
    }
    if bytes == 0 {
        return Err("empty");
    }
    file.flush().await.map_err(|_| "file_failed")?;
    Ok((folder, bytes))
}

fn private_folder() -> std::io::Result<TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let folder = builder.prefix("corral-").rand_bytes(24).tempdir()?;
    #[cfg(windows)]
    protect_directory(folder.path())?;
    Ok(folder)
}

fn save_html(folder: &Path, target: &Path) -> std::io::Result<()> {
    let mut source = std::fs::File::open(folder.join(STAGED_HTML))?;
    let mut temp = NamedTempFile::new_in(target.parent().ok_or(std::io::ErrorKind::InvalidInput)?)?;
    std::io::copy(&mut source, &mut temp)?;
    temp.as_file().sync_all()?;
    temp.persist(target)?;
    Ok(())
}

#[cfg(windows)]
fn protect_directory(folder: &Path) -> std::io::Result<()> {
    use windows::{
        core::{w, HSTRING},
        Win32::{
            Foundation::{LocalFree, HLOCAL},
            Security::{
                Authorization::{
                    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
                },
                SetFileSecurityW, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
                PSECURITY_DESCRIPTOR,
            },
        },
    };
    // Apply the inheritable owner-only DACL before creating a file or writing any content.
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            w!("D:P(A;OICI;FA;;;OW)"),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )?;
        let result = SetFileSecurityW(
            &HSTRING::from(folder.as_os_str()),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            sd,
        )
        .ok();
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        result?;
    }
    Ok(())
}

#[cfg(windows)]
fn destination(app: tauri::AppHandle) -> Result<Option<PathBuf>, &'static str> {
    use tauri::Manager;
    use windows::{
        core::{w, HSTRING},
        Win32::{
            Foundation::ERROR_CANCELLED,
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{
                Common::COMDLG_FILTERSPEC, FileSaveDialog, IFileSaveDialog, FOS_FORCEFILESYSTEM,
                FOS_OVERWRITEPROMPT, FOS_STRICTFILETYPES, SIGDN_FILESYSPATH,
            },
        },
    };
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    let owner = app
        .get_webview_window("main")
        .ok_or("save_failed")?
        .hwnd()
        .map_err(|_| "save_failed")?;
    let choose = || -> windows::core::Result<Option<PathBuf>> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
            let _apartment = Apartment;
            let dialog: IFileSaveDialog =
                CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(
                dialog.GetOptions()?
                    | FOS_FORCEFILESYSTEM
                    | FOS_OVERWRITEPROMPT
                    | FOS_STRICTFILETYPES,
            )?;
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("HTML"),
                pszSpec: w!("*.html"),
            }])?;
            dialog.SetDefaultExtension(w!("html"))?;
            dialog.SetFileName(w!("Corral 会话.html"))?;
            match dialog.Show(Some(owner)) {
                Err(error) if error.code() == ERROR_CANCELLED.to_hresult() => return Ok(None),
                result => result?,
            }
            let name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = HSTRING::from_wide(name.as_wide()).to_os_string();
            CoTaskMemFree(Some(name.0.cast()));
            Ok(Some(path.into()))
        }
    };
    choose().map_err(|_| "save_failed")
}

#[cfg(not(windows))]
fn destination(_: tauri::AppHandle) -> Result<Option<PathBuf>, &'static str> {
    Err("unsupported_platform")
}

fn external_url(raw: &str) -> Result<Url, &'static str> {
    if raw.len() > 2048 || raw.contains(char::is_control) || raw.trim() != raw {
        return Err("invalid_url");
    }
    let url = Url::parse(raw).map_err(|_| "invalid_url")?;
    match url.scheme() {
        "http" | "https"
            if url.has_host()
                && raw.split_once(':').is_some_and(|(_, rest)| {
                    rest.starts_with("//") && !rest.starts_with("///")
                })
                && !raw.contains('\\') =>
        {
            Ok(url)
        }
        "mailto" => Ok(url),
        _ => Err("invalid_url"),
    }
}

#[tauri::command]
pub async fn open_external_link(url: String) -> Result<(), &'static str> {
    let url = external_url(&url)?;
    #[cfg(windows)]
    {
        use windows::{
            core::{w, HSTRING},
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        tauri::async_runtime::spawn_blocking(move || {
            let status = unsafe {
                ShellExecuteW(
                    None,
                    w!("open"),
                    &HSTRING::from(url.as_str()),
                    None,
                    None,
                    SW_SHOWNORMAL,
                )
            };
            if status.0 as isize <= 32 {
                Err("open_failed")
            } else {
                Ok(())
            }
        })
        .await
        .map_err(|_| "open_failed")?
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("unsupported_platform")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn listener() -> TcpListener {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        assert_ne!(listener.local_addr().unwrap().port(), 9900);
        listener
    }

    // Capture the actual headers and raw request, including the multipart file bytes.
    fn serve(response: String) -> (String, thread::JoinHandle<Vec<u8>>) {
        let socket = listener();
        let port = socket.local_addr().unwrap().port();
        let route = format!("ws://ignored:secret@localhost:{port}/ws?drop=true#fragment");
        let handle = thread::spawn(move || {
            let (mut stream, _) = socket.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut bytes = Vec::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                bytes.extend_from_slice(line.as_bytes());
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = n.trim().parse::<usize>().unwrap();
                }
            }
            let offset = bytes.len();
            bytes.resize(offset + length, 0);
            reader.read_exact(&mut bytes[offset..]).unwrap();
            stream.write_all(response.as_bytes()).unwrap();
            bytes
        });
        (route, handle)
    }

    fn ok(body: &str) -> String {
        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}", body.len())
    }

    #[test]
    fn validates_routes_session_ids_names_and_external_urls() {
        assert_eq!(
            endpoint("wss://u:p@localhost/a?q=1#bad", "/upload")
                .unwrap()
                .as_str(),
            "https://127.0.0.1/upload"
        );
        assert_eq!(
            endpoint("ws://[::1]:1234/ws", "/upload").unwrap().as_str(),
            "http://[::1]:1234/upload"
        );
        for route in [
            "ftp://host",
            "http://host",
            "ws://",
            "ws:///host",
            " ws://host",
            "ws:host/foo://bar",
            "ws://host\n",
        ] {
            assert_eq!(endpoint(route, "/upload").unwrap_err(), "invalid_route");
        }
        for id in ["", "-x", ".", "..", "a/b", "a\\b", "x\n", &"é".repeat(65)] {
            assert_eq!(
                export_url("ws://host", id, "ref").unwrap_err(),
                "invalid_session"
            );
        }
        assert_eq!(attachment_name(""), "attachment");
        assert_eq!(attachment_name(&"📝".repeat(121)), "📝".repeat(120));
        assert_eq!(attachment_name("a/\\b\"\r\n"), "a__b___");
        for bad in [
            "https://",
            "http:///foo",
            "http:foo",
            "mailto:a\n",
            "javascript:alert(1)",
            "file:///a",
            &format!("https://x/{}", "é".repeat(1020)),
        ] {
            assert_eq!(external_url(bad).unwrap_err(), "invalid_url");
        }
        for good in [
            "https://example.com",
            "http://localhost:8123/a",
            "mailto:user@example.org",
        ] {
            external_url(good).unwrap();
        }
    }

    #[tokio::test]
    async fn invalid_requests_never_contact_the_host() {
        let socket = listener();
        let route = format!("ws://{}", socket.local_addr().unwrap());
        socket.set_nonblocking(true).unwrap();
        assert_eq!(
            conversation_history(route.clone(), "t".into(), "é".repeat(2049))
                .await
                .unwrap_err(),
            "too_large"
        );
        assert_eq!(
            conversation_history(route.clone(), "".into(), "{}".into())
                .await
                .unwrap_err(),
            "unauthorized"
        );
        assert_eq!(
            upload(&route, "t", "", "", &[]).await.unwrap_err(),
            "file_size"
        );
        assert_eq!(
            upload(&route, "t", "", "", &vec![0; FILE_LIMIT + 1])
                .await
                .unwrap_err(),
            "file_size"
        );
        assert_eq!(
            upload(&route, "", "", "", &[1]).await.unwrap_err(),
            "unauthorized"
        );
        assert!(matches!(
            download_html(&route, "", "id", "ref").await,
            Err("unauthorized")
        ));
        assert!(matches!(
            download_html(&route, "t", "../bad", "ref").await,
            Err("invalid_session")
        ));
        assert_eq!(
            socket.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[tokio::test]
    async fn history_keeps_wire_bytes_and_only_returns_bounded_error_codes() {
        let (route, request) = serve(ok("unparsed 数据"));
        let body = "x".repeat(4096);
        assert_eq!(
            conversation_history(route, "t".into(), body.clone())
                .await
                .unwrap(),
            "unparsed 数据"
        );
        let wire = String::from_utf8(request.join().unwrap()).unwrap();
        assert!(wire.starts_with("POST /conversation/history HTTP/1.1\r\n"));
        assert!(
            wire.contains("authorization: Bearer t\r\n")
                && wire.contains("content-type: application/json\r\n")
        );
        assert!(wire.ends_with(&body));
        for (body, code) in [
            (r#"{"error":"busy_12"}"#, "busy_12"),
            (r#"{"error":"private: body"}"#, "http_409"),
            (r#"{"error":""}"#, "http_409"),
            (&format!(r#"{{"error":"{}"}}"#, "x".repeat(65)), "http_409"),
        ] {
            let (route, request) = serve(format!(
                "HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n{body}"
            ));
            assert_eq!(
                conversation_history(route, "t".into(), "{}".into())
                    .await
                    .unwrap_err(),
                code
            );
            request.join().unwrap();
        }
        for response in [
            "HTTP/1.1 200 OK\r\nContent-Length: 131073\r\n\r\n".into(),
            format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n20001\r\n{}\r\n0\r\n\r\n",
                "x".repeat(131073)
            ),
        ] {
            let (route, request) = serve(response);
            assert_eq!(
                conversation_history(route, "t".into(), "{}".into())
                    .await
                    .unwrap_err(),
                "too_large"
            );
            request.join().unwrap();
        }
    }

    #[tokio::test]
    async fn attachments_use_raw_file_part_and_require_absolute_paths() {
        let (route, request) = serve(ok(r#"{"path":"/home/file.txt"}"#));
        let file = [0, 255, 1, 3];
        assert_eq!(
            upload(&route, "t", "a/b", "not a mime", &file)
                .await
                .unwrap(),
            "/home/file.txt"
        );
        let bytes = request.join().unwrap();
        let wire = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
        assert!(
            wire.starts_with("post /upload http/1.1\r\n")
                && wire.contains("authorization: bearer t\r\n")
        );
        assert!(
            wire.contains("name=\"file\"; filename=\"a_b\"")
                && wire.contains("content-type: application/octet-stream")
        );
        assert!(bytes.windows(file.len()).any(|part| part == file));
        for (body, code) in [
            (r#"{"path":"relative"}"#, "invalid_path"),
            (r#"{"path":"/a\nb"}"#, "invalid_path"),
            (
                &format!(r#"{{"path":"/{}"}}"#, "z".repeat(4096)),
                "invalid_path",
            ),
            (&"x".repeat(16385), "response_size"),
        ] {
            let (route, request) = serve(ok(body));
            assert_eq!(upload(&route, "t", "", "", &file).await.unwrap_err(), code);
            request.join().unwrap();
        }
    }

    #[tokio::test]
    async fn no_request_follows_a_redirect() {
        let sink = listener();
        sink.set_nonblocking(true).unwrap();
        let reply = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{}/leak\r\nContent-Length: 0\r\n\r\n",
            sink.local_addr().unwrap()
        );
        let (route, request) = serve(reply.clone());
        assert_eq!(
            conversation_history(route, "t".into(), "{}".into())
                .await
                .unwrap_err(),
            "http_302"
        );
        request.join().unwrap();
        let (route, request) = serve(reply.clone());
        assert_eq!(
            upload(&route, "t", "file", "", &[1]).await.unwrap_err(),
            "http_302"
        );
        request.join().unwrap();
        let (route, request) = serve(reply);
        assert!(matches!(
            download_html(&route, "t", "id", "ref").await,
            Err("http_failed")
        ));
        request.join().unwrap();
        assert_eq!(
            sink.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[tokio::test]
    async fn export_is_one_shot_private_and_atomic() {
        let exports = Exports::default();
        let dest = tempfile::tempdir().unwrap();
        let target = dest.path().join("name.html");
        let html = "<html>会话</html>";
        std::fs::write(&target, "old").unwrap();
        let stale = exports.choose(target.clone()).await.unwrap();
        for keep in [false, true] {
            let choice = exports.choose(target.clone()).await.unwrap();
            let visible = serde_json::to_value(&choice).unwrap();
            assert_eq!(
                visible,
                serde_json::json!({"ticket":choice.ticket,"name":"name.html"})
            );
            assert_ne!(stale.ticket, choice.ticket);
            assert!(!exports.finish(&stale.ticket, true).await.unwrap());
            let (route, request) = serve(ok(html));
            let n = exports
                .download(&choice.ticket, &route, "t", "id ?#", "s\x1f%2&x")
                .await
                .unwrap();
            assert_eq!(n, html.len());
            let wire = String::from_utf8(request.join().unwrap()).unwrap();
            assert!(
                wire.starts_with("GET /artifacts/id%20%3F%23/export?ref=s%1F%252%26x HTTP/1.1\r\n")
            );
            assert!(wire.contains("authorization: Bearer t\r\n") && !wire.contains("range:"));
            assert_eq!(std::fs::read(&target).unwrap(), b"old");
            let path = match &exports.active.lock().await.as_ref().unwrap().stage {
                Stage::Ready(dir) => dir.path().to_owned(),
                _ => panic!("missing staged file"),
            };
            assert_eq!(
                std::fs::read(path.join(STAGED_HTML)).unwrap(),
                html.as_bytes()
            );
            assert_eq!(
                exports
                    .download(&choice.ticket, &route, "t", "id", "ref")
                    .await
                    .unwrap_err(),
                "unknown_ticket"
            );
            assert!(exports.finish(&choice.ticket, keep).await.unwrap());
            assert!(!path.exists());
            assert!(!exports.finish(&choice.ticket, true).await.unwrap());
            assert_eq!(
                std::fs::read_to_string(&target).unwrap(),
                if keep { html } else { "old" }
            );
        }
        let existing_dir = dest.path().join("existing");
        std::fs::create_dir(&existing_dir).unwrap();
        let ticket = exports.choose(existing_dir.clone()).await.unwrap().ticket;
        let (route, request) = serve(ok(html));
        exports
            .download(&ticket, &route, "t", "id", "ref")
            .await
            .unwrap();
        request.join().unwrap();
        assert_eq!(
            exports.finish(&ticket, true).await.unwrap_err(),
            "save_failed"
        );
        assert!(existing_dir.is_dir());
        assert_eq!(std::fs::read_dir(dest.path()).unwrap().count(), 2);
    }

    #[tokio::test]
    async fn export_rejects_bad_format_empty_and_excessive_responses() {
        for (response, code) in [
            (
                ok("bad").replace("text/html", "text/plain"),
                "unexpected_format",
            ),
            (ok(""), "empty"),
            (ok("").replace("Length: 0", "Length: 67108865"), "too_large"),
        ] {
            let (route, request) = serve(response);
            assert_eq!(
                download_html(&route, "t", "id", "ref").await.unwrap_err(),
                code
            );
            request.join().unwrap();
        }
    }

    #[tokio::test]
    async fn discard_interrupts_in_flight_download() {
        let exports = Exports::default();
        let dest = tempfile::tempdir().unwrap();
        let target = dest.path().join("cancel.html");
        let ticket = exports.choose(target.clone()).await.unwrap().ticket;
        let socket = listener();
        let route = format!("ws://{}", socket.local_addr().unwrap());
        let (started, waiting) = oneshot::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = socket.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            while !line.ends_with("\r\n\r\n") {
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
            }
            started.send(()).unwrap();
            assert_eq!(reader.read(&mut [0u8]).unwrap(), 0);
        });
        let (result, _) =
            tokio::join!(exports.download(&ticket, &route, "t", "id", "ref"), async {
                waiting.await.unwrap();
                assert!(exports.finish(&ticket, false).await.unwrap());
            });
        assert_eq!(result, Err("cancelled"));
        assert!(!target.exists());
        tokio::task::spawn_blocking(move || server.join().unwrap())
            .await
            .unwrap();
    }
}
