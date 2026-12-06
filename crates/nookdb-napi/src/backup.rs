//! NAPI bridge for the backup/restore API.

use napi_derive::napi;

#[napi(object)]
pub struct JsBackupStats {
    pub entry_count: i64,
    pub bytes_written: i64,
}

#[napi(object)]
pub struct JsRestoreStats {
    pub entry_count: i64,
    pub bytes_read: i64,
}

#[napi(object)]
pub struct JsRestoreOptions {
    pub allow_overwrite: Option<bool>,
    pub skip_schema_check: Option<bool>,
    /// The 32-byte key of an encrypted backup, when it differs from the
    /// database's own key (or the database is not encrypted).
    pub backup_key: Option<napi::bindgen_prelude::Buffer>,
}
