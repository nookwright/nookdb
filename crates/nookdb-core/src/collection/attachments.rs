//! Attachment operations of a [`Collection`]: put, get and remove the file
//! held in an `attachment` field. Storage, deduplication and reference
//! counting live in [`crate::attachments`].

use serde_json::{json, Value};

use super::{Collection, DocSource};
use crate::attachments::{
    self, checked_input, digest_of, meta_of, mime_accepted, AttachSource, AttachmentInput,
    AttachmentMeta, DEFAULT_CHUNK_SIZE,
};
use crate::error::NookError;
use crate::schema::ir::{FieldIr, FieldType};
use crate::storage::{ReadTx, WriteTx};
use crate::update::UpdateSpec;

/// What [`Collection::attachment_info`] returns: the metadata and how the
/// content is chunked, for reading it one chunk at a time with
/// [`crate::Database::read_attachment_chunk`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentInfo {
    /// The metadata the document holds.
    pub meta: AttachmentMeta,
    /// Number of chunks (`0` for empty content).
    pub chunks: u32,
}

impl Collection<'_> {
    /// The attachment field `field`.
    ///
    /// # Errors
    ///
    /// `NookError::Schema` when the collection has no attachment field
    /// named `field`.
    fn attachment_field(&self, field: &str) -> Result<&FieldIr, NookError> {
        self.ir
            .field(field)
            .filter(|f| f.ty == FieldType::Attachment)
            .ok_or_else(|| NookError::Schema {
                msg: format!(
                    "collection {:?} has no attachment field {field:?}",
                    self.name
                ),
            })
    }

    /// The filter that selects the document `doc_id`.
    fn id_filter(&self, doc_id: &str) -> Value {
        json!({ self.ir.id_field.as_str(): doc_id })
    }

    /// The stored document `doc_id` read from `src`.
    fn stored_doc<S: DocSource + ?Sized>(
        &self,
        src: &S,
        doc_id: &str,
    ) -> Result<Option<Value>, NookError> {
        src.get_doc(&self.name, doc_id.as_bytes())?
            .map(|b| self.decode(&b))
            .transpose()
    }

    fn missing_doc(&self, doc_id: &str) -> NookError {
        NookError::InvalidArg {
            msg: format!(
                "no document with id {doc_id:?} in collection {:?}",
                self.name
            ),
        }
    }

    /// Stores `data` as the attachment `field` of the document `doc_id`,
    /// replacing (and releasing) the attachment it held. The content and the
    /// document change in one write transaction. Returns the metadata the
    /// document now holds.
    ///
    /// # Errors
    ///
    /// As [`Self::put_attachment_in_tx`].
    pub fn put_attachment(
        &self,
        doc_id: &str,
        field: &str,
        data: &[u8],
        input: &AttachmentInput,
    ) -> Result<AttachmentMeta, NookError> {
        self.check_upload(field, data.len(), input)?;
        self.db
            .write(|tx| self.put_attachment_in_tx(tx, doc_id, field, data, input))
    }

    /// Checks what can be checked before taking the writer slot.
    fn check_upload(
        &self,
        field: &str,
        len: usize,
        input: &AttachmentInput,
    ) -> Result<(String, String), NookError> {
        let f = self.attachment_field(field)?;
        let size = u64::try_from(len).unwrap_or(u64::MAX);
        let global = self.db.max_attachment_size();
        let limit = f.max_size.map_or(global, |m| m.min(global));
        if size > limit {
            return Err(NookError::InvalidArg {
                msg: format!(
                    "attachment too large: {size} bytes exceeds the {limit}-byte limit of {}.{field}",
                    self.name
                ),
            });
        }
        let (name, mime) = checked_input(input)?;
        if !mime_accepted(&f.accept, &mime) {
            return Err(NookError::InvalidArg {
                msg: format!(
                    "{}.{field} does not accept {mime:?} (accepts {})",
                    self.name,
                    f.accept.join(", ")
                ),
            });
        }
        Ok((name, mime))
    }

    /// Variant of [`Self::put_attachment`] that runs inside the
    /// caller-supplied [`WriteTx`].
    ///
    /// # Errors
    ///
    /// - `NookError::Schema` — `field` is not an attachment field, or the
    ///   updated document fails validation.
    /// - `NookError::InvalidArg` — no document has id `doc_id`; `data` is
    ///   larger than the field's `maxSize` or the database limit; the MIME
    ///   type is malformed or not accepted by the field; the name is too
    ///   long.
    /// - storage errors.
    pub fn put_attachment_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        doc_id: &str,
        field: &str,
        data: &[u8],
        input: &AttachmentInput,
    ) -> Result<AttachmentMeta, NookError> {
        let (name, mime) = self.check_upload(field, data.len(), input)?;
        if self.stored_doc(&*tx, doc_id)?.is_none() {
            return Err(self.missing_doc(doc_id));
        }
        let digest =
            attachments::store_content(tx, data, DEFAULT_CHUNK_SIZE, self.db.attachment_mark())?;
        let meta = AttachmentMeta {
            id: input
                .id
                .clone()
                .unwrap_or_else(attachments::new_attachment_id),
            name,
            mime,
            size: u64::try_from(data.len()).unwrap_or(u64::MAX),
            sha256: attachments_hex(&digest),
        };
        let spec = UpdateSpec::parse(&json!({ "$set": { field: meta.to_json() } }), self.ir)?;
        self.apply_update_in_tx(tx, &self.id_filter(doc_id), &spec)?;
        Ok(meta)
    }

    /// Removes the attachment `field` of the document `doc_id` (sets it to
    /// `null` when the field is nullable, removes it otherwise) and
    /// releases its content. Returns `false` when the document held no
    /// attachment there.
    ///
    /// # Errors
    ///
    /// As [`Self::remove_attachment_in_tx`].
    pub fn remove_attachment(&self, doc_id: &str, field: &str) -> Result<bool, NookError> {
        self.attachment_field(field)?;
        self.db
            .write(|tx| self.remove_attachment_in_tx(tx, doc_id, field))
    }

    /// Variant of [`Self::remove_attachment`] that runs inside the
    /// caller-supplied [`WriteTx`].
    ///
    /// # Errors
    ///
    /// `NookError::Schema` when `field` is not an attachment field;
    /// `NookError::InvalidArg` when no document has id `doc_id`; storage
    /// errors.
    pub fn remove_attachment_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        doc_id: &str,
        field: &str,
    ) -> Result<bool, NookError> {
        let f = self.attachment_field(field)?;
        let Some(doc) = self.stored_doc(&*tx, doc_id)? else {
            return Err(self.missing_doc(doc_id));
        };
        if meta_of(field, doc.get(field))?.is_none() {
            return Ok(false);
        }
        let ops = if f.nullable {
            json!({ "$set": { field: Value::Null } })
        } else {
            json!({ "$unset": { field: true } })
        };
        let spec = UpdateSpec::parse(&ops, self.ir)?;
        self.apply_update_in_tx(tx, &self.id_filter(doc_id), &spec)?;
        Ok(true)
    }

    /// Shared body of the attachment reads.
    fn attachment_from<S: DocSource + AttachSource + ?Sized>(
        &self,
        src: &S,
        doc_id: &str,
        field: &str,
    ) -> Result<Option<(AttachmentMeta, attachments::Record)>, NookError> {
        self.attachment_field(field)?;
        let Some(doc) = self.stored_doc(src, doc_id)? else {
            return Ok(None);
        };
        let Some(meta) = meta_of(field, doc.get(field))? else {
            return Ok(None);
        };
        let rec =
            attachments::record(src, &digest_of(&meta)?)?.ok_or_else(|| NookError::Corruption {
                msg: format!(
                    "{}.{field} of {doc_id:?} names attachment content {} that is not stored",
                    self.name, meta.sha256
                ),
            })?;
        Ok(Some((meta, rec)))
    }

    fn read_attachment<S: DocSource + AttachSource + ?Sized>(
        &self,
        src: &S,
        doc_id: &str,
        field: &str,
    ) -> Result<Option<(AttachmentMeta, Vec<u8>)>, NookError> {
        let Some((meta, _)) = self.attachment_from(src, doc_id, field)? else {
            return Ok(None);
        };
        let data = attachments::read_content(src, &digest_of(&meta)?)?.ok_or_else(|| {
            NookError::Corruption {
                msg: format!("attachment content {} vanished", meta.sha256),
            }
        })?;
        Ok(Some((meta, data)))
    }

    /// The attachment `field` of the document `doc_id`, content included,
    /// or `None` when there is no such document or it holds no attachment
    /// there. Read from one snapshot.
    ///
    /// # Errors
    ///
    /// `NookError::Schema` when `field` is not an attachment field;
    /// `NookError::Corruption` when the content is missing or incomplete;
    /// storage errors.
    pub fn get_attachment(
        &self,
        doc_id: &str,
        field: &str,
    ) -> Result<Option<(AttachmentMeta, Vec<u8>)>, NookError> {
        self.db
            .read(|tx: &ReadTx| self.read_attachment(tx, doc_id, field))
    }

    /// [`Self::get_attachment`] as the write transaction `tx` sees it.
    ///
    /// # Errors
    ///
    /// As [`Self::get_attachment`].
    pub fn get_attachment_in_tx(
        &self,
        tx: &WriteTx<'_>,
        doc_id: &str,
        field: &str,
    ) -> Result<Option<(AttachmentMeta, Vec<u8>)>, NookError> {
        self.read_attachment(tx, doc_id, field)
    }

    /// The metadata of the attachment `field` of the document `doc_id` and
    /// its chunk count, without reading the content; `None` as in
    /// [`Self::get_attachment`]. Read the chunks with
    /// [`crate::Database::read_attachment_chunk`].
    ///
    /// # Errors
    ///
    /// As [`Self::get_attachment`].
    pub fn attachment_info(
        &self,
        doc_id: &str,
        field: &str,
    ) -> Result<Option<AttachmentInfo>, NookError> {
        self.db.read(|tx: &ReadTx| {
            Ok(self
                .attachment_from(tx, doc_id, field)?
                .map(|(meta, rec)| AttachmentInfo {
                    meta,
                    chunks: rec.chunks(),
                }))
        })
    }
}

fn attachments_hex(d: &attachments::Digest32) -> String {
    use std::fmt::Write as _;
    d.iter().fold(String::with_capacity(64), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}
