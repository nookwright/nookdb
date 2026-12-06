//! One open transaction (`db.transaction(cb)` in the webview).
//!
//! Each operation is applied, when it is called, to an [`Overlay`]: the
//! transaction's writes kept in memory on top of a committed snapshot. Its
//! result and errors are therefore those of the transaction so far, and
//! reads see its uncommitted writes. Holding a real write transaction across
//! the webview's awaits would block every other writer, so none is held.
//!
//! When another write commits while the transaction is open, the overlay
//! goes stale and the next operation rebuilds it by replaying the recorded
//! operations on the latest committed state. At commit the buffered writes
//! are written in one write transaction if the overlay is still current,
//! otherwise the operations are replayed inside it (and the commit fails if
//! one of them no longer succeeds). The same model, and the same core
//! implementation ([`nookdb_core::session`]), as the Node binding.

use nookdb_core::collection::{Collection, UpsertOutcome};
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::session::SessionOp;
use nookdb_core::{Database, NookError, Runner, WriteTx};
use serde_json::Value;

use crate::wire::{parse_docs, parse_json_doc, parse_json_filter, parse_ops};

/// One operation of a transaction, kept as received so it can be replayed.
#[derive(Debug, Clone)]
pub enum PendingOp {
    Insert {
        collection: String,
        doc: Value,
    },
    InsertMany {
        collection: String,
        docs: Vec<Value>,
    },
    DeleteMany {
        collection: String,
        filter: Value,
    },
    Update {
        collection: String,
        filter: Value,
        ops: Value,
    },
    Upsert {
        collection: String,
        doc: Value,
    },
    RecordMigration {
        version: u32,
    },
}

impl PendingOp {
    /// Parses the wire arguments of a write.
    pub fn insert(collection: String, doc_json: &str) -> Result<Self, NookError> {
        Ok(Self::Insert {
            collection,
            doc: parse_json_doc(doc_json)?,
        })
    }

    pub fn insert_many(collection: String, docs_json: &str) -> Result<Self, NookError> {
        Ok(Self::InsertMany {
            collection,
            docs: parse_docs(docs_json)?,
        })
    }

    pub fn delete_many(collection: String, filter_json: &str) -> Result<Self, NookError> {
        Ok(Self::DeleteMany {
            collection,
            filter: parse_json_filter(filter_json)?,
        })
    }

    pub fn update(
        collection: String,
        filter_json: &str,
        ops_json: &str,
    ) -> Result<Self, NookError> {
        Ok(Self::Update {
            collection,
            filter: parse_json_filter(filter_json)?,
            ops: parse_ops(ops_json)?,
        })
    }

    pub fn upsert(collection: String, doc_json: &str) -> Result<Self, NookError> {
        Ok(Self::Upsert {
            collection,
            doc: parse_json_doc(doc_json)?,
        })
    }

    /// The collection the operation writes, if any.
    pub fn collection(&self) -> Option<&str> {
        match self {
            Self::Insert { collection, .. }
            | Self::InsertMany { collection, .. }
            | Self::DeleteMany { collection, .. }
            | Self::Update { collection, .. }
            | Self::Upsert { collection, .. } => Some(collection),
            Self::RecordMigration { .. } => None,
        }
    }
}

/// What one applied operation returned.
#[derive(Debug, Clone, Copy)]
pub enum OpOutcome {
    None,
    Count(usize),
    Upsert(UpsertOutcome),
}

impl OpOutcome {
    pub const fn count(self) -> usize {
        match self {
            Self::Count(n) => n,
            Self::None | Self::Upsert(_) => 0,
        }
    }
}

/// The state of one open transaction: the core's interactive transaction
/// over this plugin's operations (see [`nookdb_core::session`]).
pub type TxSession = nookdb_core::session::TxSession<PendingOp>;

impl SessionOp for PendingOp {
    type Outcome = OpOutcome;

    fn apply(
        &self,
        db: &Database,
        schema: &SchemaIr,
        tx: &mut WriteTx<'_>,
    ) -> Result<OpOutcome, NookError> {
        apply_op(db, schema, tx, self)
    }
}

fn apply_op(
    db: &Database,
    schema: &SchemaIr,
    tx: &mut WriteTx<'_>,
    op: &PendingOp,
) -> Result<OpOutcome, NookError> {
    Ok(match op {
        PendingOp::Insert { collection, doc } => {
            Collection::new(db, schema, collection)?.insert_in_tx(tx, doc)?;
            OpOutcome::None
        }
        PendingOp::InsertMany { collection, docs } => {
            OpOutcome::Count(Collection::new(db, schema, collection)?.insert_many_in_tx(tx, docs)?)
        }
        PendingOp::DeleteMany { collection, filter } => {
            OpOutcome::Count(Collection::new(db, schema, collection)?.delete_in_tx(tx, filter)?)
        }
        PendingOp::Update {
            collection,
            filter,
            ops,
        } => OpOutcome::Count(
            Collection::new(db, schema, collection)?.update_in_tx(tx, filter, ops)?,
        ),
        PendingOp::Upsert { collection, doc } => {
            OpOutcome::Upsert(Collection::new(db, schema, collection)?.upsert_in_tx(tx, doc)?)
        }
        PendingOp::RecordMigration { version } => {
            Runner::record_in_tx(tx, *version)?;
            OpOutcome::None
        }
    })
}
