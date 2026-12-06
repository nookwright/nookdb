//! Key material and the cryptographic operations built on it.
//!
//! One [`EncryptionKey`] (32 bytes, supplied by the application) plus the
//! per-file salt yield a [`Keyring`]: one HKDF-SHA256 subkey per purpose,
//! never reused across purposes.
//!
//! | subkey | primitive | protects |
//! | --- | --- | --- |
//! | `doc` | AES-256-GCM | document values (with their id) |
//! | `seal` | AES-256-GCM | document ids stored as index / search values |
//! | `log` | AES-256-GCM | change log entries |
//! | `attach` | AES-256-GCM | attachment chunks and content records |
//! | `id_mac` | HMAC-SHA256 | document id tokens (stored keys) |
//! | `index_mac` | HMAC-SHA256 | equality index values |
//! | `attach_mac` | HMAC-SHA256 | attachment content ids (stored keys) |
//! | `check` | HMAC-SHA256 | the key check value |
//!
//! Every AEAD output is `version (1) | nonce (12) | ciphertext | tag (16)`,
//! with a fresh random nonce from the OS for every call. Every caller binds
//! the ciphertext to where it is stored through the associated data, so a
//! value moved to another record fails authentication.
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::error::NookError;

/// Length of an [`EncryptionKey`], in bytes.
pub const KEY_LEN: usize = 32;
/// Length of the per-file salt.
pub const SALT_LEN: usize = 32;
/// Length of an id token and of a hashed index value.
pub const TOKEN_LEN: usize = 32;
/// Length of an AES-GCM nonce.
const NONCE_LEN: usize = 12;
/// Length of an AES-GCM tag.
const TAG_LEN: usize = 16;
/// Version byte of every sealed value.
const SEAL_VERSION: u8 = 1;
/// Version of the key header (salt + check value).
pub const HEADER_VERSION: u8 = 1;
/// Length of the encoded key header: version, salt, check value.
pub const HEADER_LEN: usize = 1 + SALT_LEN + TOKEN_LEN;
/// Bytes a sealed value adds to its plaintext.
pub const SEAL_OVERHEAD: usize = 1 + NONCE_LEN + TAG_LEN;

type HmacSha256 = Hmac<Sha256>;

/// A 256-bit database encryption key.
///
/// The application owns the key: nookdb never writes it anywhere. The
/// bytes are wiped from memory when the key is dropped, and `Debug` never
/// prints them.
#[derive(Clone)]
pub struct EncryptionKey(Zeroizing<[u8; KEY_LEN]>);

impl EncryptionKey {
    /// Wraps exactly [`KEY_LEN`] bytes.
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` when `bytes` is not 32 bytes long. The
    /// message gives the length, never the bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, NookError> {
        let arr: [u8; KEY_LEN] = bytes.try_into().map_err(|_| NookError::InvalidArg {
            msg: format!(
                "encryption key must be exactly {KEY_LEN} bytes, got {}",
                bytes.len()
            ),
        })?;
        Ok(Self(Zeroizing::new(arr)))
    }

    /// A new random key from the operating system's CSPRNG.
    ///
    /// # Errors
    ///
    /// `NookError::Encryption` if the OS random source fails.
    pub fn generate() -> Result<Self, NookError> {
        let mut k = Zeroizing::new([0u8; KEY_LEN]);
        fill_random(k.as_mut())?;
        Ok(Self(k))
    }

    pub(crate) fn bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }
}

impl std::fmt::Debug for EncryptionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EncryptionKey(<redacted>)")
    }
}

/// Fills `buf` from the OS CSPRNG.
pub fn fill_random(buf: &mut [u8]) -> Result<(), NookError> {
    getrandom::getrandom(buf).map_err(|e| NookError::Encryption {
        msg: format!("the operating system's random number generator failed: {e}"),
    })
}

/// The subkeys of one database file.
pub struct Keyring {
    /// The application's key, kept to derive the keyring of a backup made
    /// with the same key (see [`crate::backup`]).
    master: EncryptionKey,
    salt: [u8; SALT_LEN],
    doc: Aes256Gcm,
    seal: Aes256Gcm,
    log: Aes256Gcm,
    attach: Aes256Gcm,
    /// HMAC instances already keyed with their subkey: computing a token
    /// clones one instead of keying a new HMAC (two SHA-256 blocks) per
    /// call.
    id_mac: HmacSha256,
    index_mac: HmacSha256,
    attach_mac: HmacSha256,
    check: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for Keyring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Keyring(<redacted>)")
    }
}

/// Domain-separation labels of the subkeys (HKDF `info`).
const INFO_DOC: &[u8] = b"nookdb/v1/doc-aead";
const INFO_SEAL: &[u8] = b"nookdb/v1/id-seal";
const INFO_LOG: &[u8] = b"nookdb/v1/log-aead";
const INFO_ID_MAC: &[u8] = b"nookdb/v1/id-mac";
const INFO_INDEX_MAC: &[u8] = b"nookdb/v1/index-mac";
const INFO_ATTACH: &[u8] = b"nookdb/v1/attach-aead";
const INFO_ATTACH_MAC: &[u8] = b"nookdb/v1/attach-mac";
const INFO_CHECK: &[u8] = b"nookdb/v1/key-check";

/// Associated-data prefixes, one per kind of sealed value.
pub const AAD_DOC: &[u8] = b"nookdb/doc";
pub const AAD_INDEX: &[u8] = b"nookdb/index";
pub const AAD_SEARCH: &[u8] = b"nookdb/search";
pub const AAD_LOG: &[u8] = b"nookdb/log";
pub const AAD_ATTACH_CHUNK: &[u8] = b"nookdb/attach-chunk";
pub const AAD_ATTACH_RECORD: &[u8] = b"nookdb/attach-record";

/// The error for a value that fails authentication. Never includes any
/// part of the value.
fn auth_failed(what: &str) -> NookError {
    NookError::Corruption {
        msg: format!("{what} failed authentication: the database file was modified or damaged"),
    }
}

/// An HMAC-SHA256 instance keyed with `key`.
fn keyed(key: &[u8; 32]) -> HmacSha256 {
    // `new_from_slice` accepts any key length for HMAC; 32 bytes never fails.
    <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length")
}

fn hmac(key: &[u8; 32], parts: &[&[u8]]) -> [u8; 32] {
    mac_with(&keyed(key), parts)
}

/// `HMAC(key, parts...)` from an instance already keyed with `key`.
fn mac_with(keyed: &HmacSha256, parts: &[&[u8]]) -> [u8; 32] {
    let mut mac = keyed.clone();
    for p in parts {
        mac.update(p);
    }
    mac.finalize().into_bytes().into()
}

/// `u32` big-endian length prefix (lengths here are bounded by the frame
/// and key limits, far below `u32::MAX`).
fn len32(n: usize) -> [u8; 4] {
    u32::try_from(n).unwrap_or(u32::MAX).to_be_bytes()
}

impl Keyring {
    /// Derives every subkey from `master` and `salt`.
    #[must_use]
    pub(crate) fn derive(master: &EncryptionKey, salt: [u8; SALT_LEN]) -> Self {
        let hk = Hkdf::<Sha256>::new(Some(&salt), master.bytes());
        let sub = |info: &[u8]| {
            let mut okm = Zeroizing::new([0u8; 32]);
            // 32 bytes is far below HKDF-SHA256's 8160-byte limit.
            hk.expand(info, okm.as_mut())
                .expect("32 bytes is a valid HKDF-SHA256 output length");
            okm
        };
        let aead = |info: &[u8]| {
            let k = sub(info);
            Aes256Gcm::new_from_slice(k.as_ref()).expect("AES-256 key is 32 bytes")
        };
        Self {
            master: master.clone(),
            salt,
            doc: aead(INFO_DOC),
            seal: aead(INFO_SEAL),
            log: aead(INFO_LOG),
            attach: aead(INFO_ATTACH),
            id_mac: keyed(&sub(INFO_ID_MAC)),
            index_mac: keyed(&sub(INFO_INDEX_MAC)),
            attach_mac: keyed(&sub(INFO_ATTACH_MAC)),
            check: sub(INFO_CHECK),
        }
    }

    /// A keyring for a new file: `master` with a fresh random salt.
    ///
    /// # Errors
    ///
    /// `NookError::Encryption` if the OS random source fails.
    pub(crate) fn generate(master: &EncryptionKey) -> Result<Self, NookError> {
        let mut salt = [0u8; SALT_LEN];
        fill_random(&mut salt)?;
        Ok(Self::derive(master, salt))
    }

    /// The application key this keyring was derived from.
    pub(crate) const fn master(&self) -> &EncryptionKey {
        &self.master
    }

    fn check_value(&self) -> [u8; 32] {
        hmac(
            &self.check,
            &[b"nookdb key check", &[HEADER_VERSION], &self.salt],
        )
    }

    /// The key header stored in the file and in backups:
    /// `version | salt | check value`. Holds nothing secret.
    #[must_use]
    pub(crate) fn header(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_LEN);
        out.push(HEADER_VERSION);
        out.extend_from_slice(&self.salt);
        out.extend_from_slice(&self.check_value());
        out
    }

    /// Derives the keyring of the file whose key header is `header` and
    /// checks that `master` is its key, without reading any user data.
    ///
    /// # Errors
    ///
    /// - `NookError::Encryption` when `master` is not the key of the file.
    /// - `NookError::Corruption` when the header is malformed.
    pub(crate) fn from_header(master: &EncryptionKey, header: &[u8]) -> Result<Self, NookError> {
        if header.len() != HEADER_LEN {
            return Err(NookError::Corruption {
                msg: "malformed encryption header".to_string(),
            });
        }
        if header[0] != HEADER_VERSION {
            return Err(NookError::Corruption {
                msg: format!("unsupported encryption header version {}", header[0]),
            });
        }
        let mut salt = [0u8; SALT_LEN];
        salt.copy_from_slice(&header[1..=SALT_LEN]);
        let ring = Self::derive(master, salt);
        let mut mac =
            <HmacSha256 as Mac>::new_from_slice(ring.check.as_ref()).expect("HMAC key length");
        mac.update(b"nookdb key check");
        mac.update(&[HEADER_VERSION]);
        mac.update(&salt);
        mac.verify_slice(&header[1 + SALT_LEN..])
            .map_err(|_| NookError::Encryption {
                msg: "wrong encryption key".to_string(),
            })?;
        Ok(ring)
    }

    // ── tokens ───────────────────────────────────────────────────────────

    /// The token that replaces document id `id` of `collection` in stored
    /// keys: `HMAC(id_mac, len(collection) | collection | id)`.
    #[must_use]
    pub(crate) fn doc_token(&self, collection: &str, id: &[u8]) -> [u8; TOKEN_LEN] {
        mac_with(
            &self.id_mac,
            &[&len32(collection.len()), collection.as_bytes(), id],
        )
    }

    /// The hashed form of an encoded index component: deterministic, so
    /// equal values still match, but it reveals nothing else.
    #[must_use]
    pub(crate) fn index_hash(&self, collection: &str, field: &str, encoded: &[u8]) -> [u8; 32] {
        mac_with(
            &self.index_mac,
            &[
                &len32(collection.len()),
                collection.as_bytes(),
                &len32(field.len()),
                field.as_bytes(),
                encoded,
            ],
        )
    }

    /// The id attachment content whose SHA-256 is `sha256` is stored under:
    /// `HMAC(attach_mac, "nookdb attachment" | sha256)`. Equal content gets
    /// the same id (so it is still stored once), but the id does not reveal
    /// the digest, so a known file cannot be found in the database by
    /// hashing it.
    #[must_use]
    pub(crate) fn attachment_id(&self, sha256: &[u8; 32]) -> [u8; TOKEN_LEN] {
        mac_with(&self.attach_mac, &[b"nookdb attachment", sha256])
    }

    // ── sealing ──────────────────────────────────────────────────────────

    fn seal_with(
        cipher: &Aes256Gcm,
        aad: &[&[u8]],
        plaintext: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        let mut nonce = [0u8; NONCE_LEN];
        fill_random(&mut nonce)?;
        let aad = aad.concat();
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| NookError::Encryption {
                msg: "value is too large to encrypt".to_string(),
            })?;
        let mut out = Vec::with_capacity(1 + NONCE_LEN + ct.len());
        out.push(SEAL_VERSION);
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    fn open_with(
        cipher: &Aes256Gcm,
        aad: &[&[u8]],
        sealed: &[u8],
        what: &str,
    ) -> Result<Zeroizing<Vec<u8>>, NookError> {
        if sealed.len() < SEAL_OVERHEAD || sealed[0] != SEAL_VERSION {
            return Err(auth_failed(what));
        }
        let (nonce, ct) = sealed[1..].split_at(NONCE_LEN);
        let aad = aad.concat();
        cipher
            .decrypt(Nonce::from_slice(nonce), Payload { msg: ct, aad: &aad })
            .map(Zeroizing::new)
            .map_err(|_| auth_failed(what))
    }

    /// Seals document `value` with its `id` for the stored key `stored_key`.
    pub(crate) fn seal_doc(
        &self,
        stored_key: &[u8],
        id: &[u8],
        value: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        let mut pt = Zeroizing::new(Vec::with_capacity(4 + id.len() + value.len()));
        pt.extend_from_slice(&len32(id.len()));
        pt.extend_from_slice(id);
        pt.extend_from_slice(value);
        Self::seal_with(&self.doc, &[AAD_DOC, stored_key], &pt)
    }

    /// Opens a document sealed by [`Self::seal_doc`]: `(id, value)`.
    ///
    /// # Errors
    ///
    /// `NookError::Corruption` when the value fails authentication (it was
    /// modified, or moved from another record).
    pub(crate) fn open_doc(
        &self,
        stored_key: &[u8],
        sealed: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>), NookError> {
        let pt = Self::open_with(
            &self.doc,
            &[AAD_DOC, stored_key],
            sealed,
            "a stored document",
        )?;
        let bad = || auth_failed("a stored document");
        let (len, rest) = pt.split_first_chunk::<4>().ok_or_else(bad)?;
        let len = u32::from_be_bytes(*len) as usize;
        if rest.len() < len {
            return Err(bad());
        }
        let (id, value) = rest.split_at(len);
        Ok((id.to_vec(), value.to_vec()))
    }

    /// Seals a document id stored as the value of `key` (index entries,
    /// full-text document records). `domain` names the table.
    pub(crate) fn seal_id(
        &self,
        domain: &[u8],
        key: &[u8],
        id: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        Self::seal_with(&self.seal, &[domain, key], id)
    }

    /// Opens an id sealed by [`Self::seal_id`].
    ///
    /// # Errors
    ///
    /// `NookError::Corruption` when the value fails authentication.
    pub(crate) fn open_id(
        &self,
        domain: &[u8],
        key: &[u8],
        sealed: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        Self::open_with(&self.seal, &[domain, key], sealed, "an index entry").map(|v| v.to_vec())
    }

    /// Seals chunk `index` of the attachment content stored under `id`
    /// (see [`Self::attachment_id`]): bound to both, so a chunk cannot be
    /// moved to another content or another position.
    pub(crate) fn seal_chunk(
        &self,
        id: &[u8],
        index: u32,
        chunk: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        Self::seal_with(
            &self.attach,
            &[AAD_ATTACH_CHUNK, id, &index.to_be_bytes()],
            chunk,
        )
    }

    /// Opens a chunk sealed by [`Self::seal_chunk`].
    ///
    /// # Errors
    ///
    /// `NookError::Corruption` when the chunk fails authentication.
    pub(crate) fn open_chunk(
        &self,
        id: &[u8],
        index: u32,
        sealed: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, NookError> {
        Self::open_with(
            &self.attach,
            &[AAD_ATTACH_CHUNK, id, &index.to_be_bytes()],
            sealed,
            "an attachment chunk",
        )
    }

    /// Seals the record (reference count, size, digest) of the attachment
    /// content stored under `id`.
    pub(crate) fn seal_attachment_record(
        &self,
        id: &[u8],
        record: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        Self::seal_with(&self.attach, &[AAD_ATTACH_RECORD, id], record)
    }

    /// Opens a record sealed by [`Self::seal_attachment_record`].
    ///
    /// # Errors
    ///
    /// `NookError::Corruption` when the record fails authentication.
    pub(crate) fn open_attachment_record(
        &self,
        id: &[u8],
        sealed: &[u8],
    ) -> Result<Vec<u8>, NookError> {
        Self::open_with(
            &self.attach,
            &[AAD_ATTACH_RECORD, id],
            sealed,
            "an attachment record",
        )
        .map(|v| v.to_vec())
    }

    /// Seals a change log entry body; `aad` binds it to its seq and header.
    pub(crate) fn seal_log(&self, aad: &[u8], body: &[u8]) -> Result<Vec<u8>, NookError> {
        Self::seal_with(&self.log, &[AAD_LOG, aad], body)
    }

    /// Opens a change log entry body sealed by [`Self::seal_log`].
    ///
    /// # Errors
    ///
    /// `NookError::Corruption` when the entry fails authentication.
    pub(crate) fn open_log(&self, aad: &[u8], sealed: &[u8]) -> Result<Vec<u8>, NookError> {
        Self::open_with(&self.log, &[AAD_LOG, aad], sealed, "a change log entry")
            .map(|v| v.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(b: u8) -> EncryptionKey {
        EncryptionKey::from_bytes(&[b; KEY_LEN]).unwrap()
    }

    #[test]
    fn key_must_be_32_bytes_and_never_prints() {
        let e = EncryptionKey::from_bytes(&[7u8; 31]).unwrap_err();
        assert_eq!(e.kind(), crate::NookErrorKind::InvalidArg);
        assert!(e.to_string().contains("got 31"));
        let k = key(0xAB);
        assert_eq!(format!("{k:?}"), "EncryptionKey(<redacted>)");
        let ring = Keyring::derive(&k, [1; SALT_LEN]);
        assert!(!format!("{ring:?}").contains("ab"));
    }

    #[test]
    fn expanded_cipher_keys_are_wiped_on_drop() {
        // aes-gcm keeps the expanded AES key schedule inside each cipher.
        // The `zeroize` feature of `aes` (turned on in Cargo.toml) makes it
        // wipe that schedule on drop; without it this does not compile.
        fn wiped_on_drop<T: zeroize::ZeroizeOnDrop>() {}
        wiped_on_drop::<aes::Aes256>();
    }

    #[test]
    fn header_round_trips_and_rejects_another_key() {
        let ring = Keyring::generate(&key(1)).unwrap();
        let header = ring.header();
        assert_eq!(header.len(), HEADER_LEN);
        let again = Keyring::from_header(&key(1), &header).unwrap();
        assert_eq!(again.doc_token("c", b"x"), ring.doc_token("c", b"x"));
        let e = Keyring::from_header(&key(2), &header).unwrap_err();
        assert_eq!(e.kind(), crate::NookErrorKind::Encryption);
    }

    #[test]
    fn keyed_instances_give_the_plain_hmac_of_each_subkey() {
        let k = key(5);
        let salt = [9; SALT_LEN];
        let r = Keyring::derive(&k, salt);
        let hk = Hkdf::<Sha256>::new(Some(&salt), k.bytes());
        let sub = |info: &[u8]| {
            let mut okm = [0u8; 32];
            hk.expand(info, &mut okm).unwrap();
            okm
        };
        for _ in 0..2 {
            assert_eq!(
                r.doc_token("c", b"x"),
                hmac(&sub(INFO_ID_MAC), &[&len32(1), b"c", b"x"])
            );
            assert_eq!(
                r.index_hash("c", "f", b"v"),
                hmac(
                    &sub(INFO_INDEX_MAC),
                    &[&len32(1), b"c", &len32(1), b"f", b"v"]
                )
            );
            assert_eq!(
                r.attachment_id(&[1; 32]),
                hmac(&sub(INFO_ATTACH_MAC), &[b"nookdb attachment", &[1; 32]])
            );
        }
    }

    #[test]
    fn subkeys_depend_on_the_salt() {
        let a = Keyring::derive(&key(1), [1; SALT_LEN]);
        let b = Keyring::derive(&key(1), [2; SALT_LEN]);
        assert_ne!(a.doc_token("c", b"x"), b.doc_token("c", b"x"));
        assert_ne!(a.index_hash("c", "f", b"v"), b.index_hash("c", "f", b"v"));
    }

    #[test]
    fn tokens_separate_collections_and_fields() {
        let r = Keyring::derive(&key(1), [1; SALT_LEN]);
        // `len | collection | id` framing: ("ab", "c") != ("a", "bc").
        assert_ne!(r.doc_token("ab", b"c"), r.doc_token("a", b"bc"));
        assert_ne!(r.index_hash("c", "a", b"v"), r.index_hash("c", "b", b"v"));
        assert_ne!(r.index_hash("c1", "a", b"v"), r.index_hash("c2", "a", b"v"));
    }

    #[test]
    fn sealing_uses_a_fresh_nonce_and_binds_the_key() {
        let r = Keyring::derive(&key(1), [1; SALT_LEN]);
        let a = r.seal_doc(b"k1", b"id", b"{}").unwrap();
        let b = r.seal_doc(b"k1", b"id", b"{}").unwrap();
        assert_ne!(a, b, "same plaintext must not give the same ciphertext");
        assert_eq!(
            r.open_doc(b"k1", &a).unwrap(),
            (b"id".to_vec(), b"{}".to_vec())
        );
        assert_eq!(
            r.open_doc(b"k2", &a).unwrap_err().kind(),
            crate::NookErrorKind::Corruption
        );
        let mut tampered = a;
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert_eq!(
            r.open_doc(b"k1", &tampered).unwrap_err().kind(),
            crate::NookErrorKind::Corruption
        );
    }

    #[test]
    fn purposes_do_not_open_each_other() {
        let r = Keyring::derive(&key(1), [1; SALT_LEN]);
        let sealed = r.seal_id(AAD_INDEX, b"k", b"id").unwrap();
        assert!(r.open_id(AAD_SEARCH, b"k", &sealed).is_err());
        assert!(r.open_log(b"k", &sealed).is_err());
        assert_eq!(r.open_id(AAD_INDEX, b"k", &sealed).unwrap(), b"id");
        assert!(r.open_chunk(b"k", 0, &sealed).is_err());
        assert!(r.open_attachment_record(b"k", &sealed).is_err());
    }

    #[test]
    fn attachment_chunks_are_bound_to_their_content_and_position() {
        let r = Keyring::derive(&key(1), [1; SALT_LEN]);
        let id = r.attachment_id(&[9; 32]);
        assert_ne!(id, [9; 32], "the id is not the digest");
        assert_eq!(id, r.attachment_id(&[9; 32]), "equal content, equal id");
        let other = Keyring::derive(&key(1), [2; SALT_LEN]);
        assert_ne!(id, other.attachment_id(&[9; 32]), "ids depend on the file");
        let a = r.seal_chunk(&id, 0, b"chunk").unwrap();
        assert_ne!(a, r.seal_chunk(&id, 0, b"chunk").unwrap());
        assert_eq!(r.open_chunk(&id, 0, &a).unwrap().as_slice(), b"chunk");
        assert!(r.open_chunk(&id, 1, &a).is_err(), "moved to another index");
        let id2 = r.attachment_id(&[8; 32]);
        assert!(
            r.open_chunk(&id2, 0, &a).is_err(),
            "moved to another content"
        );
        assert!(r.open_attachment_record(&id, &a).is_err());
    }
}
