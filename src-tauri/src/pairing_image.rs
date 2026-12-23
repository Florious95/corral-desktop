use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use std::io::Cursor;
use tauri::ipc::{InvokeBody, Request};

const IMPORT_LIMIT: usize = 20 * 1024 * 1024;
const PIXEL_LIMIT: u64 = 40_000_000;
const EXPORT_LIMIT: usize = 4 * 1024 * 1024;

fn decode(bytes: &[u8]) -> Result<Vec<String>, &'static str> {
    let format = image::guess_format(bytes).map_err(|_| "image_unreadable")?;
    use ImageFormat::{Bmp, Gif, Jpeg, Png, WebP};
    if !matches!(format, Png | Jpeg | Gif | Bmp | WebP) {
        return Err("image_unreadable");
    }
    let decoder = ImageReader::with_format(Cursor::new(bytes), format)
        .into_decoder()
        .map_err(|_| "image_unreadable")?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > PIXEL_LIMIT {
        return Err("image_too_large");
    }
    let image = DynamicImage::from_decoder(decoder).map_err(|_| "image_unreadable")?;
    let mut prepared = rqrr::PreparedImage::prepare(image.into_luma8());
    let mut texts = Vec::new();
    for grid in prepared.detect_grids() {
        if let Ok((_, text)) = grid.decode() {
            if !texts.contains(&text) {
                texts.push(text);
            }
        }
    }
    Ok(texts)
}

fn import_bytes(body: &InvokeBody) -> Result<&[u8], &'static str> {
    match body {
        InvokeBody::Raw(data) if data.len() > IMPORT_LIMIT => Err("image_too_large"),
        InvokeBody::Raw(data) => Ok(data),
        _ => Err("image_unreadable"),
    }
}

#[tauri::command]
pub async fn decode_pairing_qr(request: Request<'_>) -> Result<Vec<String>, &'static str> {
    let bytes = import_bytes(request.body())?.to_vec();
    tauri::async_runtime::spawn_blocking(move || decode(&bytes))
        .await
        .map_err(|_| "image_unreadable")?
}

fn export_bytes(body: &InvokeBody) -> Result<&[u8], &'static str> {
    match body {
        InvokeBody::Raw(data)
            if data.len() <= EXPORT_LIMIT
                && image::guess_format(data).ok() == Some(ImageFormat::Png) =>
        {
            Ok(data)
        }
        _ => Err("invalid_image"),
    }
}

#[tauri::command]
pub async fn save_pairing_qr(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<bool, &'static str> {
    let bytes = export_bytes(request.body())?.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        image::load_from_memory_with_format(&bytes, ImageFormat::Png)
            .map_err(|_| "invalid_image")?;
        #[cfg(windows)]
        {
            use tauri::Manager;
            let window = app.get_webview_window("main").ok_or("save_failed")?;
            let owner = window.hwnd().map_err(|_| "save_failed")?;
            let Some(path) = win::destination(owner).map_err(|_| "save_failed")? else {
                return Ok(false);
            };
            write_private(&path, &bytes).map_err(|_| "save_failed")?;
            Ok(true)
        }
        #[cfg(not(windows))]
        {
            let _ = app;
            Err("unsupported_platform")
        }
    })
    .await
    .map_err(|_| "save_failed")?
}

#[cfg(any(windows, test))]
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    let nonce = getrandom::u64().map_err(|_| std::io::ErrorKind::Other)?;
    let temp = path.with_file_name(format!(".corral-{nonce:016x}.tmp"));
    #[cfg(windows)]
    let mut file = win::private_file(&temp)?;
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)?
    };
    // Only remove the file after exclusive creation succeeded. Drop the handle before rename or cleanup.
    let result = (|| {
        #[cfg(windows)]
        win::require_private(&file)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

#[cfg(windows)]
mod win {
    use std::ffi::OsString;
    use std::fs::File;
    use std::mem::{size_of, size_of_val};
    use std::os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle},
    };
    use std::path::{Path, PathBuf};
    use windows::{
        core::{w, Owned, HSTRING},
        Win32::{
            Foundation::{ERROR_CANCELLED, GENERIC_READ, GENERIC_WRITE, HANDLE, HWND},
            Security::*,
            Storage::FileSystem::{
                CreateFileW, CREATE_NEW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_MODE,
            },
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
                },
                SystemServices::{ACCESS_ALLOWED_ACE_TYPE, SECURITY_DESCRIPTOR_REVISION},
                Threading::{GetCurrentProcess, OpenProcessToken},
            },
            UI::Shell::{
                Common::COMDLG_FILTERSPEC, FileSaveDialog, IFileSaveDialog, FOS_FORCEFILESYSTEM,
                FOS_OVERWRITEPROMPT, FOS_STRICTFILETYPES, SIGDN_FILESYSPATH,
            },
        },
    };

    pub fn destination(owner: HWND) -> windows::core::Result<Option<PathBuf>> {
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) {
                unsafe { CoUninitialize() }
            }
        }

        // COM objects, returned string and apartment all belong to this worker thread.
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
                pszName: w!("PNG"),
                pszSpec: w!("*.png"),
            }])?;
            dialog.SetDefaultExtension(w!("png"))?;
            dialog.SetFileName(w!("Corral-Pairing.png"))?;
            match dialog.Show(Some(owner)) {
                Err(error) if error.code() == ERROR_CANCELLED.to_hresult() => return Ok(None),
                result => result?,
            }
            let name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = OsString::from_wide(name.as_wide());
            CoTaskMemFree(Some(name.0.cast()));
            Ok(Some(path.into()))
        }
    }

    // Both Win32 structures have a variable-length SID following the fixed fields.
    #[repr(C)]
    struct User {
        token: TOKEN_USER,
        sid: [u8; SECURITY_MAX_SID_SIZE as usize],
    }
    #[repr(C)]
    struct AccessList {
        acl: ACL,
        entry: ACCESS_ALLOWED_ACE,
        sid: [u8; SECURITY_MAX_SID_SIZE as usize],
    }

    fn current_user() -> std::io::Result<Box<User>> {
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
            let token = Owned::new(token);
            // Keep the allocation stable: User.Sid points inside this buffer.
            let mut user: Box<User> = Box::new(std::mem::zeroed());
            GetTokenInformation(
                *token,
                TokenUser,
                Some((&raw mut *user).cast()),
                size_of::<User>() as u32,
                &mut 0,
            )?;
            Ok(user)
        }
    }

    pub fn private_file(path: &Path) -> std::io::Result<File> {
        let user = current_user()?;
        unsafe {
            let mut list: AccessList = std::mem::zeroed();
            InitializeAcl(
                &raw mut list.acl,
                size_of::<AccessList>() as u32,
                ACL_REVISION,
            )?;
            AddAccessAllowedAce(
                &raw mut list.acl,
                ACL_REVISION,
                FILE_ALL_ACCESS.0,
                user.token.User.Sid,
            )?;
            let mut descriptor = SECURITY_DESCRIPTOR::default();
            let sd = PSECURITY_DESCRIPTOR((&raw mut descriptor).cast());
            InitializeSecurityDescriptor(sd, SECURITY_DESCRIPTOR_REVISION)?;
            SetSecurityDescriptorDacl(sd, true, Some(&list.acl), false)?;
            SetSecurityDescriptorControl(sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED)?;
            let attrs = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0,
                ..Default::default()
            };
            let handle = CreateFileW(
                &HSTRING::from(path.as_os_str()),
                (GENERIC_WRITE | GENERIC_READ).0,
                FILE_SHARE_MODE(0),
                Some(&attrs),
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )?;
            Ok(File::from_raw_handle(handle.0))
        }
    }

    pub fn require_private(file: &File) -> std::io::Result<()> {
        // Fail before writing secrets if the filesystem ignored or modified our DACL.
        #[repr(C)]
        struct Descriptor {
            header: SECURITY_DESCRIPTOR_RELATIVE,
            list: AccessList,
        }
        let denied = std::io::ErrorKind::PermissionDenied;
        unsafe {
            let mut data: Descriptor = std::mem::zeroed();
            let sd = PSECURITY_DESCRIPTOR((&raw mut data).cast());
            GetKernelObjectSecurity(
                HANDLE(file.as_raw_handle()),
                DACL_SECURITY_INFORMATION.0,
                Some(sd),
                size_of_val(&data) as u32,
                &mut 0,
            )?;
            let mut present = false.into();
            let mut acl = std::ptr::null_mut();
            GetSecurityDescriptorDacl(sd, &mut present, &mut acl, &mut false.into())?;
            if !data.header.Control.contains(SE_DACL_PROTECTED)
                || !present.as_bool()
                || acl.is_null()
                || (*acl).AceCount != 1
            {
                return Err(denied.into());
            }
            let mut ace = std::ptr::null_mut();
            GetAce(acl, 0, &mut ace)?;
            let entry = ace.cast::<ACCESS_ALLOWED_ACE>();
            if (*entry).Header.AceType as u32 != ACCESS_ALLOWED_ACE_TYPE
                || (*entry).Header.AceFlags != 0
                || (*entry).Mask != FILE_ALL_ACCESS.0
            {
                return Err(denied.into());
            }
            let user = current_user()?;
            EqualSid(
                PSID((&raw mut (*entry).SidStart).cast()),
                user.token.User.Sid,
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayImage, Luma};
    use std::fs;

    fn qr(data: &[u8]) -> GrayImage {
        qrcode::QrCode::new(data)
            .unwrap()
            .render::<Luma<u8>>()
            .module_dimensions(8, 8)
            .build()
    }

    fn encode(image: GrayImage, format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        let rgb = DynamicImage::ImageLuma8(image).into_rgb8();
        DynamicImage::ImageRgb8(rgb)
            .write_to(&mut out, format)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn raw_binary_only_and_independent_byte_limits() {
        let json = InvokeBody::Json(serde_json::json!([1, 2, 3]));
        assert_eq!(import_bytes(&json).unwrap_err(), "image_unreadable");
        assert_eq!(export_bytes(&json).unwrap_err(), "invalid_image");
        assert_eq!(
            import_bytes(&InvokeBody::Raw(vec![0; IMPORT_LIMIT + 1])).unwrap_err(),
            "image_too_large"
        );
        assert!(import_bytes(&InvokeBody::Raw(vec![0; IMPORT_LIMIT])).is_ok());
        let mut png = encode(qr(b"x"), ImageFormat::Png);
        png.resize(EXPORT_LIMIT + 1, 0);
        assert_eq!(
            export_bytes(&InvokeBody::Raw(png)).unwrap_err(),
            "invalid_image"
        );
        let other = encode(qr(b"x"), ImageFormat::Jpeg);
        assert_eq!(
            export_bytes(&InvokeBody::Raw(other)).unwrap_err(),
            "invalid_image"
        );
    }

    #[test]
    fn rejects_pixel_bomb_before_decoding_missing_data() {
        let mut bmp = encode(GrayImage::new(1, 1), ImageFormat::Bmp);
        bmp[18..22].copy_from_slice(&8001u32.to_le_bytes());
        bmp[22..26].copy_from_slice(&5000u32.to_le_bytes());
        assert_eq!(decode(&bmp).unwrap_err(), "image_too_large");
        assert_eq!(
            decode(b"\x89PNG\r\n\x1a\nbroken").unwrap_err(),
            "image_unreadable"
        );
        assert!(decode(&encode(GrayImage::new(80, 80), ImageFormat::Png))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn detects_by_content_and_returns_unparsed_utf8() {
        let text = r#"{"v":1,"name":"测试主机","host_id":"demo_001","token":"example","url":"ws://127.0.0.1:12345/ws"}"#;
        for format in [
            ImageFormat::Png,
            ImageFormat::Jpeg,
            ImageFormat::Gif,
            ImageFormat::Bmp,
            ImageFormat::WebP,
        ] {
            let data = encode(qr(text.as_bytes()), format);
            assert_eq!(decode(&data).unwrap(), [text], "{format:?}");
        }
    }

    #[test]
    fn gif_uses_only_its_first_frame() {
        let mut data = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut data);
            for payload in ["first", "later"] {
                let image = DynamicImage::ImageLuma8(qr(payload.as_bytes())).into_rgba8();
                encoder.encode_frame(image::Frame::new(image)).unwrap();
            }
        }
        assert_eq!(decode(&data).unwrap(), ["first"]);
    }

    #[test]
    fn skips_non_utf8_and_preserves_first_occurrences() {
        let (w, h) = qr(b"abc").dimensions();
        let mut page = GrayImage::from_pixel(4 * w, h, Luma([255]));
        for (i, value) in [b"one", b"\xff\xfe\x80", b"two", b"one"]
            .into_iter()
            .enumerate()
        {
            image::imageops::replace(&mut page, &qr(value), (i as u32 * w).into(), 0);
        }
        let texts = decode(&encode(page, ImageFormat::Png)).unwrap();
        assert_eq!(texts, ["one", "two"]);
    }

    #[test]
    fn replaces_atomically_and_cleans_up_failed_rename() {
        let dir = std::env::temp_dir().join(format!("corral-png-{}", getrandom::u64().unwrap()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("原图.png");
        fs::write(&path, b"old").unwrap();
        let png = InvokeBody::Raw(encode(qr(b"roundtrip"), ImageFormat::Png));
        write_private(&path, export_bytes(&png).unwrap()).unwrap();
        assert_eq!(decode(&fs::read(&path).unwrap()).unwrap(), ["roundtrip"]);
        #[cfg(windows)]
        win::require_private(&fs::File::open(&path).unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let blocked = dir.join("blocked");
        fs::create_dir(&blocked).unwrap();
        let original = blocked.join("original");
        fs::write(&original, b"old").unwrap();
        assert!(write_private(&blocked, b"new").is_err());
        assert_eq!(fs::read(&original).unwrap(), b"old");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }
}
