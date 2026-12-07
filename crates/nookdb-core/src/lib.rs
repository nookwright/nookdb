//! The embedded storage engine behind [nookdb](https://nookdb.js.org).
//!
//! `nookdb-core` is the pure-Rust database that powers the `nookdb` npm
//! package (through its N-API binding) and the
//! [`tauri-plugin-nookdb`](https://docs.rs/tauri-plugin-nookdb) crate. It
//! has no Node or Tauri dependency and can be embedded in any Rust
//! program.
//!
//! - **ACID storage** on [redb](https://docs.rs/redb): every
//!   [`Database::write`] is one atomic, durable transaction that survives
//!   a crash or a killed process.
//! - **Schemas**: collections are described by a JSON schema descriptor
//!   ([`schema::ir::SchemaIr`]); documents are validated on every write.
//! - **Queries and indexes**: MongoDB-style filters ([`filter`]), sorting
//!   and paging ([`query`]), secondary and unique indexes ([`index`]) used
//!   by the query planner ([`planner`]), and full-text search ([`search`]).
//! - **Change log, undo/redo and live queries**: see [`changelog`],
//!   [`undo`], [`notify`] and [`live`].
//! - **Encryption at rest** with AES-256-GCM ([`EncryptionKey`],
//!   [`Database::open_with_key`]), and encrypted backups ([`backup`]).
//!
//! # Example
//!
//! ```
//! use nookdb_core::collection::Collection;
//! use nookdb_core::index::sync_indexes;
//! use nookdb_core::schema::ir::SchemaIr;
//! use nookdb_core::Database;
//! use serde_json::json;
//!
//! # fn main() -> Result<(), nookdb_core::NookError> {
//! let schema = SchemaIr::compile(
//!     r#"{"todos":{"idField":"id","fields":[
//!         {"name":"id","type":"id"},
//!         {"name":"title","type":"string"},
//!         {"name":"done","type":"boolean"}],
//!       "indexes":[{"field":"done"}]}}"#,
//! )?;
//!
//! // `Database::open(path)` opens (or creates) a database file.
//! let db = Database::open_in_memory()?;
//! sync_indexes(&db, &schema)?;
//!
//! let todos = Collection::new(&db, &schema, "todos")?;
//! todos.insert(&json!({"id": "t1", "title": "Write docs", "done": false}))?;
//! todos.insert(&json!({"id": "t2", "title": "Ship it", "done": true}))?;
//!
//! let open = todos.find(&json!({"done": false}))?;
//! assert_eq!(open.len(), 1);
//! assert_eq!(open[0]["title"], "Write docs");
//! # Ok(())
//! # }
//! ```
//!
//! Most applications use nookdb from JavaScript; the guides, the schema
//! DSL and the API reference are at <https://nookdb.js.org>.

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
