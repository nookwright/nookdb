//! In-place document rewrites: [`Collection::update`] and
//! [`Collection::upsert`].
//!
//! A rewrite removes the stored document and its index entries, then stores
//! the new version through the regular insert path (existing-id and unique
//! pre-checks against the in-flight write transaction, index maintenance),
//! all inside one write transaction. Any failure rolls the whole operation
//! back.

use serde_json::Value;

use super::Collection;
use crate::codec::doc::encode_document;
use crate::error::NookError;
use crate::query::QueryOptions;
use crate::schema::validate::validate_document;
use crate::storage::WriteTx;
use crate::update::UpdateSpec;

/// What [`Collection::upsert`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpsertOutcome {
    /// No document had the id: the document was inserted.
    Inserted,
    /// A document with the id existed and was replaced as a whole.
    Replaced,
}

impl UpsertOutcome {
    /// `"inserted"` or `"replaced"`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Inserted => "inserted",
            Self::Replaced => "replaced",
        }
    }
}

impl Collection<'_> {
    /// Applies the update operators `ops` (see [`crate::update`]) to every
    /// document matching `filter`, in one write transaction.
    ///
    /// Each updated document is validated against the schema and its
    /// secondary indexes are maintained. If any document fails (invalid
    /// result, unique-index conflict, id change), nothing is written.
    ///
    /// Returns the number of matching documents. A document the update
    /// leaves unchanged is counted but not rewritten.
    ///
    /// # Errors
    ///
    /// - `NookError::InvalidArg` — malformed `filter` or `ops` (see
    ///   [`UpdateSpec::parse`]), or an operator that does not fit a stored
    ///   value (e.g. `$inc` on a non-number).
    /// - `NookError::Schema` — an unknown field, a result that fails schema
    ///   validation, or an attempt to change the id field.
    /// - `NookError::Conflict` — a result collides on a unique index.
    /// - storage errors propagated from the write transaction.
    pub fn update(&self, filter: &Value, ops: &Value) -> Result<usize, NookError> {
        let spec = UpdateSpec::parse(ops, self.ir)?;
        self.db
            .write(|tx| self.apply_update_in_tx(tx, filter, &spec))
    }

    /// Variant of [`Self::update`] that runs inside the caller-supplied
    /// [`WriteTx`]. Matches are resolved against `tx`'s own uncommitted
    /// view, so documents written earlier in the transaction are updated.
    ///
    /// On error the caller must roll `tx` back: documents updated before
    /// the failing one have already been rewritten in `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::update`].
    pub fn update_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        filter: &Value,
        ops: &Value,
    ) -> Result<usize, NookError> {
        let spec = UpdateSpec::parse(ops, self.ir)?;
        self.apply_update_in_tx(tx, filter, &spec)
    }

    fn apply_update_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        filter: &Value,
        spec: &UpdateSpec,
    ) -> Result<usize, NookError> {
        let matched = self.find_from(&*tx, filter, &QueryOptions::default())?;
        for old in &matched {
            let new = spec.apply(old, &self.ir.id_field)?;
            if new != *old {
                self.replace_in_tx(tx, old, &new)?;
            }
        }
        Ok(matched.len())
    }

    /// Inserts `doc` if no document has its id, otherwise replaces the
    /// stored document with `doc` as a whole. One write transaction;
    /// validated and index-maintained like [`Self::insert`].
    ///
    /// # Errors
    ///
    /// As [`Self::insert`], except that an existing id is not a conflict.
    pub fn upsert(&self, doc: &Value) -> Result<UpsertOutcome, NookError> {
        validate_document(self.ir, doc)?;
        self.checked_id(doc)?;
        self.db.write(|tx| self.upsert_in_tx(tx, doc))
    }

    /// Variant of [`Self::upsert`] that runs inside the caller-supplied
    /// [`WriteTx`]; a document written earlier in the transaction counts as
    /// existing.
    ///
    /// # Errors
    ///
    /// As [`Self::upsert`].
    pub fn upsert_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        doc: &Value,
    ) -> Result<UpsertOutcome, NookError> {
        validate_document(self.ir, doc)?;
        let id = self.checked_id(doc)?;
        match tx.get(&self.name, &id)? {
            None => {
                let bytes = encode_document(self.ir, doc, self.codec.as_ref())?;
                self.insert_validated_in_tx(tx, doc, &id, &bytes)?;
                Ok(UpsertOutcome::Inserted)
            }
            Some(stored) => {
                let old = self.decode(&stored)?;
                if old != *doc {
                    self.replace_in_tx(tx, &old, doc)?;
                }
                Ok(UpsertOutcome::Replaced)
            }
        }
    }

    /// The id of `doc` as bytes, rejecting a NUL byte like `insert` does.
    fn checked_id(&self, doc: &Value) -> Result<Vec<u8>, NookError> {
        let id = self.doc_id(doc)?;
        if id.contains('\0') {
            return Err(NookError::InvalidArg {
                msg: format!(
                    "id field {:?} must not contain a NUL byte",
                    self.ir.id_field
                ),
            });
        }
        Ok(id.as_bytes().to_vec())
    }

    /// Rewrites the stored document `old` as `new` (same id) inside `tx`:
    /// validates `new`, removes `old` and its index entries, then stores
    /// `new` through the insert path so unique indexes are checked against
    /// the transaction's current state.
    fn replace_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        old: &Value,
        new: &Value,
    ) -> Result<(), NookError> {
        validate_document(self.ir, new)?;
        let id = self.doc_id(old)?.as_bytes().to_vec();
        let bytes = encode_document(self.ir, new, self.codec.as_ref())?;
        self.delete_victims_in_tx(tx, std::slice::from_ref(old))?;
        self.insert_validated_in_tx(tx, new, &id, &bytes)?;
        tx.record_update(&self.name, &id);
        Ok(())
    }
}
