use std::borrow::Cow;
use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

#[derive(Debug)]
pub struct NoReplacePublicationUnsupported(io::Error);

impl std::fmt::Display for NoReplacePublicationUnsupported {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(formatter)
    }
}

impl std::error::Error for NoReplacePublicationUnsupported {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

pub fn refuses_no_replace_publication(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|inner| inner.is::<NoReplacePublicationUnsupported>())
}

pub fn publish_file(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    let (from, to) = (os_path(from)?, os_path(to)?);
    sync_publication(&from, &to)?;
    publish_platform(&from, &to, replace)
}

pub fn replace_existing_file(from: &Path, to: &Path) -> io::Result<bool> {
    let (from, to) = (os_path(from)?, os_path(to)?);
    sync_publication(&from, &to)?;
    match std::fs::symlink_metadata(&to) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
        Ok(_) => publish_platform(&from, &to, true).map(|()| true),
    }
}

pub fn create_new_file(from: &Path, to: &Path) -> io::Result<bool> {
    let (from, to) = (os_path(from)?, os_path(to)?);
    sync_publication(&from, &to)?;
    match publish_platform(&from, &to, false) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        result => result.map(|()| true),
    }
}

#[cfg(not(windows))]
fn os_path(path: &Path) -> io::Result<Cow<'_, Path>> {
    Ok(Cow::Borrowed(path))
}

#[cfg(windows)]
fn os_path(path: &Path) -> io::Result<Cow<'_, Path>> {
    use std::ffi::OsString;
    use std::path::{Component, PathBuf, Prefix};
    let absolute = if path.is_absolute() {
        Cow::Borrowed(path)
    } else {
        match std::env::current_dir()?.join(path) {
            joined if joined.is_absolute() => Cow::Owned(joined),
            _ => Cow::Owned(std::path::absolute(path)?),
        }
    };
    let mut components = absolute.components();
    let mut namespaced = match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(_) => {
                let mut root = OsString::from(r"\\?\");
                root.push(prefix.as_os_str());
                root.push(r"\");
                PathBuf::from(root)
            }
            Prefix::UNC(server, share) => {
                let mut root = OsString::from(r"\\?\UNC\");
                root.push(server);
                root.push(r"\");
                root.push(share);
                root.push(r"\");
                PathBuf::from(root)
            }
            _ => return Ok(absolute),
        },
        _ => return Ok(absolute),
    };
    for component in components {
        match component {
            Component::Normal(name) => namespaced.push(name),
            Component::ParentDir => {
                namespaced.pop();
            }
            Component::Prefix(_) | Component::RootDir | Component::CurDir => {}
        }
    }
    Ok(Cow::Owned(namespaced))
}

const RENAME_SWAP_CAPABILITY: u32 = 0x0004_0000;
const FUSE_SUPER_MAGIC: u32 = 0x6573_5546;

#[cfg(target_os = "macos")]
pub fn exchange_supported(directory: &Path) -> io::Result<bool> {
    #[repr(C)]
    struct VolumeCapabilities {
        length: u32,
        capabilities: libc::vol_capabilities_attr_t,
    }
    let directory = path_cstring(directory)?;
    let mut request: libc::attrlist = unsafe { std::mem::zeroed() };
    request.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    request.volattr = libc::ATTR_VOL_INFO | libc::ATTR_VOL_CAPABILITIES;
    let mut reply: VolumeCapabilities = unsafe { std::mem::zeroed() };
    let status = unsafe {
        libc::getattrlist(
            directory.as_ptr(),
            std::ptr::from_mut(&mut request).cast(),
            std::ptr::from_mut(&mut reply).cast(),
            std::mem::size_of::<VolumeCapabilities>(),
            0,
        )
    };
    if status != 0 {
        let error = io::Error::last_os_error();
        return if cannot_answer_capability(&error) {
            Ok(false)
        } else {
            Err(error)
        };
    }
    let interfaces = libc::VOL_CAPABILITIES_INTERFACES;
    Ok(swap_capability(
        reply.capabilities.valid[interfaces],
        reply.capabilities.capabilities[interfaces],
    ))
}

#[cfg(target_os = "linux")]
pub fn exchange_supported(directory: &Path) -> io::Result<bool> {
    kernel_honors_rename_flags(directory)
}

#[cfg(target_os = "linux")]
fn kernel_honors_rename_flags(directory: &Path) -> io::Result<bool> {
    Ok(swaps_on_filesystem_type(filesystem_type(directory)?))
}

#[cfg(target_os = "linux")]
fn filesystem_type(directory: &Path) -> io::Result<u32> {
    let directory = path_cstring(directory)?;
    let mut filesystem: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(directory.as_ptr(), &mut filesystem) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(filesystem.f_type as u32)
}

#[cfg(target_os = "linux")]
fn on_fuse(directory: &Path) -> bool {
    filesystem_type(directory).is_ok_and(|filesystem| filesystem == FUSE_SUPER_MAGIC)
}

#[cfg(all(unix, not(target_os = "linux")))]
fn on_fuse(_directory: &Path) -> bool {
    false
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn exchange_supported(_directory: &Path) -> io::Result<bool> {
    Ok(false)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn exchange_files(from: &Path, to: &Path) -> io::Result<bool> {
    let directory = same_directory(from, to)?;
    for path in [from, to] {
        if !std::fs::symlink_metadata(path)?.file_type().is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Only two regular files can be exchanged",
            ));
        }
    }
    if !exchange_supported(directory)? {
        return Ok(false);
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(from)?
        .sync_all()?;
    if let Err(error) = exchange_platform(&path_cstring(from)?, &path_cstring(to)?) {
        return if refuses_rename_flag(&error) {
            Ok(false)
        } else {
            Err(error)
        };
    }
    sync_parents(directory)?;
    Ok(true)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn exchange_files(from: &Path, to: &Path) -> io::Result<bool> {
    same_directory(from, to)?;
    Ok(false)
}

#[cfg(target_os = "linux")]
fn exchange_platform(from: &std::ffi::CStr, to: &std::ffi::CStr) -> io::Result<()> {
    rename_with_flags(from, to, libc::RENAME_EXCHANGE)
}

#[cfg(target_os = "linux")]
fn rename_with_flags(
    from: &std::ffi::CStr,
    to: &std::ffi::CStr,
    flags: libc::c_uint,
) -> io::Result<()> {
    let status = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            flags,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
fn rename_without_replacing(from: &Path, to: &Path, directory: &Path) -> io::Result<bool> {
    if !kernel_honors_rename_flags(directory).unwrap_or(false) {
        return Ok(false);
    }
    match rename_with_flags(
        &path_cstring(from)?,
        &path_cstring(to)?,
        libc::RENAME_NOREPLACE,
    ) {
        Ok(()) => Ok(true),
        Err(error) if refuses_rename_flag(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn rename_without_replacing(_from: &Path, _to: &Path, _directory: &Path) -> io::Result<bool> {
    Ok(false)
}

#[cfg(target_os = "macos")]
fn exchange_platform(from: &std::ffi::CStr, to: &std::ffi::CStr) -> io::Result<()> {
    if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
fn refuses_rename_flag(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP)
    )
}

#[cfg(target_os = "macos")]
fn refuses_rename_flag(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP))
}

#[cfg(target_os = "macos")]
fn cannot_answer_capability(error: &io::Error) -> bool {
    error.raw_os_error() == Some(libc::ENOTSUP)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn path_cstring(path: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid publication path"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn swap_capability(valid: u32, set: u32) -> bool {
    valid & RENAME_SWAP_CAPABILITY != 0 && set & RENAME_SWAP_CAPABILITY != 0
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn swaps_on_filesystem_type(filesystem_type: u32) -> bool {
    filesystem_type != FUSE_SUPER_MAGIC
}

fn same_directory<'a>(from: &Path, to: &'a Path) -> io::Result<&'a Path> {
    match to.parent() {
        Some(directory) if from.parent() == Some(directory) => Ok(directory),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Publication must stay in one directory",
        )),
    }
}

fn sync_publication(from: &Path, to: &Path) -> io::Result<()> {
    same_directory(from, to)?;
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(from)?
        .sync_all()
}

#[cfg(unix)]
fn publish_platform(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    let parent = to.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "Missing publication directory")
    })?;
    let linked = if replace {
        std::fs::rename(from, to)?;
        false
    } else if rename_without_replacing(from, to, parent)? {
        false
    } else {
        std::fs::hard_link(from, to).map_err(|error| link_refusal(error, on_fuse(parent)))?;
        true
    };
    sync_parents(parent)?;
    if linked {
        std::fs::remove_file(from)?;
        File::open(parent)?.sync_all()?;
    }
    Ok(())
}

#[cfg(unix)]
fn link_refusal(error: io::Error, on_fuse: bool) -> io::Error {
    if volume_refuses_links(&error) || (on_fuse && error.raw_os_error() == Some(libc::EIO)) {
        io::Error::new(error.kind(), NoReplacePublicationUnsupported(error))
    } else {
        error
    }
}

#[cfg(target_os = "linux")]
fn volume_refuses_links(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::EPERM | libc::EOPNOTSUPP | libc::ENOSYS)
    )
}

#[cfg(all(unix, not(target_os = "linux")))]
fn volume_refuses_links(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::EPERM | libc::ENOTSUP | libc::EOPNOTSUPP | libc::ENOSYS)
    )
}

pub fn sync_file_and_parents(path: &Path) -> io::Result<()> {
    let path = os_path(path)?;
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)?
        .sync_all()?;
    #[cfg(unix)]
    sync_parents(
        path.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "Missing parent directory")
        })?,
    )?;
    Ok(())
}

#[cfg(unix)]
fn sync_parents(parent: &Path) -> io::Result<()> {
    for directory in parent.ancestors() {
        File::open(directory)?.sync_all()?;
    }
    Ok(())
}

#[cfg(windows)]
fn publish_platform(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }
    let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if from[..from.len() - 1].contains(&0) || to[..to.len() - 1].contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid publication path",
        ));
    }
    let flags = 8 | if replace { 1 } else { 0 };
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), flags) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{create_new_file, publish_file, replace_existing_file};
    use std::fs;

    #[test]
    fn publication_preserves_existing_locator_and_can_replace_projection() {
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("staged");
        let to = root.path().join("target");
        fs::write(&from, "first").unwrap();
        publish_file(&from, &to, false).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert!(!from.exists());
        fs::write(&from, "second").unwrap();
        assert!(publish_file(&from, &to, false).is_err());
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert_eq!(fs::read_to_string(&from).unwrap(), "second");
        publish_file(&from, &to, true).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "second");
    }

    #[test]
    fn publication_refuses_cross_directory_moves() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("other")).unwrap();
        let from = root.path().join("staged");
        fs::write(&from, "retained").unwrap();
        assert!(publish_file(&from, &root.path().join("other/target"), false).is_err());
        assert_eq!(fs::read_to_string(from).unwrap(), "retained");
    }

    #[test]
    fn replacing_an_existing_file_never_recreates_a_removed_one() {
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("staged");
        let to = root.path().join("target");
        fs::write(&to, "first").unwrap();
        fs::write(&from, "second").unwrap();
        assert!(replace_existing_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "second");
        assert!(!from.exists());
        fs::remove_file(&to).unwrap();
        fs::write(&from, "third").unwrap();
        assert!(!replace_existing_file(&from, &to).unwrap());
        assert!(!to.exists());
        assert_eq!(fs::read_to_string(&from).unwrap(), "third");
    }

    #[test]
    fn creating_a_new_file_never_replaces_one_that_appeared() {
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("staged");
        let to = root.path().join("target");
        fs::write(&from, "first").unwrap();
        assert!(create_new_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert!(!from.exists());
        fs::write(&from, "second").unwrap();
        assert!(!create_new_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert_eq!(fs::read_to_string(&from).unwrap(), "second");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs OK_NO_HARD_LINK_DIR set to a folder on a mounted exFAT or FAT32 volume; run by hand with --ignored"]
    fn a_volume_without_hard_links_still_publishes_without_replacing() {
        let volume = std::path::PathBuf::from(std::env::var_os("OK_NO_HARD_LINK_DIR").unwrap());
        let root = tempfile::tempdir_in(&volume).unwrap();
        let from = root.path().join("staged");
        let to = root.path().join("target");
        fs::write(&from, "first").unwrap();
        fs::write(root.path().join("control"), "control").unwrap();
        assert!(fs::hard_link(root.path().join("control"), root.path().join("link")).is_err());
        publish_file(&from, &to, false).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert!(!from.exists());
        fs::write(&from, "second").unwrap();
        let refusal = publish_file(&from, &to, false).unwrap_err();
        assert_eq!(refusal.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert_eq!(fs::read_to_string(&from).unwrap(), "second");
        assert!(!create_new_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
    }

    #[cfg(unix)]
    #[test]
    fn only_a_refused_link_marks_the_volume_as_unable_to_publish_without_replacing() {
        use super::{link_refusal, refuses_no_replace_publication};
        let marked = |errno: i32, on_fuse: bool| {
            let refusal = link_refusal(std::io::Error::from_raw_os_error(errno), on_fuse);
            assert_eq!(
                refusal.to_string(),
                std::io::Error::from_raw_os_error(errno).to_string()
            );
            refuses_no_replace_publication(&refusal)
        };
        #[cfg(target_os = "linux")]
        let refusals = [libc::EPERM, libc::EOPNOTSUPP, libc::ENOSYS];
        #[cfg(not(target_os = "linux"))]
        let refusals = [libc::EPERM, libc::ENOTSUP, libc::EOPNOTSUPP, libc::ENOSYS];
        for errno in refusals {
            assert!(marked(errno, false), "errno {errno}");
            assert!(marked(errno, true), "errno {errno} on FUSE");
        }
        assert!(marked(libc::EIO, true));
        assert!(!marked(libc::EIO, false));
        for errno in [
            libc::EMLINK,
            libc::EXDEV,
            libc::ENOSPC,
            libc::EEXIST,
            libc::ENOENT,
            libc::EACCES,
            libc::EDQUOT,
            libc::EROFS,
        ] {
            assert!(!marked(errno, false), "errno {errno}");
            assert!(!marked(errno, true), "errno {errno} on FUSE");
            assert!(
                !refuses_no_replace_publication(&std::io::Error::from_raw_os_error(errno)),
                "errno {errno}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_test_volume_is_not_fuse() {
        let root = tempfile::tempdir().unwrap();
        assert!(!super::on_fuse(root.path()));
        assert!(!super::on_fuse(&root.path().join("missing")));
    }

    #[test]
    fn a_publication_that_lands_or_meets_an_existing_file_is_not_a_volume_refusal() {
        use super::refuses_no_replace_publication;
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("staged");
        let to = root.path().join("target");
        fs::write(&from, "first").unwrap();
        publish_file(&from, &to, false).unwrap();
        fs::write(&from, "second").unwrap();
        let refusal = publish_file(&from, &to, false).unwrap_err();
        assert!(!refuses_no_replace_publication(&refusal));
    }

    #[cfg(windows)]
    #[test]
    fn a_publication_past_the_windows_path_limit_lands_replaces_and_syncs() {
        use super::sync_file_and_parents;
        let root = tempfile::tempdir().unwrap();
        let mut folder = root.path().to_path_buf();
        while folder.as_os_str().len() < 300 {
            folder.push("a".repeat(40));
        }
        fs::create_dir_all(&folder).unwrap();
        let from = folder.join("staged");
        let to = folder.join("target");
        fs::write(&from, "first").unwrap();
        publish_file(&from, &to, false).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "first");
        assert!(!from.exists());
        fs::write(&from, "second").unwrap();
        assert!(replace_existing_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "second");
        fs::write(&from, "third").unwrap();
        assert!(!create_new_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "second");
        fs::remove_file(&to).unwrap();
        assert!(create_new_file(&from, &to).unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "third");
        sync_file_and_parents(&to).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn every_windows_path_form_takes_the_prefix_node_gives_it() {
        use super::os_path;
        use std::path::Path;
        for (path, namespaced) in [
            (r"C:\notes\page.md", r"\\?\C:\notes\page.md"),
            ("c:/notes//page.md", r"\\?\c:\notes\page.md"),
            (r"C:\notes\.\drafts\..\page.md", r"\\?\C:\notes\page.md"),
            (r"C:\notes\..\..\page.md", r"\\?\C:\page.md"),
            (r"C:\", r"\\?\C:\"),
            (
                r"\\server\share\notes\page.md",
                r"\\?\UNC\server\share\notes\page.md",
            ),
            (
                "//server/share/notes/page.md",
                r"\\?\UNC\server\share\notes\page.md",
            ),
            (r"\\server\share", r"\\?\UNC\server\share\"),
            (r"\\?\C:\notes\page.md", r"\\?\C:\notes\page.md"),
            (
                r"\\?\UNC\server\share\page.md",
                r"\\?\UNC\server\share\page.md",
            ),
            (r"\\.\C:\notes\page.md", r"\\.\C:\notes\page.md"),
            (r"C:\notes\page.", r"\\?\C:\notes\page."),
            (r"C:\notes\page. ", r"\\?\C:\notes\page. "),
            (r"C:\notes\CON", r"\\?\C:\notes\CON"),
        ] {
            assert_eq!(
                os_path(Path::new(path)).unwrap().as_os_str(),
                namespaced,
                "{path}"
            );
        }
        let cwd = std::env::current_dir().unwrap();
        let page = os_path(&cwd.join("notes").join("page.md"))
            .unwrap()
            .into_owned();
        for relative in [r"notes\page.md", "notes/page.md", r".\notes\page.md"] {
            assert_eq!(
                os_path(Path::new(relative)).unwrap().as_os_str(),
                page.as_os_str(),
                "{relative}"
            );
        }
        let drive_root = cwd
            .ancestors()
            .last()
            .unwrap()
            .join("notes")
            .join("page.md");
        assert_eq!(
            os_path(Path::new(r"\notes\page.md")).unwrap().as_os_str(),
            os_path(&drive_root).unwrap().as_os_str()
        );
    }
}

#[cfg(test)]
mod exchange_tests {
    use super::{exchange_files, exchange_supported, swap_capability, swaps_on_filesystem_type};
    use std::fs;
    use std::io;
    use std::path::Path;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn inode(path: &Path) -> u64 {
        use std::os::unix::fs::MetadataExt;
        fs::symlink_metadata(path).unwrap().ino()
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn exchange_swaps_two_files_in_one_directory() {
        let root = tempfile::tempdir().unwrap();
        let staged = root.path().join("note.md.publication-capture.tmp.x");
        let target = root.path().join("note.md");
        fs::write(&staged, "incoming").unwrap();
        fs::write(&target, "displaced").unwrap();
        let (staged_inode, target_inode) = (inode(&staged), inode(&target));
        assert!(exchange_files(&staged, &target).unwrap());
        assert_eq!(fs::read_to_string(&target).unwrap(), "incoming");
        assert_eq!(fs::read_to_string(&staged).unwrap(), "displaced");
        assert_eq!(
            (inode(&target), inode(&staged)),
            (staged_inode, target_inode)
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn exchange_with_a_missing_target_is_not_found_and_keeps_the_source() {
        let root = tempfile::tempdir().unwrap();
        let staged = root.path().join("note.md.publication-capture.tmp.x");
        let target = root.path().join("note.md");
        fs::write(&staged, "incoming").unwrap();
        let error = exchange_files(&staged, &target).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert_eq!(fs::read_to_string(&staged).unwrap(), "incoming");
        assert!(fs::symlink_metadata(&target).is_err());
    }

    #[test]
    fn exchange_refuses_names_in_different_directories() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("other")).unwrap();
        let staged = root.path().join("note.md.publication-capture.tmp.x");
        let target = root.path().join("other").join("note.md");
        fs::write(&staged, "incoming").unwrap();
        fs::write(&target, "displaced").unwrap();
        let error = exchange_files(&staged, &target).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert_eq!(fs::read_to_string(&staged).unwrap(), "incoming");
        assert_eq!(fs::read_to_string(&target).unwrap(), "displaced");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn exchange_refuses_a_symlink_or_directory_in_place_of_a_file() {
        let root = tempfile::tempdir().unwrap();
        let staged = root.path().join("note.md.publication-capture.tmp.x");
        let target = root.path().join("note.md");
        let other = root.path().join("other.md");
        fs::write(&staged, "incoming").unwrap();
        fs::write(&other, "other").unwrap();
        std::os::unix::fs::symlink(&other, &target).unwrap();
        let error = exchange_files(&staged, &target).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(fs::symlink_metadata(&target)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_to_string(&staged).unwrap(), "incoming");
        assert_eq!(fs::read_to_string(&other).unwrap(), "other");
        fs::remove_file(&target).unwrap();
        fs::create_dir(&target).unwrap();
        let error = exchange_files(&staged, &target).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(fs::symlink_metadata(&target).unwrap().is_dir());
        assert_eq!(fs::read_to_string(&staged).unwrap(), "incoming");
        let error = exchange_files(&target, &staged).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(fs::symlink_metadata(&target).unwrap().is_dir());
    }

    #[cfg(windows)]
    #[test]
    fn exchange_is_unsupported_on_windows_and_touches_nothing() {
        let root = tempfile::tempdir().unwrap();
        let staged = root.path().join("note.md.publication-capture.tmp.x");
        let target = root.path().join("note.md");
        fs::write(&staged, "incoming").unwrap();
        fs::write(&target, "displaced").unwrap();
        assert!(!exchange_supported(root.path()).unwrap());
        assert!(!exchange_files(&staged, &target).unwrap());
        assert_eq!(fs::read_to_string(&staged).unwrap(), "incoming");
        assert_eq!(fs::read_to_string(&target).unwrap(), "displaced");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn only_filesystem_refusals_read_as_unsupported() {
        use super::refuses_rename_flag;
        #[cfg(target_os = "linux")]
        let refusals = [libc::EINVAL, libc::ENOSYS, libc::EOPNOTSUPP];
        #[cfg(target_os = "macos")]
        let refusals = [libc::EINVAL, libc::ENOTSUP];
        for errno in refusals {
            assert!(
                refuses_rename_flag(&io::Error::from_raw_os_error(errno)),
                "errno {errno}"
            );
        }
        for errno in [
            libc::ENOENT,
            libc::EXDEV,
            libc::EPERM,
            libc::EACCES,
            libc::EIO,
            libc::EBUSY,
        ] {
            assert!(
                !refuses_rename_flag(&io::Error::from_raw_os_error(errno)),
                "errno {errno}"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_an_unsupported_capability_query_reads_as_a_volume_that_cannot_swap() {
        use super::cannot_answer_capability;
        assert!(cannot_answer_capability(&io::Error::from_raw_os_error(
            libc::ENOTSUP
        )));
        let path_or_moment = [
            libc::ENOENT,
            libc::ENOTDIR,
            libc::EACCES,
            libc::EIO,
            libc::EINVAL,
        ];
        for errno in path_or_moment {
            let error = io::Error::from_raw_os_error(errno);
            assert!(!cannot_answer_capability(&error), "errno {errno}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_directory_renamed_away_before_the_capability_query_is_an_error_not_a_volume_that_cannot_swap(
    ) {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("folder");
        fs::create_dir(&directory).unwrap();
        fs::rename(&directory, root.path().join("renamed")).unwrap();
        let error = exchange_supported(&directory).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn swap_needs_the_volume_capability_both_valid_and_set() {
        let swap = 0x0004_0000;
        assert!(swap_capability(swap, swap));
        assert!(swap_capability(swap | 0x1, swap | 0x2));
        assert!(!swap_capability(swap, 0));
        assert!(!swap_capability(0, swap));
        assert!(!swap_capability(0, 0));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_swap_capability_bit_is_the_sdk_value() {
        assert_eq!(libc::VOL_CAP_INT_RENAME_SWAP, 0x0004_0000);
        assert_eq!(libc::RENAME_SWAP, 0x2);
    }

    #[test]
    fn fuse_is_never_offered_the_exchange() {
        assert!(!swaps_on_filesystem_type(0x6573_5546));
        assert!(swaps_on_filesystem_type(0xef53));
        assert!(swaps_on_filesystem_type(0x0102_1994));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_fuse_magic_is_the_kernel_value() {
        assert_eq!(libc::FUSE_SUPER_MAGIC as u32, 0x6573_5546);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn the_test_volume_can_swap() {
        let root = tempfile::tempdir().unwrap();
        assert!(exchange_supported(root.path()).unwrap());
    }

    #[cfg(target_os = "macos")]
    struct AttachedImage(std::path::PathBuf);

    #[cfg(target_os = "macos")]
    impl Drop for AttachedImage {
        fn drop(&mut self) {
            let _ = std::process::Command::new("hdiutil")
                .args(["detach", "-force"])
                .arg(&self.0)
                .status();
        }
    }

    #[cfg(target_os = "macos")]
    fn hdiutil(args: &[&std::ffi::OsStr]) {
        let status = std::process::Command::new("hdiutil")
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "hdiutil {args:?}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "mounts HFS+, exFAT and FAT32 disk images with hdiutil; run by hand with --ignored"]
    fn volumes_that_cannot_swap_keep_both_files() {
        for (format, tag) in [
            ("HFS+", "hfs"),
            ("ExFAT", "exfat"),
            ("MS-DOS FAT32", "fat32"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let image = root.path().join(format!("{tag}.dmg"));
            let mount = root.path().join("mnt");
            fs::create_dir(&mount).unwrap();
            hdiutil(&[
                "create".as_ref(),
                "-size".as_ref(),
                "40m".as_ref(),
                "-fs".as_ref(),
                format.as_ref(),
                "-volname".as_ref(),
                tag.as_ref(),
                "-layout".as_ref(),
                "MBRSPUD".as_ref(),
                image.as_os_str(),
            ]);
            hdiutil(&[
                "attach".as_ref(),
                image.as_os_str(),
                "-mountpoint".as_ref(),
                mount.as_os_str(),
                "-nobrowse".as_ref(),
            ]);
            let _attached = AttachedImage(mount.clone());
            let staged = mount.join("note.md.publication-capture.tmp.x");
            let target = mount.join("note.md");
            fs::write(&staged, "incoming").unwrap();
            fs::write(&target, "displaced").unwrap();
            assert!(!exchange_supported(&mount).unwrap(), "{format}");
            assert!(!exchange_files(&staged, &target).unwrap(), "{format}");
            assert_eq!(fs::read_to_string(&staged).unwrap(), "incoming", "{format}");
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                "displaced",
                "{format}"
            );
        }
    }
}
