//! One open interactive transaction, kept across the caller's awaits.
//!
//! A binding exposes `db.transaction(cb)` to a host language whose callback
//! awaits between operations. Holding a real redb write transaction across
//! those awaits would block every other writer (and deadlock a callback that
//! awaits a write outside the transaction), and redb's `WriteTransaction` is
//! `!Send`. A [`TxSession`] holds none.
//!
//! Each operation is applied, when it is called, to an [`Overlay`]: the
//! transaction's writes kept in memory on top of a committed snapshot. The
//! operation's result and errors are therefore those of the transaction so
//! far, and reads see its uncommitted writes, at the cost of that operation
//! alone.
//!
//! The overlay does not hold the writer slot. When another write commits
//! while the transaction is open, the overlay goes stale; the next operation
//! rebuilds it by replaying the recorded operations on the latest committed
//! state, so the transaction keeps seeing other writers' commits. At commit
//! the buffered writes are written in one write transaction if the overlay
//! is still current, otherwise the operations are replayed inside it (and
//! the commit fails if one of them no longer succeeds).
//!
//! The operations themselves are the binding's ([`SessionOp`]): each keeps
//! its inputs as received so it can be replayed.

use std::sync::Arc;

use crate::collection::Collection;
use crate::database::Database;
use crate::error::NookError;
use crate::schema::ir::SchemaIr;
use crate::storage::{Overlay, WriteTx};

/// One write of a [`TxSession`], replayable on a later state.
pub trait SessionOp {
    /// What applying the operation returns.
    type Outcome;

    /// Applies the operation to `tx`.
    ///
    /// # Errors
    ///
    /// The write's own errors. A failed operation is not recorded.
    fn apply(
        &self,
        db: &Database,
        schema: &SchemaIr,
        tx: &mut WriteTx<'_>,
    ) -> Result<Self::Outcome, NookError>;
}

/// The state of one open transaction. See the [module docs](self).
pub struct TxSession<O: SessionOp> {
    /// Shared handle to the database, so a concurrent close does not race
    /// an operation or the commit (the last clone keeps it alive).
    db: Arc<Database>,
    schema: Arc<SchemaIr>,
    /// The operations applied so far, in call order.
    ops: Vec<O>,
    /// `ops` applied to a committed snapshot. `None` before the first
    /// operation, and after a failed rebuild (the next operation retries).
    overlay: Option<Overlay>,
    /// Set once the transaction ended (committed or rolled back). An
    /// operation that was already waiting for the session's lock then
    /// fails instead of running on a transaction that no longer exists.
    pub ended: bool,
    /// `false` keeps the commit out of the undo history.
    undoable: bool,
}

impl<O: SessionOp> TxSession<O> {
    /// A new, empty transaction on `db`.
    #[must_use]
    pub const fn new(db: Arc<Database>, schema: Arc<SchemaIr>, undoable: bool) -> Self {
        Self {
            db,
            schema,
            ops: Vec::new(),
            overlay: None,
            ended: false,
            undoable,
        }
    }

    /// The overlay, built on first use and rebuilt from `ops` when a commit
    /// landed since its snapshot.
    fn current_overlay(&mut self) -> Result<&mut Overlay, NookError> {
        if self
            .overlay
            .as_ref()
            .is_some_and(|o| self.db.overlay_is_current(o))
        {
            return self.overlay.as_mut().ok_or_else(missing_overlay);
        }
        self.overlay = None;
        let mut overlay = self.db.begin_overlay()?;
        overlay.apply(|tx| replay(&self.db, &self.schema, tx, &self.ops))?;
        Ok(self.overlay.insert(overlay))
    }

    /// Applies `op` to the transaction and records it. A failing `op`
    /// leaves the transaction as it was.
    ///
    /// # Errors
    ///
    /// The operation's errors, or storage errors while rebuilding a stale
    /// overlay.
    pub fn apply(&mut self, op: O) -> Result<O::Outcome, NookError> {
        let (db, schema) = (self.db.clone(), self.schema.clone());
        let outcome = self
            .current_overlay()?
            .apply(|tx| op.apply(&db, &schema, tx))?;
        self.ops.push(op);
        Ok(outcome)
    }

    /// Runs the read `f` on `collection` as the transaction sees it.
    ///
    /// # Errors
    ///
    /// `f`'s errors; an unknown collection; storage errors.
    pub fn read<R>(
        &mut self,
        collection: &str,
        f: impl FnOnce(&Collection<'_>, &WriteTx<'_>) -> Result<R, NookError>,
    ) -> Result<R, NookError> {
        let (db, schema) = (self.db.clone(), self.schema.clone());
        let c = Collection::new(&db, &schema, collection)?;
        self.current_overlay()?.apply(|tx| f(&c, tx))
    }

    /// Commits the transaction in one write transaction and ends the
    /// session. Nothing is written when no operation was applied.
    ///
    /// # Errors
    ///
    /// The error of an operation that no longer succeeds on the latest
    /// state; storage errors.
    pub fn commit(&mut self) -> Result<(), NookError> {
        self.ended = true;
        let ops = std::mem::take(&mut self.ops);
        let overlay = self.overlay.take();
        if ops.is_empty() {
            return Ok(());
        }
        let (db, schema) = (&self.db, &self.schema);
        db.commit_overlay_as(overlay, self.undoable, |tx| replay(db, schema, tx, &ops))
    }
}

/// Internal error for an overlay that `current_overlay` just checked.
fn missing_overlay() -> NookError {
    NookError::Transaction {
        msg: "transaction state lost".to_string(),
    }
}

/// Applies `ops`, in order, to `tx`.
fn replay<O: SessionOp>(
    db: &Database,
    schema: &SchemaIr,
    tx: &mut WriteTx<'_>,
    ops: &[O],
) -> Result<(), NookError> {
    for op in ops {
        op.apply(db, schema, tx)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    struct Insert(Value);

    impl SessionOp for Insert {
        type Outcome = ();
        fn apply(
            &self,
            db: &Database,
            schema: &SchemaIr,
            tx: &mut WriteTx<'_>,
        ) -> Result<(), NookError> {
            Collection::new(db, schema, "u")?.insert_in_tx(tx, &self.0)
        }
    }

    fn setup() -> (Arc<Database>, Arc<SchemaIr>) {
        let db = Arc::new(Database::open_in_memory().unwrap());
        let ir = Arc::new(
            SchemaIr::compile(
                r#"{"u":{"idField":"id","fields":[
                  {"name":"id","type":"id"},{"name":"n","type":"number"}],
                  "indexes":[{"field":"n","unique":true}]}}"#,
            )
            .unwrap(),
        );
        crate::index::sync_indexes(&db, &ir).unwrap();
        (db, ir)
    }

    fn count(s: &mut TxSession<Insert>) -> usize {
        s.read("u", |c, tx| {
            c.count_in_tx(tx, &json!({}), &crate::query::QueryOptions::default())
        })
        .unwrap()
    }

    fn committed(db: &Database, ir: &SchemaIr) -> usize {
        Collection::new(db, ir, "u")
            .unwrap()
            .count(&json!({}))
            .unwrap()
    }

    #[test]
    fn reads_see_uncommitted_writes_and_commit_writes_them() {
        let (db, ir) = setup();
        let mut s = TxSession::new(db.clone(), ir.clone(), true);
        s.apply(Insert(json!({"id":"a","n":1}))).unwrap();
        assert_eq!(count(&mut s), 1);
        assert_eq!(committed(&db, &ir), 0);
        s.commit().unwrap();
        assert!(s.ended);
        assert_eq!(committed(&db, &ir), 1);
    }

    #[test]
    fn a_failed_operation_is_not_recorded() {
        let (db, ir) = setup();
        let mut s = TxSession::new(db.clone(), ir.clone(), true);
        s.apply(Insert(json!({"id":"a","n":1}))).unwrap();
        let err = s.apply(Insert(json!({"id":"b","n":1}))).unwrap_err();
        assert!(matches!(err, NookError::Conflict { .. }), "{err:?}");
        s.commit().unwrap();
        assert_eq!(committed(&db, &ir), 1);
    }

    #[test]
    fn a_commit_landing_meanwhile_is_seen_and_replayed_against() {
        let (db, ir) = setup();
        let mut s = TxSession::new(db.clone(), ir.clone(), true);
        s.apply(Insert(json!({"id":"a","n":1}))).unwrap();
        Collection::new(&db, &ir, "u")
            .unwrap()
            .insert(&json!({"id":"other","n":2}))
            .unwrap();
        // The stale overlay is rebuilt on the latest state.
        assert_eq!(count(&mut s), 2);
        s.commit().unwrap();
        assert_eq!(committed(&db, &ir), 2);
    }

    #[test]
    fn the_commit_fails_when_a_replayed_operation_no_longer_succeeds() {
        let (db, ir) = setup();
        let mut s = TxSession::new(db.clone(), ir.clone(), true);
        s.apply(Insert(json!({"id":"a","n":1}))).unwrap();
        Collection::new(&db, &ir, "u")
            .unwrap()
            .insert(&json!({"id":"other","n":1}))
            .unwrap();
        assert!(s.commit().is_err());
        assert_eq!(committed(&db, &ir), 1);
    }

    #[test]
    fn an_empty_transaction_commits_nothing() {
        let (db, ir) = setup();
        let mut s: TxSession<Insert> = TxSession::new(db, ir, true);
        s.commit().unwrap();
        assert!(s.ended);
    }
}
