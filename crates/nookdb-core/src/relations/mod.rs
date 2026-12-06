//! References between documents (`s.ref` on the JavaScript side).
//!
//! A reference field stores the id of a document of a target collection
//! (possibly its own). It is declared in the schema descriptor as
//!
//! ```json
//! { "name": "authorId", "type": "ref",
//!   "ref": { "collection": "users", "onDelete": "restrict", "as": "author" } }
//! ```
//!
//! and compiles to a string field ([`FieldIr::reference`] set). Arrays of
//! references are not supported.
//!
//! # Integrity
//!
//! Every write keeps references pointing at stored documents, inside the
//! write transaction and so seeing its earlier writes: an insert, an upsert
//! or an update whose reference names no document fails with
//! [`NookError::Reference`]. A `null` or absent (optional) reference is
//! never checked. `insert_many` checks references once the whole batch is
//! stored, so a batch may contain both a document and the documents that
//! reference it, in any order.
//!
//! # Deleting a referenced document
//!
//! Each reference carries an [`OnDelete`] rule, applied in the delete's own
//! write transaction: `restrict` (the default) fails the delete while a
//! document outside the delete references it, `cascade` deletes the
//! referencing documents too (recursively, across collections, each
//! document once so cycles terminate) and `setNull` sets the reference to
//! `null` (the field must be nullable).
//!
//! # Reading related documents
//!
//! [`QueryOptions::include`](crate::query::QueryOptions::include) names
//! relations whose documents are added to each result document under the
//! relation name: the field name without a trailing `Id` / `_id`
//! ([`relation_name`]), or the name given with `as`. The related documents
//! are read in the same snapshot as the query, once per distinct id.
//!
//! # Indexes
//!
//! Every reference field is indexed (a non-unique index is added unless a
//! declared index already starts with the field), so finding the documents
//! that reference a document is an index read.
//!
//! # Existing data
//!
//! A reference added to a collection that already holds documents is
//! verified once, by [`verify_references`], which the JavaScript `open`
//! runs after the migrations.
//!
//! [`FieldIr::reference`]: crate::schema::ir::FieldIr::reference
//! [`OnDelete`]: crate::schema::ir::OnDelete
//! [`relation_name`]: crate::schema::ir::relation_name
//! [`NookError::Reference`]: crate::error::NookError::Reference

pub(crate) mod schema;
mod verify;

pub(crate) use verify::verify_in;
pub use verify::{verify_references, ReferenceCheckReport};
