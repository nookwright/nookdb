//! Undo and redo of committed writes.
//!
//! Enabled per handle with [`Database::enable_undo`]. Every commit that
//! changes a document of an undoable collection pushes one step (its net
//! document changes, before and after) onto an in-memory undo stack: one
//! write call, one batch insert or one transaction is one step. A new step
//! clears the redo stack; a restore clears both.
//!
//! [`Database::undo`] writes the step's before-images back as a new commit,
//! through the same commit path as any write (so the change log records it
//! and live queries update), and moves the step to the redo stack.
//! [`Database::redo`] writes the after-images back and moves it again.
//!
//! # Conflicts
//!
//! Before writing anything, every document of the step must still hold the
//! value the step left it with (for undo, its after-image; for redo, its
//! before-image). If another write changed one since, or restoring a
//! document would collide on a unique index, nothing is written, both stacks
//! stay as they are and the call returns [`UndoOutcome::Conflict`].
//!
//! # Timestamps
//!
//! Undo restores the exact previous document, including any `updatedAt`
//! value; redo restores the undone version as it was.

use std::collections::{BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

use serde_json::Value;

use crate::changelog::DocDiff;
use crate::database::{Database, WriteMode};
use crate::error::NookError;
use crate::index::engine::{delete_doc_entry, put_doc_entry, tuple_exists_writing};
use crate::schema::ir::SchemaIr;
use crate::schema::validate::validate_document;
use crate::storage::WriteTx;

/// Default number of undo steps kept.
pub const DEFAULT_UNDO_LIMIT: usize = 100;

/// Which writes can be undone, and how many steps are kept.
#[derive(Debug, Clone)]
pub struct UndoOptions {
    /// The undoable collections; `None` makes every collection undoable.
    pub collections: Option<Vec<String>>,
    /// Steps kept on the undo stack; the oldest is dropped beyond it.
    /// `0` is treated as 1.
    pub limit: usize,
}

impl Default for UndoOptions {
    fn default() -> Self {
        Self {
            collections: None,
            limit: DEFAULT_UNDO_LIMIT,
        }
    }
}

/// Whether undo and redo have anything to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UndoState {
    /// `true` when [`Database::undo`] has a step to undo.
    pub can_undo: bool,
    /// `true` when [`Database::redo`] has a step to redo.
    pub can_redo: bool,
    /// Steps on the undo stack.
    pub undo_depth: usize,
    /// Steps on the redo stack.
    pub redo_depth: usize,
}

/// What an undo or redo did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UndoOutcome {
    /// The step was applied; the collections it changed, sorted.
    Applied {
        /// Collections the step changed.
        collections: Vec<String>,
    },
    /// The stack was empty: nothing happened.
    Empty,
    /// The step could not be applied; nothing was written.
    Conflict {
        /// Collection of the document that blocked it.
        collection: String,
        /// Id of the document that blocked it.
        id: String,
        /// Why, in words.
        reason: String,
    },
}

/// One undoable commit: its changes to documents of undoable collections.
#[derive(Debug, Clone)]
pub(crate) struct Step {
    changes: Vec<DocDiff>,
}

/// The two stacks of one handle.
#[derive(Debug)]
pub(crate) struct Stacks {
    undo: VecDeque<Step>,
    redo: Vec<Step>,
    limit: usize,
    scope: Option<BTreeSet<String>>,
}

impl Stacks {
    /// `true` when changes to `collection` are undoable.
    pub(crate) fn covers(&self, collection: &str) -> bool {
        self.scope.as_ref().map_or(true, |s| s.contains(collection))
    }

    /// `true` when a document image of a step on either stack contains
    /// `needle` (used to keep attachment content an undo or redo could
    /// bring back; see [`crate::attachments`]).
    pub(crate) fn mentions(&self, needle: &[u8]) -> bool {
        let contains = |hay: &[u8]| hay.windows(needle.len()).any(|w| w == needle);
        self.undo.iter().chain(self.redo.iter()).any(|step| {
            step.changes.iter().any(|d| {
                d.before.as_deref().is_some_and(contains)
                    || d.after.as_deref().is_some_and(contains)
            })
        })
    }

    fn top(&self, mode: WriteMode) -> Option<&Step> {
        match mode {
            WriteMode::Undo => self.undo.back(),
            WriteMode::Redo => self.redo.last(),
            WriteMode::Normal | WriteMode::NoUndo => None,
        }
    }

    /// Updates the stacks once a commit made in `mode` has landed. `diffs`
    /// are the commit's captured changes; `reset` is `true` when it reset a
    /// collection as a whole.
    pub(crate) fn after_commit(&mut self, mode: WriteMode, diffs: Vec<DocDiff>, reset: bool) {
        match mode {
            WriteMode::Normal => {
                if reset {
                    self.undo.clear();
                    self.redo.clear();
                    return;
                }
                let changes: Vec<DocDiff> = diffs
                    .into_iter()
                    .filter(|d| self.covers(&d.collection))
                    .collect();
                if changes.is_empty() {
                    return;
                }
                self.redo.clear();
                self.undo.push_back(Step { changes });
                while self.undo.len() > self.limit.max(1) {
                    self.undo.pop_front();
                }
            }
            WriteMode::Undo => {
                if let Some(step) = self.undo.pop_back() {
                    self.redo.push(step);
                }
            }
            WriteMode::Redo => {
                if let Some(step) = self.redo.pop() {
                    self.undo.push_back(step);
                }
            }
            WriteMode::NoUndo => {
                if reset {
                    self.undo.clear();
                    self.redo.clear();
                }
            }
        }
    }

    fn state(&self) -> UndoState {
        UndoState {
            can_undo: !self.undo.is_empty(),
            can_redo: !self.redo.is_empty(),
            undo_depth: self.undo.len(),
            redo_depth: self.redo.len(),
        }
    }
}

/// Undo bookkeeping of a [`Database`].
#[derive(Debug, Default)]
pub(crate) struct UndoHistory {
    enabled: AtomicBool,
    stacks: Mutex<Option<Stacks>>,
    /// Mirrors of the stack depths, readable without the lock (the lock is
    /// held for the whole of a write).
    undo_depth: AtomicUsize,
    redo_depth: AtomicUsize,
}

impl UndoHistory {
    pub(crate) fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, Option<Stacks>> {
        self.stacks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Refreshes the lock-free depth mirrors from `stacks`.
    pub(crate) fn publish(&self, stacks: Option<&Stacks>) {
        let s = stacks.map(Stacks::state).unwrap_or_default();
        self.undo_depth.store(s.undo_depth, Ordering::SeqCst);
        self.redo_depth.store(s.redo_depth, Ordering::SeqCst);
    }
}

fn parse_stored(bytes: &[u8]) -> Result<Value, NookError> {
    serde_json::from_slice(bytes).map_err(|e| NookError::Corruption {
        msg: format!("corrupt document json: {e}"),
    })
}

/// A conflict found while applying a step.
struct Blocked {
    collection: String,
    id: String,
    reason: String,
}

impl Blocked {
    fn new(d: &DocDiff, reason: String) -> Self {
        Self {
            collection: d.collection.clone(),
            id: String::from_utf8_lossy(&d.id).into_owned(),
            reason,
        }
    }
}

/// Writes the images of `step` that `mode` restores (before-images for
/// undo, after-images for redo), maintaining every secondary index.
///
/// Two passes: first every document is checked against the image the step
/// expects and removed with its index entries; then every target image is
/// stored with unique pre-checks. Removing everything first lets a step
/// that swapped unique values between documents be undone.
fn apply_step(
    tx: &mut WriteTx<'_>,
    schema: &SchemaIr,
    step: &Step,
    mode: WriteMode,
    mark: crate::attachments::Mark,
    blocked: &mut Option<Blocked>,
) -> Result<(), NookError> {
    let undo = mode == WriteMode::Undo;
    let block = |blocked: &mut Option<Blocked>, d: &DocDiff, reason: String| {
        let b = Blocked::new(d, reason);
        let msg = format!(
            "cannot {} the change to {}/{}: {}",
            if undo { "undo" } else { "redo" },
            b.collection,
            b.id,
            b.reason
        );
        *blocked = Some(b);
        NookError::Conflict { msg }
    };
    let ir_of = |name: &str| {
        schema.collection(name).ok_or_else(|| NookError::Schema {
            msg: format!("unknown collection {name:?}"),
        })
    };
    for d in &step.changes {
        let ir = ir_of(&d.collection)?;
        let expected = if undo { &d.after } else { &d.before };
        let current = tx.get(&d.collection, &d.id)?;
        if current != *expected {
            let reason = match (&current, expected) {
                (None, _) => "the document was deleted since",
                (Some(_), None) => "a document with this id was created since",
                (Some(_), Some(_)) => "the document was changed since",
            };
            return Err(block(blocked, d, reason.to_string()));
        }
        if let Some(bytes) = current {
            let doc = parse_stored(&bytes)?;
            for idx in &ir.indexes {
                delete_doc_entry(tx, &d.collection, idx, &doc, &d.id)?;
            }
            crate::attachments::release_doc(tx, ir, &doc, mark)?;
            tx.delete(&d.collection, &d.id)?;
        }
    }
    for d in &step.changes {
        let ir = ir_of(&d.collection)?;
        let target = if undo { &d.before } else { &d.after };
        let Some(bytes) = target else { continue };
        let doc = parse_stored(bytes)?;
        validate_document(ir, &doc)?;
        for idx in &ir.indexes {
            if idx.unique && tuple_exists_writing(tx, &d.collection, idx, &doc)? {
                let reason = format!(
                    "another document now holds its unique {}",
                    idx.display_name()
                );
                return Err(block(blocked, d, reason));
            }
        }
        match crate::attachments::acquire_doc(tx, ir, &doc) {
            Err(e) if e.kind() == crate::error::NookErrorKind::InvalidArg => {
                let reason = "its attachment content is no longer stored".to_string();
                return Err(block(blocked, d, reason));
            }
            other => other?,
        }
        tx.put(&d.collection, &d.id, bytes)?;
        for idx in &ir.indexes {
            put_doc_entry(tx, &d.collection, idx, &doc, &d.id)?;
        }
    }
    Ok(())
}

impl Database {
    /// Enables undo and redo on this handle with `opts`, starting from empty
    /// stacks. Writes committed before this call cannot be undone.
    pub fn enable_undo(&self, opts: UndoOptions) {
        let mut stacks = self.undo.lock();
        *stacks = Some(Stacks {
            undo: VecDeque::new(),
            redo: Vec::new(),
            limit: opts.limit.max(1),
            scope: opts.collections.map(|c| c.into_iter().collect()),
        });
        self.undo.publish(stacks.as_ref());
        drop(stacks);
        self.undo.enabled.store(true, Ordering::SeqCst);
    }

    /// `true` once [`Self::enable_undo`] was called on this handle.
    #[must_use]
    pub fn undo_enabled(&self) -> bool {
        self.undo.is_enabled()
    }

    /// The current undo and redo depths. Never waits for a running write.
    #[must_use]
    pub fn undo_state(&self) -> UndoState {
        let undo_depth = self.undo.undo_depth.load(Ordering::SeqCst);
        let redo_depth = self.undo.redo_depth.load(Ordering::SeqCst);
        UndoState {
            can_undo: undo_depth > 0,
            can_redo: redo_depth > 0,
            undo_depth,
            redo_depth,
        }
    }

    /// Discards every undo and redo step.
    pub fn clear_undo(&self) {
        let mut stacks = self.undo.lock();
        if let Some(s) = stacks.as_mut() {
            s.undo.clear();
            s.redo.clear();
        }
        self.undo.publish(stacks.as_ref());
    }

    /// Undoes the most recent undoable commit not undone yet, as a new
    /// commit. See the [module docs](crate::undo).
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` when undo is not enabled; storage errors.
    /// A conflict is not an error: it is reported as
    /// [`UndoOutcome::Conflict`].
    pub fn undo(&self, schema: &SchemaIr) -> Result<UndoOutcome, NookError> {
        self.run_step(schema, WriteMode::Undo)
    }

    /// Redoes the most recently undone step, as a new commit.
    ///
    /// # Errors
    ///
    /// As [`Self::undo`].
    pub fn redo(&self, schema: &SchemaIr) -> Result<UndoOutcome, NookError> {
        self.run_step(schema, WriteMode::Redo)
    }

    fn run_step(&self, schema: &SchemaIr, mode: WriteMode) -> Result<UndoOutcome, NookError> {
        if !self.undo.is_enabled() {
            return Err(NookError::InvalidArg {
                msg: "undo is not enabled on this database; open it with the undo option"
                    .to_string(),
            });
        }
        let mut blocked = None;
        let result = self.write_as(mode, |tx, stacks| {
            let Some(step) = stacks.and_then(|s| s.top(mode)) else {
                return Ok(None);
            };
            apply_step(tx, schema, step, mode, self.attachment_mark(), &mut blocked)?;
            let collections: BTreeSet<&str> =
                step.changes.iter().map(|d| d.collection.as_str()).collect();
            Ok(Some(collections.into_iter().map(str::to_string).collect()))
        });
        match (result, blocked) {
            (Ok(Some(collections)), _) => Ok(UndoOutcome::Applied { collections }),
            (Ok(None), _) => Ok(UndoOutcome::Empty),
            (Err(_), Some(b)) => Ok(UndoOutcome::Conflict {
                collection: b.collection,
                id: b.id,
                reason: b.reason,
            }),
            (Err(e), None) => Err(e),
        }
    }
}
