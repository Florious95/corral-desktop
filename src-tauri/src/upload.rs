use serde::{Deserialize, Serialize};
use tauri::Manager;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "macos")]
use objc::{class, msg_send, sel, sel_impl};
#[cfg(target_os = "macos")]
use objc::runtime::Object;
#[cfg(target_os = "macos")]
use std::ffi::CStr;

#[derive(Debug, Serialize)]
pub struct ClipboardImage {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Deserialize)]
struct UploadResponse { path: String }

fn scrub_url(url: &str) -> String {
    let no_query = url.split(['?', '#']).next().unwrap_or(url);
    if let Some(scheme) = no_query.find("://") {
        let head = &no_query[..scheme + 3];
        let rest = &no_query[scheme + 3..];
        let host = rest.rsplit_once('@').map(|(_, h)| h).unwrap_or(rest);
        return format!("{head}{host}");
    }
    "<invalid-url>".to_string()
}

fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("image");
    let clean: String = base.chars().map(|c| if c == '\r' || c == '\n' || c == '"' { '_' } else { c }).collect();
    if clean.is_empty() { "image".to_string() } else { clean }
}

fn multipart(filename: &str, mime: &str, bytes: &[u8], boundary: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 256);
    out.extend_from_slice(format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: {mime}\r\n\r\n",
        safe_filename(filename)
    ).as_bytes());
    out.extend_from_slice(bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

fn normalize_upload_url(url: &str) -> String {
    if let Some(rest) = url.strip_prefix("http://localhost:") {
        format!("http://127.0.0.1:{rest}")
    } else if let Some(rest) = url.strip_prefix("https://localhost:") {
        format!("https://127.0.0.1:{rest}")
    } else if url == "http://localhost/upload" {
        "http://127.0.0.1/upload".to_string()
    } else if url == "https://localhost/upload" {
        "https://127.0.0.1/upload".to_string()
    } else {
        url.to_string()
    }
}

fn upload_once<F>(url: &str, token: &str, filename: &str, mime: &str, bytes: &[u8], mut log: F) -> Result<String, String>
where F: FnMut(&str, Option<u16>, Option<&str>, Option<&str>) {
    if bytes.is_empty() { return Err("invalid_file: empty image".to_string()); }
    let boundary = format!("CorralBoundary{}", unix_ms());
    let body = multipart(filename, mime, bytes, &boundary);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .build();
    let normalized_url = normalize_upload_url(url);
    let safe_url = scrub_url(&normalized_url);
    log(&safe_url, None, None, None);
    let request = agent.request("POST", &normalized_url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", &format!("multipart/form-data; boundary={boundary}"));
    let response = match request.send_bytes(&body) {
        Ok(r) => r,
        Err(ureq::Error::Status(status, response)) => {
            let code = if status == 401 { "unauthorized" } else { "http_status" };
            log(&safe_url, Some(status), Some(code), None);
            let _ = response.into_string();
            return Err(format!("{code}: HTTP {status}"));
        }
        Err(ureq::Error::Transport(err)) => {
            log(&safe_url, None, Some("unreachable"), Some(&err.to_string()));
            return Err("unreachable: daemon unavailable".to_string());
        }
    };
    let status = response.status();
    let text = response.into_string().map_err(|e| format!("invalid_response: {e}"))?;
    let parsed: UploadResponse = serde_json::from_str(&text)
        .map_err(|_| "invalid_response: upload response is not JSON".to_string())?;
    if !is_absolute_upload_path(&parsed.path) {
        return Err("invalid_response: upload path is not absolute".to_string());
    }
    log(&safe_url, Some(status), Some("ok"), None);
    Ok(parsed.path)
}

fn is_absolute_upload_path(path: &str) -> bool {
    if path.starts_with('/') || Path::new(path).is_absolute() {
        return true;
    }
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn unix_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

fn append_log(app: &tauri::AppHandle, url: &str, status: Option<u16>, code: Option<&str>, exception: Option<&str>) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("upload.log");
    let line = format!("time={} attempt=1 url={} status={} exception={} info={}\n",
        unix_ms(), url, status.map_or("none".to_string(), |x| x.to_string()),
        code.unwrap_or("none"), exception.unwrap_or("none").replace(['\r', '\n'], " "));
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = file.metadata() {
                let mut perms = meta.permissions();
                perms.set_mode(0o600);
                let _ = fs::set_permissions(&path, perms);
            }
        }
    }
}

#[tauri::command]
pub fn upload_http(app: tauri::AppHandle, url: String, token: String, filename: String, mime: String, bytes: Vec<u8>) -> Result<String, String> {
    upload_once(&url, &token, &filename, &mime, &bytes,
        |safe_url, status, code, info| append_log(&app, safe_url, status, code, info))
}

#[tauri::command]
pub fn read_clipboard_image() -> Result<Option<ClipboardImage>, String> {
    #[cfg(target_os = "macos")]
    { return read_macos_clipboard(); }
    #[cfg(target_os = "windows")]
    { return read_windows_clipboard_image(); }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    { Err("unsupported_platform: clipboard image reader is unavailable".to_string()) }
}

#[cfg(target_os = "windows")]
fn read_windows_clipboard_image() -> Result<Option<ClipboardImage>, String> {
    // Keep the command available on Windows without pulling a Win32 clipboard
    // dependency into the desktop bundle. A future native reader can replace
    // this isolated implementation without changing the invoke contract.
    Err("unsupported_platform: clipboard image reader is not implemented on Windows".to_string())
}

#[cfg(target_os = "macos")]
fn read_macos_clipboard() -> Result<Option<ClipboardImage>, String> {
    let formats = [("public.png", "image/png", "clipboard.png"), ("public.jpeg", "image/jpeg", "clipboard.jpg"), ("public.tiff", "image/tiff", "clipboard.tiff")];
    unsafe {
        let pb: *mut Object = msg_send![class!(NSPasteboard), generalPasteboard];
        if pb.is_null() { return Err("clipboard_unavailable: pasteboard unavailable".to_string()); }
        for (ut_type, mime, name) in formats {
            let c = std::ffi::CString::new(ut_type).unwrap();
            let s: *mut Object = msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()];
            let data: *mut Object = msg_send![pb, dataForType: s];
            if data.is_null() { continue; }
            let len: usize = msg_send![data, length];
            let ptr: *const u8 = msg_send![data, bytes];
            if ptr.is_null() || len == 0 { continue; }
            return Ok(Some(ClipboardImage { name: name.to_string(), mime: mime.to_string(), bytes: std::slice::from_raw_parts(ptr, len).to_vec() }));
        }
    }
    Ok(None)
}

/// Preserve the order and spelling from the system clipboard.
#[cfg_attr(windows, tauri::command(async))]
#[cfg_attr(not(windows), tauri::command)]
pub fn read_clipboard_files() -> Result<Option<Vec<String>>, String> {
    #[cfg(target_os = "macos")]
    { return read_macos_clipboard_files(); }
    #[cfg(target_os = "windows")]
    { return read_windows_clipboard_files(); }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    { Err("unsupported_platform: clipboard file reader is unavailable".to_string()) }
}

#[cfg(target_os = "windows")]
fn read_windows_clipboard_files() -> Result<Option<Vec<String>>, String> {
    use windows::Win32::{
        System::{
            DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard},
            Ole::CF_HDROP,
        },
        UI::Shell::{DragQueryFileW, HDROP},
    };

    struct Clipboard;
    impl Drop for Clipboard {
        fn drop(&mut self) {
            unsafe { let _ = CloseClipboard(); }
        }
    }

    let deadline = std::time::Instant::now() + Duration::from_millis(200);
    let retry = Duration::from_millis(10);
    while unsafe { OpenClipboard(None) }.is_err() {
        if std::time::Instant::now() + retry >= deadline {
            return Err("clipboard_unavailable".into());
        }
        std::thread::sleep(retry);
    }
    let _clipboard = Clipboard;
    let format = u32::from(CF_HDROP.0);
    // Windows owns the handle until CloseClipboard. In particular, never call DragFinish.
    unsafe {
        if IsClipboardFormatAvailable(format).is_err() {
            return Ok(None);
        }
        let handle = GetClipboardData(format).map_err(|_| "invalid_file_list")?;
        drop_paths(|index, buffer| DragQueryFileW(HDROP(handle.0), index, buffer))
    }
}

#[cfg(any(windows, test))]
fn drop_paths(
    mut query: impl FnMut(u32, Option<&mut [u16]>) -> u32,
) -> Result<Option<Vec<String>>, String> {
    let mut paths = Vec::new();
    for index in 0..query(u32::MAX, None) {
        let len = query(index, None);
        if len == 0 || len == u32::MAX {
            return Err("invalid_file_list".into());
        }
        let mut buffer = vec![0; len as usize + 1];
        if query(index, Some(&mut buffer)) != len {
            return Err("invalid_file_list".into());
        }
        paths.push(String::from_utf16(&buffer[..len as usize]).map_err(|_| "invalid_file_list")?);
    }
    Ok((!paths.is_empty()).then_some(paths))
}

#[cfg(target_os = "macos")]
fn read_macos_clipboard_files() -> Result<Option<Vec<String>>, String> {
    unsafe {
        let pb: *mut Object = msg_send![class!(NSPasteboard), generalPasteboard];
        if pb.is_null() { return Err("clipboard_unavailable: pasteboard unavailable".to_string()); }

        let classes: *mut Object = msg_send![class!(NSArray), arrayWithObject: class!(NSURL) as *const _ as *mut Object];
        let key_c = std::ffi::CString::new("NSPasteboardURLReadingFileURLsOnlyKey").unwrap();
        let key: *mut Object = msg_send![class!(NSString), stringWithUTF8String: key_c.as_ptr()];
        let yes: *mut Object = msg_send![class!(NSNumber), numberWithBool: true];
        let options: *mut Object = msg_send![class!(NSDictionary), dictionaryWithObject: yes forKey: key];
        let urls: *mut Object = msg_send![pb, readObjectsForClasses: classes options: options];
        if urls.is_null() { return Ok(None); }

        let count: usize = msg_send![urls, count];
        let mut paths = Vec::with_capacity(count);
        for index in 0..count {
            let url: *mut Object = msg_send![urls, objectAtIndex: index];
            if url.is_null() { continue; }
            let is_file: bool = msg_send![url, isFileURL];
            if !is_file { continue; }
            let path_obj: *mut Object = msg_send![url, path];
            if path_obj.is_null() { continue; }
            let utf8: *const std::os::raw::c_char = msg_send![path_obj, UTF8String];
            if utf8.is_null() { continue; }
            let path = CStr::from_ptr(utf8).to_string_lossy().into_owned();
            if path.starts_with('/') { paths.push(path); }
        }
        Ok((!paths.is_empty()).then_some(paths))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn files(entries: &[Vec<u16>]) -> Result<Option<Vec<String>>, String> {
        drop_paths(|index, buffer| {
            if index == u32::MAX { return entries.len() as u32; }
            let units = &entries[index as usize];
            if let Some(buffer) = buffer {
                assert_eq!(buffer.len(), units.len() + 1);
                buffer[..units.len()].copy_from_slice(units);
            }
            units.len() as u32
        })
    }

    #[test]
    fn drop_list_preserves_order_duplicates_unicode_and_long_paths() {
        let long = format!("C:\\{}\\文档 📂.txt", "a\\".repeat(180));
        let expected = [long.as_str(), r"D:/Some File", long.as_str()];
        let entries = expected.map(|s| s.encode_utf16().collect());
        assert_eq!(files(&entries).unwrap().unwrap(), expected);
        assert_eq!(files(&[]).unwrap(), None);
    }

    #[test]
    fn drop_list_rejects_the_whole_batch_on_invalid_utf16_or_short_read() {
        assert_eq!(files(&[vec![65], vec![0xD800]]).unwrap_err(), "invalid_file_list");
        assert_eq!(drop_paths(|_, buffer| u32::from(buffer.is_none())).unwrap_err(), "invalid_file_list");
    }

    fn server(response: &'static str, check_request: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            loop {
                let n = stream.read(&mut chunk).unwrap();
                if n == 0 { break; }
                request.extend_from_slice(&chunk[..n]);
                let Some(header_end) = request.windows(4).position(|x| x == b"\r\n\r\n").map(|x| x + 4) else { continue; };
                let headers = String::from_utf8_lossy(&request[..header_end]);
                let length = headers.lines().find_map(|line| line.strip_prefix("Content-Length:")?.trim().parse::<usize>().ok()).unwrap_or(0);
                if request.len() >= header_end + length { break; }
            }
            if check_request {
                let request = String::from_utf8_lossy(&request);
                assert!(request.contains("Authorization: Bearer test-token"));
                assert!(request.contains("multipart/form-data"));
            }
            stream.write_all(response.as_bytes()).unwrap();
        });
        format!("http://{addr}/upload")
    }

    #[test]
    fn upload_http_sends_multipart_and_returns_absolute_path() {
        let url = server("HTTP/1.1 200 OK\r\nContent-Length: 25\r\n\r\n{\"path\":\"/tmp/image.png\"}", true);
        let path = upload_once(&url, "test-token", "x.png", "image/png", b"PNG", |_, _, _, _| {}).unwrap();
        assert_eq!(path, "/tmp/image.png");
    }

    #[test]
    fn upload_path_accepts_posix_and_windows_absolute_paths() {
        assert!(is_absolute_upload_path("/tmp/image.png"));
        assert!(is_absolute_upload_path("C:\\\\tmp\\\\image.png"));
        assert!(is_absolute_upload_path("d:/tmp/image.png"));
        assert!(!is_absolute_upload_path("tmp/image.png"));
        assert!(!is_absolute_upload_path("C:image.png"));
    }

    #[test]
    fn upload_http_maps_401_to_unauthorized() {
        let url = server("HTTP/1.1 401 Unauthorized\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx", false);
        let err = upload_once(&url, "test-token", "x.png", "image/png", b"PNG", |_, _, _, _| {}).unwrap_err();
        assert!(err.starts_with("unauthorized:"));
    }

    #[test]
    fn normalize_upload_url_converts_localhost_to_ipv4() {
        assert_eq!(normalize_upload_url("http://localhost:9900/upload"), "http://127.0.0.1:9900/upload");
        assert_eq!(normalize_upload_url("https://localhost:9900/upload"), "https://127.0.0.1:9900/upload");
        assert_eq!(normalize_upload_url("http://127.0.0.1:9900/upload"), "http://127.0.0.1:9900/upload");
        assert_eq!(normalize_upload_url("http://192.168.1.100:9900/upload"), "http://192.168.1.100:9900/upload");
    }

    #[test]
    fn upload_http_maps_connection_failure_to_unreachable() {
        assert!(upload_once("http://127.0.0.1:1/upload", "test-token", "x.png", "image/png", b"PNG", |_, _, _, _| {}).unwrap_err().starts_with("unreachable:"));
    }
}
