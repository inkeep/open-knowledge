use std::io;
use std::path::Path;

#[derive(Debug, PartialEq, Eq)]
pub struct FileIdentity {
    pub final_path: String,
    pub volume_serial: u64,
    pub file_index: u64,
}

#[cfg(any(windows, test))]
pub fn strip_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        path.to_owned()
    }
}

#[cfg(windows)]
pub fn os_error_code(error: &io::Error) -> Option<String> {
    use windows_sys::Win32::Foundation::{
        ERROR_CANT_RESOLVE_FILENAME, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
    };

    let code = u32::try_from(error.raw_os_error()?).ok()?;
    Some(match code {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => "ENOENT".to_owned(),
        ERROR_CANT_RESOLVE_FILENAME => "ELOOP".to_owned(),
        _ => format!("WIN32_ERROR_{code}"),
    })
}

#[cfg(not(windows))]
pub fn os_error_code(_error: &io::Error) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn identify(_path: &Path) -> io::Result<FileIdentity> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "file identity by path is implemented on Windows only",
    ))
}

#[cfg(windows)]
pub fn handle_info(
    file: &std::fs::File,
) -> io::Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

#[cfg(windows)]
pub fn identify(path: &Path) -> io::Result<FileIdentity> {
    use std::fs::OpenOptions;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_FLAG_BACKUP_SEMANTICS, FILE_NAME_NORMALIZED,
        FILE_READ_ATTRIBUTES, VOLUME_NAME_DOS,
    };

    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let handle = file.as_raw_handle();

    let mut buffer: Vec<u16> = vec![0; 512];
    let length = loop {
        let written = unsafe {
            GetFinalPathNameByHandleW(
                handle,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
            )
        } as usize;
        if written == 0 {
            return Err(io::Error::last_os_error());
        }
        if written < buffer.len() {
            break written;
        }
        buffer.resize(written + 1, 0);
    };
    let final_path = std::ffi::OsString::from_wide(&buffer[..length])
        .into_string()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "final path is not Unicode"))?;

    let info = handle_info(&file)?;

    Ok(FileIdentity {
        final_path: strip_verbatim_prefix(&final_path),
        volume_serial: u64::from(info.dwVolumeSerialNumber),
        file_index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_paths_lose_the_verbatim_prefix() {
        assert_eq!(
            strip_verbatim_prefix(r"\\?\C:\Users\me\notes.txt"),
            r"C:\Users\me\notes.txt"
        );
    }

    #[test]
    fn unc_paths_keep_their_double_backslash() {
        assert_eq!(
            strip_verbatim_prefix(r"\\?\UNC\server\share\notes.txt"),
            r"\\server\share\notes.txt"
        );
    }

    #[test]
    fn plain_paths_are_unchanged() {
        assert_eq!(strip_verbatim_prefix(r"C:\notes.txt"), r"C:\notes.txt");
    }

    #[cfg(windows)]
    #[test]
    fn only_a_missing_file_or_folder_or_an_unresolvable_name_reads_as_moved() {
        use windows_sys::Win32::Foundation::{
            ERROR_ACCESS_DENIED, ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME,
            ERROR_CANT_RESOLVE_FILENAME, ERROR_FILE_NOT_FOUND, ERROR_INVALID_DRIVE,
            ERROR_PATH_NOT_FOUND,
        };
        let code = |error: u32| os_error_code(&io::Error::from_raw_os_error(error as i32));

        assert_eq!(code(ERROR_FILE_NOT_FOUND).as_deref(), Some("ENOENT"));
        assert_eq!(code(ERROR_PATH_NOT_FOUND).as_deref(), Some("ENOENT"));
        assert_eq!(code(ERROR_CANT_RESOLVE_FILENAME).as_deref(), Some("ELOOP"));
        for kept in [
            ERROR_BAD_NETPATH,
            ERROR_BAD_NET_NAME,
            ERROR_INVALID_DRIVE,
            ERROR_ACCESS_DENIED,
        ] {
            assert_eq!(code(kept), Some(format!("WIN32_ERROR_{kept}")));
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn identity_is_refused_off_windows() {
        let error = identify(Path::new("/")).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Unsupported);
    }
}
