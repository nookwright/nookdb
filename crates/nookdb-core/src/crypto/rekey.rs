//! Changing the key of an encrypted database in place.
use std::sync::Arc;

use zeroize::Zeroizing;

use super::{write_header, EncryptionKey, Keyring};
use crate::codec::collection_of_composite;
use crate::database::{map_redb_commit_error, map_redb_tx_error, Database};
use crate::error::NookError;
use crate::schema::ir::SchemaIr;
use crate::storage::WriteTx;

impl Database {
    /// Re-encrypts the database with `new_key`, or decrypts it for `None`,
    /// in one write transaction: either everything is under the new key
    /// afterwards, or (after an error or a crash) nothing changed.
    ///
    /// Every document is re-encrypted under a new salt (so every id token
    /// changes), attachment content is re-encrypted under new storage ids,
    /// the change log is re-encrypted, and the index and search
    /// tables are rebuilt from the documents. With `schema` they are
    /// rebuilt in the same transaction; without it they are emptied, and the
    /// next [`crate::index::sync_indexes`] rebuilds them.
    ///
    /// Old ciphertext may remain in the file's free pages until redb reuses
    /// them; it can only be read with the old key. For a clean break after a
    /// suspected key compromise, back the database up and restore it into a
    /// new file instead.
    ///
    /// Concurrent readers keep seeing the state they started from; writers
    /// wait for the rekey.
    ///
    /// # Errors
    ///
    /// - `NookError::Encryption` when the database is not encrypted and
    ///   `new_key` is `Some`: encrypting in place would leave the old
    ///   plaintext in free pages; back it up and restore the backup into a
    ///   new database opened with the key instead. (`None` on an
    ///   unencrypted database does nothing.)
    /// - `NookError::Schema` when `schema` has a searchable field that is
    ///   not marked plaintext and `new_key` is `Some`.
    /// - `NookError::Corruption` when a stored value fails authentication.
    /// - Storage and transaction errors.
    pub fn rekey(
        &self,
        new_key: Option<&EncryptionKey>,
        schema: Option<&SchemaIr>,
    ) -> Result<(), NookError> {
        if let (Some(s), Some(_)) = (schema, new_key) {
            super::check_schema(s)?;
        }
        let txn = self.inner.begin_write().map_err(map_redb_tx_error)?;
        // The writer slot is held: no other transaction can change the keys.
        let Some(old) = self.keyring() else {
            drop(txn);
            return match new_key {
                None => Ok(()),
                Some(_) => Err(NookError::Encryption {
                    msg: "the database is not encrypted. Encrypting it in place would leave \
                          its current contents readable in the file's free pages: back it \
                          up and restore the backup into a new database opened with the key"
                        .to_string(),
                }),
            };
        };
        let new = new_key.map(Keyring::generate).transpose()?.map(Arc::new);
        {
            let mut tx = WriteTx::new(&txn, Some(old.clone()))?;
            let mut docs = Vec::new();
            for (k, v) in tx.entries_raw()? {
                let collection = collection_of_composite(&k)
                    .ok_or_else(|| NookError::Corruption {
                        msg: "malformed stored key".to_string(),
                    })?
                    .to_string();
                let (id, value) = old.open_doc(&k, &v)?;
                // Wiped on drop, also when the rekey fails halfway.
                docs.push((collection, id, Zeroizing::new(value)));
            }
            // Attachment content: re-encrypted (or decrypted) chunk by
            // chunk under new storage ids, in this same transaction.
            crate::attachments::rekey_rows(&mut tx, Some(old.as_ref()), new.as_deref())?;
            // Empties the index and search tables too, but keeps the
            // attachment table just rewritten.
            tx.clear_documents()?;
            tx.set_crypto(new.clone());
            for (collection, id, value) in &docs {
                tx.put_rewritten(collection, id, value)?;
            }
            if let Some(schema) = schema {
                crate::index::sync::rebuild(&mut tx, schema)?;
            }
        }
        crate::changelog::reencode(&txn, Some(&old), new.as_deref())?;
        write_header(&txn, new.as_deref())?;
        self.bump_commit_seq();
        // Swap the keys while the writer slot is still held, so the next
        // transaction pairs the new state with the new keys.
        let mut keys = self.crypto_write();
        txn.commit().map_err(map_redb_commit_error)?;
        *keys = new;
        drop(keys);
        Ok(())
    }
}
