//! File attachments on the JS-facing `Database`: put, get, stream and
//! remove the file held in an `attachment` field, at the top level and
//! inside `db.transaction`.

use std::sync::Arc;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use nookdb_core::collection::Collection;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{AttachmentInput, AttachmentMeta, Database as CoreDatabase, NookError, WriteTx};
use serde_json::Value;

use crate::database::{JsDatabase, OpOutcome, PendingOp};
use crate::error::{map_join_error, map_nook_error};

/// An attachment read in full: its metadata (JSON) and its content.
#[napi(object)]
pub struct JsAttachment {
    /// `{ id, name, mime, size, sha256 }` as JSON.
    pub meta: String,
    pub data: Buffer,
}

/// A `tx.putAttachment(...)` operation, kept so the transaction can be
/// replayed. The upload id is fixed when the operation is first applied, so
/// a replay stores the same metadata.
pub(crate) struct PutOp {
    collection: String,
    doc_id: String,
    field: String,
    data: Arc<Vec<u8>>,
    input: AttachmentInput,
}

/// A `tx.removeAttachment(...)` operation.
pub(crate) struct RemoveOp {
    collection: String,
    doc_id: String,
    field: String,
}

/// Reads `maxAttachmentSize` (bytes, a non-negative integer) from
/// `openWithSchema`'s options JSON.
pub(crate) fn parse_open_options(json: Option<&str>) -> Result<Option<u64>, NookError> {
    let Some(json) = json else { return Ok(None) };
    let v: Value = serde_json::from_str(json).map_err(|e| NookError::InvalidArg {
        msg: format!("invalid open options JSON: {e}"),
    })?;
    match v.get("maxAttachmentSize") {
        None | Some(Value::Null) => Ok(None),
        Some(n) => n.as_u64().map(Some).ok_or_else(|| NookError::InvalidArg {
            msg: "maxAttachmentSize must be a non-negative integer".to_string(),
        }),
    }
}

fn input(name: Option<String>, mime: Option<String>, id: Option<String>) -> AttachmentInput {
    AttachmentInput {
        name: name.unwrap_or_default(),
        mime,
        id,
    }
}

fn meta_json(meta: &AttachmentMeta) -> String {
    meta.to_json().to_string()
}

pub(crate) fn apply_put(
    db: &CoreDatabase,
    schema: &SchemaIr,
    tx: &mut WriteTx<'_>,
    op: &PutOp,
) -> Result<OpOutcome, NookError> {
    let meta = Collection::new(db, schema, &op.collection)?
        .put_attachment_in_tx(tx, &op.doc_id, &op.field, &op.data, &op.input)?;
    Ok(OpOutcome::Json(meta_json(&meta)))
}

pub(crate) fn apply_remove(
    db: &CoreDatabase,
    schema: &SchemaIr,
    tx: &mut WriteTx<'_>,
    op: &RemoveOp,
) -> Result<OpOutcome, NookError> {
    Ok(OpOutcome::Flag(
        Collection::new(db, schema, &op.collection)?
            .remove_attachment_in_tx(tx, &op.doc_id, &op.field)?,
    ))
}

fn no_outcome() -> NookError {
    NookError::Transaction {
        msg: "attachment operation produced no outcome".to_string(),
    }
}

#[napi]
impl JsDatabase {
    /// Stores `data` as the attachment `field` of document `docId` in
    /// `collection` (content and document in one write transaction) and
    /// returns the metadata the document now holds, as JSON.
    #[napi(js_name = "putAttachment")]
    pub async fn put_attachment(
        &self,
        collection: String,
        doc_id: String,
        field: String,
        data: Buffer,
        name: Option<String>,
        mime: Option<String>,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let data: Vec<u8> = data.into();
        let input = input(name, mime, None);
        let meta = tokio::task::spawn_blocking(move || {
            Collection::new(&db, &schema, &collection)?
                .put_attachment(&doc_id, &field, &data, &input)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(meta_json(&meta))
    }

    /// The attachment `field` of document `docId`, content included, or
    /// `null` when there is none.
    #[napi(js_name = "getAttachment")]
    pub async fn get_attachment(
        &self,
        collection: String,
        doc_id: String,
        field: String,
    ) -> napi::Result<Option<JsAttachment>> {
        let (db, schema) = self.get_db_and_schema()?;
        let got = tokio::task::spawn_blocking(move || {
            Collection::new(&db, &schema, &collection)?.get_attachment(&doc_id, &field)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(got.map(|(meta, data)| JsAttachment {
            meta: meta_json(&meta),
            data: Buffer::from(data),
        }))
    }

    /// `{"meta": {...}, "chunks": n}` for the attachment `field` of
    /// document `docId`, without its content, or `null`.
    #[napi(js_name = "attachmentInfo")]
    pub async fn attachment_info(
        &self,
        collection: String,
        doc_id: String,
        field: String,
    ) -> napi::Result<Option<String>> {
        let (db, schema) = self.get_db_and_schema()?;
        let info = tokio::task::spawn_blocking(move || {
            Collection::new(&db, &schema, &collection)?.attachment_info(&doc_id, &field)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(info.map(|i| {
            serde_json::json!({ "meta": i.meta.to_json(), "chunks": i.chunks }).to_string()
        }))
    }

    /// Chunk `index` of the content with SHA-256 `sha256`, or `null` when it
    /// is not stored (any more).
    #[napi(js_name = "readAttachmentChunk")]
    pub async fn read_attachment_chunk(
        &self,
        sha256: String,
        index: u32,
    ) -> napi::Result<Option<Buffer>> {
        let db = self.get_db()?;
        let chunk = tokio::task::spawn_blocking(move || db.read_attachment_chunk(&sha256, index))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)?;
        Ok(chunk.map(Buffer::from))
    }

    /// Clears the attachment `field` of document `docId` and releases its
    /// content. `false` when the document held none.
    #[napi(js_name = "removeAttachment")]
    pub async fn remove_attachment(
        &self,
        collection: String,
        doc_id: String,
        field: String,
    ) -> napi::Result<bool> {
        let (db, schema) = self.get_db_and_schema()?;
        tokio::task::spawn_blocking(move || {
            Collection::new(&db, &schema, &collection)?.remove_attachment(&doc_id, &field)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// The largest attachment this database accepts, in bytes.
    #[napi(js_name = "maxAttachmentSize")]
    pub fn max_attachment_size(&self) -> napi::Result<i64> {
        let db = self.get_db()?;
        Ok(i64::try_from(db.max_attachment_size()).unwrap_or(i64::MAX))
    }

    /// `putAttachment` within the transaction `txHandle`.
    #[napi(js_name = "txPutAttachment")]
    #[allow(clippy::too_many_arguments)]
    pub async fn tx_put_attachment(
        &self,
        tx_handle: i64,
        collection: String,
        doc_id: String,
        field: String,
        data: Buffer,
        name: Option<String>,
        mime: Option<String>,
    ) -> napi::Result<String> {
        let op = PendingOp::PutAttachment(PutOp {
            collection,
            doc_id,
            field,
            data: Arc::new(data.into()),
            input: input(
                name,
                mime,
                Some(nookdb_core::attachments::new_attachment_id()),
            ),
        });
        match self.with_session(tx_handle, move |s| s.apply(op)).await? {
            OpOutcome::Json(meta) => Ok(meta),
            _ => Err(map_nook_error(no_outcome())),
        }
    }

    /// `removeAttachment` within the transaction `txHandle`.
    #[napi(js_name = "txRemoveAttachment")]
    pub async fn tx_remove_attachment(
        &self,
        tx_handle: i64,
        collection: String,
        doc_id: String,
        field: String,
    ) -> napi::Result<bool> {
        let op = PendingOp::RemoveAttachment(RemoveOp {
            collection,
            doc_id,
            field,
        });
        match self.with_session(tx_handle, move |s| s.apply(op)).await? {
            OpOutcome::Flag(changed) => Ok(changed),
            _ => Err(map_nook_error(no_outcome())),
        }
    }

    /// `getAttachment` as the transaction `txHandle` sees it.
    #[napi(js_name = "txGetAttachment")]
    pub async fn tx_get_attachment(
        &self,
        tx_handle: i64,
        collection: String,
        doc_id: String,
        field: String,
    ) -> napi::Result<Option<JsAttachment>> {
        let got = self
            .with_session(tx_handle, move |s| {
                s.read(&collection, |c, tx| {
                    c.get_attachment_in_tx(tx, &doc_id, &field)
                })
            })
            .await?;
        Ok(got.map(|(meta, data)| JsAttachment {
            meta: meta_json(&meta),
            data: Buffer::from(data),
        }))
    }
}
