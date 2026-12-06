//! Nook core engine.
//!
//! Pure-Rust embedded database. The JS binding lives in `nookdb-napi`;
//! this crate has no NAPI dependencies and can be unit-tested without
//! Node.

pub mod attachments;
pub mod backup;
pub mod changelog;
pub(crate) mod codec;
pub mod collection;
pub mod crypto;
pub mod database;
pub mod error;
pub mod filter;
#[cfg(feature = "fuzzing")]
#[doc(hidden)]
pub mod fuzzing;
pub mod history_json;
pub mod index;
mod interrupted_create;
pub mod live;
mod memory;
pub mod migrate;
pub mod notify;
pub mod planner;
pub mod query;
pub mod relations;
pub mod schema;
pub mod search;
pub mod session;
pub mod storage;
pub mod timestamps;
pub mod undo;
pub mod update;

pub use crypto::EncryptionKey;
pub use database::Database;
pub use error::{NookError, NookErrorKind};
pub use storage::{Entry, Overlay, ReadTx, WriteTx};

/// Storage value-codec hook. Implement
/// [`ValueCodec`] in an external crate to transform stored values (e.g.
/// at-rest encryption) without forking or modifying nookdb-core;
/// [`IdentityCodec`] is the default pass-through (plain JSON on disk).
pub use codec::doc::{IdentityCodec, ValueCodec};

/// Migration-version ledger API. Re-exported for
/// crate-root convenience; the full module is at [`migrate`].
pub use migrate::{MigrationStatus, Runner};

/// Post-commit notifier hook. Implement
/// [`CommitObserver`] in an external crate and attach via
/// [`Database::add_observer`] to observe commits without forking
/// nookdb-core.
pub use notify::{ChangeOp, CommitEvent, CommitObserver, DocChange, Notifier, ObserverHandle};

/// Reactive subsystem. `LiveEngine` is constructed by the binding from
/// the opened `Database` + compiled `SchemaIr`; `EmitSink` is the
/// core↔binding emit boundary (core stays NAPI-free).
pub use live::{EmitSink, LiveEngine, LiveKind, SubId};

pub use backup::{
    backup_to_path, read_backup, read_backup_with_schema, restore_from_path,
    restore_from_path_with_schema, write_backup, BackupStats, RestoreOptions, RestoreStats,
};

/// Change log and undo/redo. See [`changelog`] and [`undo`].
pub use changelog::{ChangeLogOptions, LogEntry, LogOp, LogPage};
pub use undo::{UndoOptions, UndoOutcome, UndoState};

/// File attachments. See [`attachments`].
pub use attachments::{AttachmentInput, AttachmentMeta, StoredContent};
