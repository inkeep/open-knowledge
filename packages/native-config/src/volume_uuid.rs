#[cfg(target_os = "macos")]
pub fn read(path: &str) -> std::io::Result<String> {
    use std::ffi::CString;
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::ptr::from_mut;

    #[repr(C)]
    struct VolumeUuid {
        length: u32,
        uuid: [u8; 16],
    }

    let path = CString::new(path)?;
    let mut request: libc::attrlist = unsafe { zeroed() };
    request.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    request.volattr = libc::ATTR_VOL_INFO | libc::ATTR_VOL_UUID;
    let mut reply = VolumeUuid {
        length: 0,
        uuid: [0; 16],
    };
    let status = unsafe {
        libc::getattrlist(
            path.as_ptr(),
            from_mut(&mut request).cast(),
            from_mut(&mut reply).cast(),
            size_of::<VolumeUuid>(),
            0,
        )
    };
    if status != 0 {
        return Err(io::Error::last_os_error());
    }
    let hex = format!("{:032x}", u128::from_be_bytes(reply.uuid));
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

#[cfg(not(target_os = "macos"))]
pub fn read(_path: &str) -> std::io::Result<String> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Volume UUIDs are read on macOS",
    ))
}
