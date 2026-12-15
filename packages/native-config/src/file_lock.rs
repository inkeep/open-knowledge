use std::fs::{File, OpenOptions};
use std::path::Path;

pub struct FileLease {
    file: Option<File>,
}

#[cfg(not(windows))]
fn try_lock_exclusive(file: &File) -> Result<(), String> {
    use std::fs::TryLockError;
    file.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => "FILE_LOCKED".to_string(),
        TryLockError::Error(error) => error.to_string(),
    })
}

// STOP: on Windows a whole-file exclusive lock also blocks every read of the
// file, including this process's own other handles, so the lock lives on one
// byte far past any content the file will ever hold. Peers keep reading the
// metadata while the lease is held, exactly as on Unix, and byte-range locks
// still exclude one another. LockFileEx locks release when the handle closes.
#[cfg(windows)]
fn try_lock_exclusive(file: &File) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION;
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    overlapped.Anonymous.Anonymous.Offset = 0xFFFF_FFFE;
    overlapped.Anonymous.Anonymous.OffsetHigh = 0xFFFF_FFFF;
    let locked = unsafe {
        LockFileEx(
            file.as_raw_handle() as _,
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if locked != 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
        return Err("FILE_LOCKED".to_string());
    }
    Err(error.to_string())
}

impl FileLease {
    pub fn acquire(path: &Path) -> Result<Self, String> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .map_err(|error| error.to_string())?;
        try_lock_exclusive(&file)?;
        Ok(Self { file: Some(file) })
    }

    pub fn release(&mut self) {
        self.file.take();
    }
}

#[cfg(test)]
mod tests {
    use super::FileLease;
    use std::fs;

    #[test]
    fn separate_handles_exclude_one_another_until_release() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.lock");
        fs::write(&path, "").unwrap();
        let mut first = FileLease::acquire(&path).unwrap();
        assert_eq!(FileLease::acquire(&path).err().unwrap(), "FILE_LOCKED");
        first.release();
        let second = FileLease::acquire(&path).unwrap();
        drop(second);
        assert!(FileLease::acquire(&path).is_ok());
    }

    #[test]
    fn acquisition_never_creates_or_truncates_a_file() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.lock");
        assert!(FileLease::acquire(&path).is_err());
        assert!(!path.exists());
        fs::write(&path, "metadata").unwrap();
        let _lease = FileLease::acquire(&path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "metadata");
    }
}
