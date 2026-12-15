use napi::bindgen_prelude::{AsyncTask, BigInt};
use napi::{Env, Result, Task};
use napi_derive::napi;

#[napi(object)]
#[derive(PartialEq)]
pub struct PlacedFileVersion {
    pub dev: BigInt,
    pub ino: BigInt,
    pub size: BigInt,
    pub mtime_ns: BigInt,
    pub ctime_ns: BigInt,
}

#[napi(object)]
pub struct ObservedFile {
    pub path: String,
    pub version: PlacedFileVersion,
}

pub struct ComparePlacedCopy {
    source: ObservedFile,
    destination: ObservedFile,
}

impl Task for ComparePlacedCopy {
    type Output = Option<PlacedFileVersion>;
    type JsValue = Option<PlacedFileVersion>;

    fn compute(&mut self) -> Result<Self::Output> {
        compare(&self.source, &self.destination).map_err(napi::Error::from)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(ts_return_type = "Promise<PlacedFileVersion | null>")]
pub fn verify_placed_copy(
    source: ObservedFile,
    destination: ObservedFile,
) -> AsyncTask<ComparePlacedCopy> {
    AsyncTask::new(ComparePlacedCopy {
        source,
        destination,
    })
}

#[cfg(not(windows))]
fn compare(_: &ObservedFile, _: &ObservedFile) -> std::io::Result<Option<PlacedFileVersion>> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Windows file comparison is unavailable on this platform",
    ))
}

#[cfg(windows)]
#[derive(PartialEq, Eq)]
struct HandleVersion {
    dev: u32,
    ino: u64,
    size: u64,
    last_write_ticks: i64,
    change_ticks: i64,
}

#[cfg(windows)]
impl HandleVersion {
    fn node_version(&self) -> PlacedFileVersion {
        fn node_time_ns(ticks: i64) -> BigInt {
            let unix_ticks = i128::from(ticks) - 116_444_736_000_000_000;
            let seconds = unix_ticks.div_euclid(10_000_000) as u32;
            let nanos = unix_ticks.rem_euclid(10_000_000) as u64 * 100;
            (u64::from(seconds) * 1_000_000_000 + nanos).into()
        }
        PlacedFileVersion {
            dev: u64::from(self.dev).into(),
            ino: node_ino(self.ino),
            size: self.size.into(),
            mtime_ns: node_time_ns(self.last_write_ticks),
            ctime_ns: node_time_ns(self.change_ticks),
        }
    }
}

#[cfg(any(windows, test))]
fn node_ino(ino: u64) -> BigInt {
    ino.cast_signed().into()
}

#[cfg(windows)]
fn version(file: &std::fs::File) -> std::io::Result<Option<HandleVersion>> {
    use std::io;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandleEx, GetFileType, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_TYPE_DISK, FILE_TYPE_UNKNOWN,
    };

    let handle = file.as_raw_handle();
    match unsafe { GetFileType(handle) } {
        FILE_TYPE_DISK => (),
        FILE_TYPE_UNKNOWN => return Err(io::Error::last_os_error()),
        _ => return Ok(None),
    }
    let info = crate::file_identity::handle_info(file)?;
    if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            && !file.metadata()?.is_file())
    {
        return Ok(None);
    }
    let mut basic = FILE_BASIC_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&raw mut basic).cast(),
            std::mem::size_of_val(&basic) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let high_low = |high: u32, low: u32| (u64::from(high) << 32) | u64::from(low);
    Ok(Some(HandleVersion {
        dev: info.dwVolumeSerialNumber,
        ino: high_low(info.nFileIndexHigh, info.nFileIndexLow),
        size: high_low(info.nFileSizeHigh, info.nFileSizeLow),
        last_write_ticks: basic.LastWriteTime,
        change_ticks: basic.ChangeTime,
    }))
}

#[cfg(windows)]
fn compare(
    source: &ObservedFile,
    destination: &ObservedFile,
) -> std::io::Result<Option<PlacedFileVersion>> {
    use std::fs::File;
    use std::io::{ErrorKind, Read};
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

    let mut options = File::options();
    options
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let mut original = options.open(&source.path)?;
    let mut placed = options.open(&destination.path)?;
    let Some(arrival) = version(&placed)? else {
        return Ok(None);
    };
    let destination_version = arrival.node_version();
    if destination_version != destination.version || destination_version.size != source.version.size
    {
        return Ok(None);
    }
    let Some(origin) = version(&original)? else {
        return Ok(None);
    };
    if origin.node_version() != source.version {
        return Ok(None);
    }

    let mut left = [0; 64 * 1024];
    let mut right = [0; 64 * 1024];
    let mut remaining = arrival.size;
    while remaining != 0 {
        let len = remaining.min(left.len() as u64) as usize;
        match original
            .read_exact(&mut left[..len])
            .and_then(|()| placed.read_exact(&mut right[..len]))
        {
            Ok(()) => (),
            Err(error) if error.kind() == ErrorKind::UnexpectedEof => return Ok(None),
            Err(error) => return Err(error),
        }
        if left[..len] != right[..len] {
            return Ok(None);
        }
        remaining -= len as u64;
    }
    if version(&original)?.as_ref() != Some(&origin) || version(&placed)?.as_ref() != Some(&arrival)
    {
        return Ok(None);
    }
    Ok(Some(destination_version))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_id_with_its_high_bit_set_projects_to_the_signed_inode_node_reports() {
        assert_eq!(node_ino(0x8000_0000_0000_0001), BigInt::from(i64::MIN + 1));
        assert_eq!(node_ino(u64::MAX), BigInt::from(-1_i64));
        assert_eq!(node_ino(42), BigInt::from(42_i64));
    }
}
