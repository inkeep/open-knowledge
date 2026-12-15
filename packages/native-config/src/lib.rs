//! N-API surface for OpenKnowledge's native harness-config engine.
//!
//! This crate exists because every maintained JavaScript TOML library destroys
//! comments and reflows formatting on a round-trip, and OpenKnowledge must add
//! only its own `[mcp_servers.openknowledge]` entry to a user's Codex config
//! without touching anything else. `toml_edit` is a format-preserving document
//! model; this addon wraps the slice of it the write/classify spine needs.
//!
//! The real logic lives in N-API-free modules so it stays unit-testable under a
//! plain `cargo test`; the functions here are thin marshalling wrappers.

use napi_derive::napi;

mod crash_reporter;
mod document_helpers;
mod file_identity;
mod file_lock;
mod file_publish;
mod keyring_accounts;
mod mcp_edit;
mod path_resolve;
mod placed_copy;
mod process_start;
mod toml_json;
mod volume_uuid;

use std::path::Path;

#[napi]
pub fn folder_volume_uuid(path: String) -> napi::Result<String> {
    volume_uuid::read(&path).map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn adopt_system_crash_reporter() -> napi::Result<()> {
    crash_reporter::adopt_system_crash_reporter().map_err(napi::Error::from_reason)
}

#[napi]
pub fn list_keyring_accounts(service: String) -> napi::Result<Vec<String>> {
    keyring_accounts::list(&service).map_err(napi::Error::from_reason)
}

fn publication_error(error: std::io::Error) -> napi::Error<String> {
    let code = if file_publish::refuses_no_replace_publication(&error) {
        "no-replace-publication-unsupported"
    } else {
        napi::Status::GenericFailure.as_ref()
    };
    napi::Error::new(code.to_owned(), error.to_string())
}

#[napi]
pub fn publish_file(from: String, to: String, replace: bool) -> napi::Result<(), String> {
    file_publish::publish_file(Path::new(&from), Path::new(&to), replace).map_err(publication_error)
}

#[napi]
pub fn replace_existing_file(from: String, to: String) -> napi::Result<bool> {
    file_publish::replace_existing_file(Path::new(&from), Path::new(&to))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn create_new_file(from: String, to: String) -> napi::Result<bool, String> {
    file_publish::create_new_file(Path::new(&from), Path::new(&to)).map_err(publication_error)
}

#[napi]
pub fn exchange_files(from: String, to: String) -> napi::Result<bool> {
    file_publish::exchange_files(Path::new(&from), Path::new(&to))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn exchange_supported(directory: String) -> napi::Result<bool> {
    file_publish::exchange_supported(Path::new(&directory))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi(object)]
pub struct FileIdentity {
    pub final_path: String,
    pub volume_serial: napi::bindgen_prelude::BigInt,
    pub file_index: napi::bindgen_prelude::BigInt,
}

fn file_identity_error(error: std::io::Error) -> napi::Error<String> {
    let code = file_identity::os_error_code(&error)
        .unwrap_or_else(|| napi::Status::GenericFailure.as_ref().to_owned());
    napi::Error::new(code, error.to_string())
}

#[napi]
pub fn file_identity_at_path(path: String) -> napi::Result<FileIdentity, String> {
    let identity = file_identity::identify(Path::new(&path)).map_err(file_identity_error)?;
    Ok(FileIdentity {
        final_path: identity.final_path,
        volume_serial: napi::bindgen_prelude::BigInt::from(identity.volume_serial),
        file_index: napi::bindgen_prelude::BigInt::from(identity.file_index),
    })
}

#[napi]
pub fn sync_file_and_parents(path: String) -> napi::Result<()> {
    file_publish::sync_file_and_parents(Path::new(&path))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub struct FileLock {
    lease: file_lock::FileLease,
}

#[napi]
impl FileLock {
    #[napi(constructor)]
    pub fn new(path: String) -> napi::Result<Self> {
        Ok(Self {
            lease: file_lock::FileLease::acquire(Path::new(&path))
                .map_err(napi::Error::from_reason)?,
        })
    }

    #[napi]
    pub fn release(&mut self) {
        self.lease.release();
    }
}

/// Parse TOML text and return its data projected to a JSON string.
///
/// Throws a JS exception only for genuinely-unparseable input. See
/// `toml_json::parse_toml_to_json` for the capability and lossiness contract.
#[napi]
pub fn parse_toml_to_json(toml_text: String) -> napi::Result<String> {
    toml_json::parse_toml_to_json(&toml_text).map_err(napi::Error::from_reason)
}

/// The serialized document, whether the edit actually changed it (so the JS
/// write spine can skip a write and its backup on a no-op), and whether OK's
/// entry already existed (so the spine labels register-vs-update without
/// re-parsing).
#[napi(object)]
pub struct McpEditResult {
    pub text: String,
    pub changed: bool,
    pub existed: bool,
}

/// Insert or update only `[mcp_servers.<server_name>]` from a JSON object of the
/// entry's managed keys, preserving every other document token. Throws only for
/// unparseable TOML or a non-object entry payload.
#[napi]
pub fn upsert_mcp_server(
    toml_text: String,
    server_name: String,
    entry_json: String,
) -> napi::Result<McpEditResult> {
    let outcome = mcp_edit::upsert_mcp_server(&toml_text, &server_name, &entry_json)
        .map_err(napi::Error::from_reason)?;
    Ok(McpEditResult {
        text: outcome.text,
        changed: outcome.changed,
        existed: outcome.existed,
    })
}

/// Remove only `[mcp_servers.<server_name>]`, never the surrounding table.
/// Throws only for unparseable TOML.
#[napi]
pub fn remove_mcp_server(toml_text: String, server_name: String) -> napi::Result<McpEditResult> {
    let outcome =
        mcp_edit::remove_mcp_server(&toml_text, &server_name).map_err(napi::Error::from_reason)?;
    Ok(McpEditResult {
        text: outcome.text,
        changed: outcome.changed,
        existed: outcome.existed,
    })
}

/// Remove one key from `[mcp_servers.<server_name>]`, leaving every other key
/// of the entry and its decor in place. Throws only for unparseable TOML.
#[napi]
pub fn remove_mcp_server_key(
    toml_text: String,
    server_name: String,
    key: String,
) -> napi::Result<McpEditResult> {
    let outcome = mcp_edit::remove_mcp_server_key(&toml_text, &server_name, &key)
        .map_err(napi::Error::from_reason)?;
    Ok(McpEditResult {
        text: outcome.text,
        changed: outcome.changed,
        existed: outcome.existed,
    })
}

#[napi]
pub fn rename_mcp_server(toml_text: String, from: String, to: String) -> napi::Result<McpEditResult> {
    let outcome =
        mcp_edit::rename_mcp_server(&toml_text, &from, &to).map_err(napi::Error::from_reason)?;
    Ok(McpEditResult {
        text: outcome.text,
        changed: outcome.changed,
        existed: outcome.existed,
    })
}

/// Where to read the existing config from and where to write the updated one
/// after following any symlink chain. `read_path` is absent when the chain
/// cycles or can't be resolved, in which case `write_path` is the original path
/// and writing a fresh file there breaks the link.
#[napi(object)]
pub struct SymlinkWritePaths {
    pub read_path: Option<String>,
    pub write_path: String,
}

/// Resolve `path`'s symlink chain to its real write target so the caller writes
/// through a dotfile-managed symlink instead of replacing it. Never touches the
/// filesystem beyond reading link metadata.
#[napi]
pub fn resolve_symlink_write_path(path: String) -> napi::Result<SymlinkWritePaths> {
    let resolved = path_resolve::resolve_symlink_write_paths(Path::new(&path))
        .map_err(|err| napi::Error::from_reason(err.to_string()))?;
    Ok(SymlinkWritePaths {
        read_path: resolved.read_path.map(|p| p.to_string_lossy().into_owned()),
        write_path: resolved.write_path.to_string_lossy().into_owned(),
    })
}

/// Read the creation time of the process at `pid`, in milliseconds since the
/// Unix epoch, for comparing a running process against the lock that claims
/// it. `None` on every platform but Windows, and on Windows when the creation
/// time predates the epoch. Throws `OpenProcess: <os error>` when the process
/// cannot be opened and `GetProcessTimes: <os error>` when the times cannot be
/// read.
#[napi]
pub fn read_process_start(pid: u32) -> napi::Result<Option<i64>> {
    process_start::read(pid).map_err(napi::Error::from_reason)
}
