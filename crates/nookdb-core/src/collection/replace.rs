//! In-place document rewrites: [`Collection::update`] and
//! [`Collection::upsert`].
//!
//! A rewrite removes the stored document and its index entries, then stores
//! the new version through the regular insert path (existing-id and unique
//! pre-checks against the in-flight write transaction, index maintenance),
//! all inside one write transaction. Any failure rolls the whole operation
//! back.

use std::borrow::Cow;

use serde_json::Value;

use super::Collection;
use crate::codec::doc::encode_document;
use crate::error::NookError;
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
    /// document matching `filter`, in one write transaction. The filter
    /// must be an object. Use `{}` to update all documents.
    ///
    /// Each updated document is validated against the schema and its
    /// secondary indexes are maintained. If any document fails (invalid
    /// result, unique-index conflict, id change), nothing is written.
    ///
    /// Returns the number of matching documents. A document the update
    /// leaves unchanged is counted but not rewritten (its timestamps stay
    /// as they are). In a collection with timestamps every rewritten
    /// document gets the same updated time (see [`crate::timestamps`]).
    ///
    /// # Errors
    ///
    /// - `NookError::InvalidArg` — malformed `filter` or `ops` (see
    ///   [`UpdateSpec::parse`]), or an operator that does not fit a stored
    ///   value (e.g. `$inc` on a non-number).
    /// - `NookError::Schema` — an unknown field, a result that fails schema
    ///   validation, an attempt to change the id field or a set created
    ///   timestamp, or to set the updated timestamp.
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

    pub(super) fn apply_update_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        filter: &Value,
        spec: &UpdateSpec,
    ) -> Result<usize, NookError> {
        let now = self.write_time();
        let matched = self.mutation_matches(tx, filter)?;
        for old in &matched {
            let new = spec.apply(old, &self.ir.id_field)?;
            let new = match now.as_deref() {
                Some(now) => self.ir.timestamps.stamp_update(old, new, now)?,
                None => (new != *old).then_some(new),
            };
            if let Some(new) = new {
                self.replace_in_tx(tx, old, &new)?;
            }
        }
        Ok(matched.len())
    }

    /// Inserts `doc` if no document has its id, otherwise replaces the
    /// stored document with `doc` as a whole. One write transaction;
    /// validated and index-maintained like [`Self::insert`].
    ///
    /// In a collection with timestamps, an insert stamps `doc` like
    /// [`Self::insert`]; a replacement keeps the stored created time,
    /// ignores a supplied updated time and sets it to now, unless the
    /// replacement changes nothing (see [`crate::timestamps`]).
    ///
    /// # Errors
    ///
    /// As [`Self::insert`], except that an existing id is not a conflict;
    /// also `NookError::Schema` when a replacement gives the created
    /// timestamp a value other than the stored one.
    pub fn upsert(&self, doc: &Value) -> Result<UpsertOutcome, NookError> {
        let now = self.write_time();
        // Fail before taking the writer slot when `doc` cannot be valid.
        let stamped = self.stamp_insert(doc, now.as_deref());
        validate_document(self.ir, &stamped)?;
        self.checked_id(&stamped)?;
        self.db.write(|tx| self.upsert_at(tx, doc, now.as_deref()))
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
        self.upsert_at(tx, doc, self.write_time().as_deref())
    }

    /// [`Self::upsert_in_tx`] with timestamps taken at `now` (`None` when
    /// the collection keeps none).
    fn upsert_at(
        &self,
        tx: &mut WriteTx<'_>,
        doc: &Value,
        now: Option<&str>,
    ) -> Result<UpsertOutcome, NookError> {
        let inserted = self.stamp_insert(doc, now);
        validate_document(self.ir, &inserted)?;
        let id = self.checked_id(&inserted)?;
        match tx.get(&self.name, &id)? {
            None => {
                let bytes = encode_document(self.ir, &inserted, self.codec.as_ref())?;
                self.insert_validated_in_tx(tx, &inserted, &id, &bytes)?;
                self.check_references(tx, &inserted, None)?;
                Ok(UpsertOutcome::Inserted)
            }
            Some(stored) => {
                let old = self.decode(&stored)?;
                let new = match now {
                    Some(now) => self
                        .ir
                        .timestamps
                        .stamp_replace(&old, doc, now)?
                        .map(Cow::Owned),
                    None => (old != *doc).then_some(Cow::Borrowed(doc)),
                };
                if let Some(new) = new {
                    self.replace_in_tx(tx, &old, &new)?;
                }
                Ok(UpsertOutcome::Replaced)
            }
        }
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
        self.check_references(tx, new, Some(old))?;
        tx.record_update(&self.name, &id);
        Ok(())
    }
}
