//! Compiles the JS-side schema descriptor (JSON) into a typed IR.
use std::collections::BTreeMap;

use serde::Deserialize;

use crate::error::NookError;

/// The type tag for a field in the schema IR.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldType {
    /// Auto-generated primary-key field.
    Id,
    /// UTF-8 string.
    String,
    /// IEEE-754 double (or integer when `int` is set).
    Number,
    /// Boolean.
    Bool,
    /// Closed set of string variants.
    Enum,
    /// ISO-8601 date/datetime.
    Date,
    /// Homogeneous list of `inner`-typed items. This is the type-only view;
    /// the item's full descriptor (constraints included) lives in
    /// [`FieldIr::items`].
    Array(Box<Self>),
    /// File attachment: the document holds its metadata (`{ id, name, mime,
    /// size, sha256 }`) and the content is stored apart, chunked and
    /// deduplicated (see [`crate::attachments`]).
    Attachment,
}

/// Compiled representation of a single schema field.
// Four independent boolean constraint flags (optional, nullable, int, email)
// cannot be meaningfully collapsed into a state machine; allow the lint.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone)]
pub struct FieldIr {
    /// Field name.
    pub name: String,
    /// Field type tag.
    pub ty: FieldType,
    /// `true` when the field may be absent from a document.
    pub optional: bool,
    /// `true` when the field may hold an explicit `null`.
    pub nullable: bool,
    /// Inclusive lower bound for `Number` fields.
    pub min: Option<f64>,
    /// Inclusive upper bound for `Number` fields.
    pub max: Option<f64>,
    /// Require integer values when `true` (only meaningful for `Number`).
    pub int: bool,
    /// Require a minimal email shape when `true` (only meaningful for
    /// `String`): the value must contain an `@`. This is a sanity check, not
    /// full address validation.
    pub email: bool,
    /// Optional regex pattern that string values must match (only meaningful
    /// for `String`/`Id`). The pattern source is fed into `schema_hash` so that
    /// two schemas differing only in regex produce distinct digests.
    pub regex: Option<String>,
    /// `regex` compiled once at [`SchemaIr::compile`] time.
    pub compiled_regex: Option<regex::Regex>,
    /// Allowed variants for `Enum` fields.
    pub variants: Vec<String>,
    /// Full descriptor of each item when `ty` is [`FieldType::Array`]
    /// (`None` otherwise). Item values are validated against this descriptor's
    /// own constraints, recursively for nested arrays. The item's `name` is
    /// not meaningful and its `optional` flag is ignored.
    pub items: Option<Box<Self>>,
    /// `true` when the field is full-text indexed (see [`crate::search`]).
    /// Only `String` fields and arrays of strings may be searchable.
    pub searchable: bool,
    /// Set when the field is a reference (`s.ref(...)`) to a document of
    /// another (or the same) collection. A reference field has type
    /// [`FieldType::String`]: it stores the target document's id.
    pub reference: Option<RefIr>,
    /// Largest content, in bytes, an `Attachment` field accepts.
    pub max_size: Option<u64>,
    /// MIME patterns (`image/png`, `image/*`) an `Attachment` field accepts;
    /// empty accepts any type.
    pub accept: Vec<String>,
    /// `true` when the field is marked `.plaintext()`: on an encrypted
    /// database (see [`crate::crypto`]) its value may be stored unencrypted
    /// in index and search tables, so range / prefix / sorted index reads
    /// and full-text search work on it. The document itself stays
    /// encrypted. No effect on an unencrypted database, and not part of
    /// the schema hash (it changes no document).
    pub plaintext: bool,
}

/// What happens to the documents that reference a document when that
/// document is deleted (see [`crate::relations`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnDelete {
    /// The delete fails while a document still references it.
    Restrict,
    /// The referencing documents are deleted too (in the same transaction).
    Cascade,
    /// The reference is set to `null` in the referencing documents. Requires
    /// a nullable reference field.
    SetNull,
}

impl OnDelete {
    /// The descriptor spelling: `"restrict"`, `"cascade"` or `"setNull"`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Restrict => "restrict",
            Self::Cascade => "cascade",
            Self::SetNull => "setNull",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "restrict" => Some(Self::Restrict),
            "cascade" => Some(Self::Cascade),
            "setNull" => Some(Self::SetNull),
            _ => None,
        }
    }
}

/// A reference field's target and behaviour.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefIr {
    /// The referenced collection.
    pub collection: String,
    /// What deleting a referenced document does to the referencing ones.
    pub on_delete: OnDelete,
    /// The relation name: the key `include` takes and the key the included
    /// document is returned under. Defaults to the field name without a
    /// trailing `Id` / `_id` (see [`relation_name`]).
    pub relation: String,
}

/// The default relation name of a reference field.
///
/// The field name without a trailing `Id` or `_id` (`authorId` -> `author`,
/// `owner_id` -> `owner`), or the field name itself when it has no such
/// suffix (or nothing would be left).
#[must_use]
pub fn relation_name(field: &str) -> &str {
    for suffix in ["_id", "Id"] {
        if let Some(base) = field.strip_suffix(suffix) {
            if !base.is_empty() {
                return base;
            }
        }
    }
    field
}

/// Feeds a reference field's target into a schema digest: a marker byte,
/// then the target collection, the `onDelete` rule and the relation name,
/// each length-prefixed.
fn feed_reference(h: &mut sha2::Sha256, r: &RefIr) {
    use sha2::Digest;
    h.update([0x30u8]);
    for part in [
        r.collection.as_str(),
        r.on_delete.as_str(),
        r.relation.as_str(),
    ] {
        let len = u64::try_from(part.len()).expect("schema component length fits in u64");
        h.update(len.to_le_bytes());
        h.update(part.as_bytes());
    }
}

/// A reference pointing at a collection, seen from the target: the
/// referencing collection and field, and its delete behaviour.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboundRef {
    /// The collection holding the reference field.
    pub collection: String,
    /// The reference field.
    pub field: String,
    /// What deleting a target document does.
    pub on_delete: OnDelete,
}

/// Compiled representation of a secondary index.
///
/// One field for a single-field index, several for a composite index. A
/// composite index orders entries by its fields in declaration order, and a
/// unique composite index enforces uniqueness of the combination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexIr {
    /// The indexed field names, in index order (never empty).
    pub fields: Vec<String>,
    /// Whether the index enforces uniqueness.
    pub unique: bool,
    /// Per field (same order as `fields`): marked `.plaintext()`. On an
    /// encrypted database the other fields are stored hashed (see
    /// [`crate::index::engine`]). Missing entries count as `false`.
    pub plaintext: Vec<bool>,
}

impl IndexIr {
    /// An index over `fields` with no field marked plaintext.
    #[must_use]
    pub fn new(fields: Vec<String>, unique: bool) -> Self {
        let plaintext = vec![false; fields.len()];
        Self {
            fields,
            unique,
            plaintext,
        }
    }

    /// Human-readable name: the field for a single-field index, the fields
    /// in brackets for a composite one (`[a, b]`).
    #[must_use]
    pub fn display_name(&self) -> String {
        match self.fields.as_slice() {
            [one] => one.clone(),
            many => format!("[{}]", many.join(", ")),
        }
    }
}

/// The fields a collection's timestamps are written to (see
/// [`crate::timestamps`]). Both `None` when the collection keeps no
/// timestamps.
///
/// Each named field is a declared, required, non-null `date` field, so it
/// is validated, hashed and indexable like any other field; the core fills
/// its value on every write.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TimestampsIr {
    /// Field set once, when the document is first stored.
    pub created_at: Option<String>,
    /// Field set whenever the stored document changes.
    pub updated_at: Option<String>,
}

impl TimestampsIr {
    /// `true` when the collection keeps at least one timestamp.
    #[must_use]
    pub const fn is_enabled(&self) -> bool {
        self.created_at.is_some() || self.updated_at.is_some()
    }
}

/// Compiled representation of one collection in the schema.
#[derive(Debug, Clone)]
pub struct CollectionIr {
    /// Name of the primary-key field (must have type `Id`).
    pub id_field: String,
    /// All fields in declaration order.
    pub fields: Vec<FieldIr>,
    /// Secondary indexes defined on this collection.
    pub indexes: Vec<IndexIr>,
    /// Fields the core maintains as creation / modification timestamps.
    pub timestamps: TimestampsIr,
}

impl CollectionIr {
    /// Returns the field with the given name, if it exists.
    #[must_use]
    pub fn field(&self, name: &str) -> Option<&FieldIr> {
        self.fields.iter().find(|f| f.name == name)
    }

    /// The reference fields of the collection, with their targets.
    pub fn references(&self) -> impl Iterator<Item = (&FieldIr, &RefIr)> + '_ {
        self.fields
            .iter()
            .filter_map(|f| f.reference.as_ref().map(|r| (f, r)))
    }

    /// The reference field whose relation name is `relation`.
    #[must_use]
    pub fn relation(&self, relation: &str) -> Option<(&FieldIr, &RefIr)> {
        self.references().find(|(_, r)| r.relation == relation)
    }

    /// Names of the full-text searchable fields, in declaration order.
    pub fn searchable_fields(&self) -> impl Iterator<Item = &str> + '_ {
        self.fields
            .iter()
            .filter(|f| f.searchable)
            .map(|f| f.name.as_str())
    }
}

/// The compiled schema IR — a typed, validated representation of the
/// JS-side schema descriptor object.
#[derive(Debug, Clone)]
pub struct SchemaIr {
    collections: BTreeMap<String, CollectionIr>,
    /// Target collection -> the references pointing at it, in collection
    /// then field order.
    inbound: BTreeMap<String, Vec<InboundRef>>,
}

// ── Raw serde types (private) ─────────────────────────────────────────────────

// Same rationale as `FieldIr`: four independent constraint flags from JSON.
#[allow(clippy::struct_excessive_bools)]
#[derive(Deserialize)]
struct RawField {
    // When used at top level, the JS surface always emits `name`. When
    // recursed into as the `items` descriptor of an `array` field, the
    // payload is anonymous (the outer field carries the name), so default
    // to empty rather than rejecting the descriptor.
    #[serde(default)]
    name: String,
    #[serde(rename = "type")]
    ty: String,
    #[serde(default)]
    optional: bool,
    #[serde(default)]
    nullable: bool,
    min: Option<f64>,
    max: Option<f64>,
    #[serde(default)]
    int: bool,
    #[serde(default)]
    email: bool,
    #[serde(default)]
    regex: Option<String>,
    #[serde(default)]
    variants: Vec<String>,
    /// Recursive descriptor for the item type of an `array` field.
    items: Option<Box<Self>>,
    #[serde(default)]
    searchable: bool,
    /// Target of a `ref` field.
    #[serde(default, rename = "ref")]
    reference: Option<RawRef>,
    #[serde(default, rename = "maxSize")]
    max_size: Option<u64>,
    #[serde(default)]
    accept: Vec<String>,
    #[serde(default)]
    plaintext: bool,
}

/// `{ "collection": name, "onDelete"?: "restrict" | "cascade" | "setNull", "as"?: relation }`.
#[derive(Deserialize)]
struct RawRef {
    collection: String,
    #[serde(default, rename = "onDelete")]
    on_delete: Option<String>,
    #[serde(default, rename = "as")]
    relation: Option<String>,
}

/// An index entry of the descriptor: `{ field }` for a single-field index
/// or `{ fields: [...] }` for a composite one.
#[derive(Deserialize)]
struct RawIndex {
    #[serde(default)]
    field: Option<String>,
    #[serde(default)]
    fields: Option<Vec<String>>,
    #[serde(default)]
    unique: bool,
}

/// `{ "createdAt": name | null, "updatedAt": name | null }`: the fields a
/// collection's timestamps are written to (`null` or absent disables one).
#[derive(Deserialize)]
struct RawTimestamps {
    #[serde(default, rename = "createdAt")]
    created_at: Option<String>,
    #[serde(default, rename = "updatedAt")]
    updated_at: Option<String>,
}

#[derive(Deserialize)]
struct RawCollection {
    #[serde(rename = "idField")]
    id_field: String,
    fields: Vec<RawField>,
    #[serde(default)]
    indexes: Vec<RawIndex>,
    #[serde(default)]
    timestamps: Option<RawTimestamps>,
}

/// The full-text block of [`SchemaIr::schema_hash`], same scheme as its
/// timestamps block: only collections with a searchable field feed it,
/// behind a marker no length prefix can take (`u64::MAX - 2`), so every
/// other digest is unchanged.
/// Feeds what only some fields carry: a reference target and the upload
/// rules of an attachment field. Only such fields feed anything here, so
/// the digests of schemas without references or attachments are unchanged.
fn feed_field_extras(h: &mut sha2::Sha256, f: &FieldIr) {
    if let Some(r) = &f.reference {
        feed_reference(h, r);
    }
    if f.ty == FieldType::Attachment {
        feed_attachment(h, f);
    }
}

/// Feeds the upload rules of an attachment field into the schema hash.
fn feed_attachment(h: &mut sha2::Sha256, f: &FieldIr) {
    use sha2::Digest;
    let len = |n: usize| u64::try_from(n).expect("schema component length fits in u64");
    h.update([0x40u8]);
    h.update([u8::from(f.max_size.is_some())]);
    if let Some(m) = f.max_size {
        h.update(m.to_le_bytes());
    }
    h.update(len(f.accept.len()).to_le_bytes());
    for a in &f.accept {
        h.update(len(a.len()).to_le_bytes());
        h.update(a.as_bytes());
    }
}

fn feed_searchable(h: &mut sha2::Sha256, c: &CollectionIr) {
    use sha2::Digest;
    let searchable: Vec<&str> = c.searchable_fields().collect();
    if searchable.is_empty() {
        return;
    }
    let len = |n: usize| u64::try_from(n).expect("schema component length fits in u64");
    h.update((u64::MAX - 2).to_le_bytes());
    h.update(len(searchable.len()).to_le_bytes());
    for name in searchable {
        h.update(len(name.len()).to_le_bytes());
        h.update(name.as_bytes());
    }
}

// ── SchemaIr impl ─────────────────────────────────────────────────────────────

impl SchemaIr {
    /// Parses and validates a JSON schema descriptor, returning a compiled IR.
    ///
    /// # Errors
    ///
    /// Returns [`NookError::Schema`] when:
    /// - the JSON is syntactically invalid,
    /// - a field has an unknown type string,
    /// - a collection does not contain a field whose name matches `idField`
    ///   with type `"id"`, or
    /// - an index targets a field that is `optional`, `nullable`, or absent,
    ///   or
    /// - `timestamps` names no field, the same field twice, or a field that
    ///   is not a declared, required, non-null `date` field, or
    /// - a `ref` field targets an undeclared collection, uses `setNull` without
    ///   being nullable, sits inside an array, or has a relation name that
    ///   clashes with another field or relation of its collection.
    ///
    /// Every reference field gets a non-unique index unless a declared index
    /// already starts with it.
    pub fn compile(descriptor_json: &str) -> Result<Self, NookError> {
        let raw: BTreeMap<String, RawCollection> =
            serde_json::from_str(descriptor_json).map_err(|e| NookError::Schema {
                msg: format!("invalid descriptor: {e}"),
            })?;

        let mut collections = BTreeMap::new();
        for (cname, rc) in raw {
            // `_meta` is the reserved internal collection backing the
            // migration-version ledger (it shares the single `entries`
            // keyspace). A user schema declaring `_meta` would alias the
            // ledger — a data-integrity hazard — so reject it here, at the
            // authoritative compile step, before the typed API can reach it.
            if cname == "_meta" {
                return Err(NookError::Schema {
                    msg: r#"collection name "_meta" is reserved (migration ledger)"#.to_string(),
                });
            }
            let fields = Self::compile_fields(&cname, &rc.fields)?;
            Self::check_searchable(&cname, &fields)?;
            Self::check_attachments(&cname, &fields)?;
            Self::validate_id_field(&cname, &rc.id_field, &fields)?;
            let indexes = Self::compile_indexes(&cname, &rc.indexes, &fields)?;
            let timestamps = Self::compile_timestamps(&cname, rc.timestamps, &fields)?;
            collections.insert(
                cname,
                CollectionIr {
                    id_field: rc.id_field,
                    fields,
                    indexes,
                    timestamps,
                },
            );
        }
        let inbound = crate::relations::schema::link(&mut collections)?;
        Ok(Self {
            collections,
            inbound,
        })
    }

    /// The references pointing at documents of `collection` (empty when
    /// none do).
    #[must_use]
    pub fn inbound_refs(&self, collection: &str) -> &[InboundRef] {
        self.inbound.get(collection).map_or(&[], Vec::as_slice)
    }

    /// Iterates over every collection, in name order.
    pub fn collections(&self) -> impl Iterator<Item = (&str, &CollectionIr)> + '_ {
        self.collections.iter().map(|(name, c)| (name.as_str(), c))
    }

    /// Returns the compiled collection with the given name, if present.
    #[must_use]
    pub fn collection(&self, name: &str) -> Option<&CollectionIr> {
        self.collections.get(name)
    }

    /// Returns a release-portable, order-independent SHA-256 digest of this schema.
    ///
    /// Stored in the backup header (raw 32-byte slot) and compared on
    /// restore. Array item descriptors are included,
    /// so changing an item constraint changes the digest; schemas without
    /// array fields hash exactly as before item descriptors were tracked. The digest is derived from a
    /// [`BTreeMap`] (sorted key order) over a length-prefixed canonical byte
    /// stream and is consistent for the same logical schema regardless of
    /// caller-side JSON ordering.
    ///
    /// # Panics
    ///
    /// Panics if any string or slice component of the schema — including the
    /// `variants` list or any individual variant string — is longer than
    /// `u64::MAX` bytes, which cannot occur on any supported platform.
    #[must_use]
    pub fn schema_hash(&self) -> [u8; 32] {
        use sha2::{Digest, Sha256};

        /// Feed all bytes of a slice, length-prefixed (8-byte LE u64) to prevent
        /// aliasing between distinct variable-length strings.
        fn feed<D: Digest>(h: &mut D, bytes: &[u8]) {
            let len = u64::try_from(bytes.len()).expect("schema component length fits in u64");
            h.update(len.to_le_bytes());
            h.update(bytes);
        }

        /// Recursive marker-byte feeder for `FieldType`. Marker bytes are
        /// independent of Rust enum discriminants so `FieldType`'s declaration
        /// order can evolve without breaking the digest contract. Array
        /// recurses through its inner type, distinguishing e.g.
        /// `Array(String)` from `Array(Number)`.
        fn feed_field_type<D: Digest>(h: &mut D, ft: &FieldType) {
            match ft {
                FieldType::Id => h.update([0x01u8]),
                FieldType::String => h.update([0x02u8]),
                FieldType::Number => h.update([0x03u8]),
                FieldType::Bool => h.update([0x04u8]),
                FieldType::Date => h.update([0x05u8]),
                FieldType::Enum => h.update([0x06u8]),
                FieldType::Attachment => h.update([0x07u8]),
                FieldType::Array(inner) => {
                    h.update([0x10u8]);
                    feed_field_type(h, inner);
                }
            }
        }

        /// Feeds the constraint set of a field (everything except its name
        /// and type marker) in the canonical order.
        fn feed_constraints<D: Digest>(h: &mut D, f: &FieldIr) {
            h.update([u8::from(f.optional)]);
            h.update([u8::from(f.nullable)]);
            h.update([u8::from(f.int)]);
            h.update([u8::from(f.email)]);

            // min: presence marker + LE bytes when present
            h.update([u8::from(f.min.is_some())]);
            if let Some(m) = f.min {
                h.update(m.to_le_bytes());
            }
            h.update([u8::from(f.max.is_some())]);
            if let Some(m) = f.max {
                h.update(m.to_le_bytes());
            }

            // regex: presence marker + length-prefixed bytes
            h.update([u8::from(f.regex.is_some())]);
            if let Some(re) = &f.regex {
                feed(h, re.as_bytes());
            }

            // variants: length-prefixed (declared order is significant)
            let variants_len =
                u64::try_from(f.variants.len()).expect("schema component length fits in u64");
            h.update(variants_len.to_le_bytes());
            for v in &f.variants {
                feed(h, v.as_bytes());
            }
        }

        /// Feeds an array item descriptor: a marker byte, then the item's
        /// constraints, then its own items (nested arrays). Only array fields
        /// reach this, so digests of schemas without arrays are unaffected.
        fn feed_items<D: Digest>(h: &mut D, items: &FieldIr) {
            h.update([0x20u8]);
            feed_constraints(h, items);
            if let Some(inner) = &items.items {
                feed_items(h, inner);
            }
        }

        let mut h = Sha256::new();

        for (cn, c) in &self.collections {
            feed(&mut h, cn.as_bytes());
            feed(&mut h, c.id_field.as_bytes());

            let fields_len =
                u64::try_from(c.fields.len()).expect("schema component length fits in u64");
            h.update(fields_len.to_le_bytes());

            for f in &c.fields {
                feed(&mut h, f.name.as_bytes());
                feed_field_type(&mut h, &f.ty);
                feed_constraints(&mut h, f);
                if let Some(items) = &f.items {
                    feed_items(&mut h, items);
                }
                feed_field_extras(&mut h, f);
            }

            let indexes_len =
                u64::try_from(c.indexes.len()).expect("schema component length fits in u64");
            h.update(indexes_len.to_le_bytes());
            for i in &c.indexes {
                if let [field] = i.fields.as_slice() {
                    // Single-field indexes hash exactly as they always have.
                    feed(&mut h, field.as_bytes());
                } else {
                    // A real length prefix is never `u64::MAX`, so this
                    // marker cannot collide with a single-field entry.
                    h.update(u64::MAX.to_le_bytes());
                    let n =
                        u64::try_from(i.fields.len()).expect("schema component length fits in u64");
                    h.update(n.to_le_bytes());
                    for f in &i.fields {
                        feed(&mut h, f.as_bytes());
                    }
                }
                h.update([u8::from(i.unique)]);
            }

            // Only collections that keep timestamps feed this block, so the
            // digests of all other schemas are unchanged. A real length
            // prefix is never `u64::MAX - 1`, so the marker cannot collide
            // with the next collection's name.
            let ts = &c.timestamps;
            if ts.is_enabled() {
                h.update((u64::MAX - 1).to_le_bytes());
                for name in [&ts.created_at, &ts.updated_at] {
                    h.update([u8::from(name.is_some())]);
                    if let Some(name) = name {
                        feed(&mut h, name.as_bytes());
                    }
                }
            }

            feed_searchable(&mut h, c);
        }

        h.finalize().into()
    }

    // ── private helpers ───────────────────────────────────────────────────────

    fn compile_fields(cname: &str, raw_fields: &[RawField]) -> Result<Vec<FieldIr>, NookError> {
        raw_fields
            .iter()
            .map(|f| Self::compile_field(cname, f, &f.name))
            .collect()
    }

    /// Compiles one raw field (or array item descriptor) into a [`FieldIr`],
    /// recursing into `items`. `label` names the field in error messages
    /// (array items inherit the outer field's name with an `[]` suffix).
    fn compile_field(cname: &str, f: &RawField, label: &str) -> Result<FieldIr, NookError> {
        let ty = Self::parse_field_type_recursive(f, cname)?;
        let compiled_regex = f
            .regex
            .as_deref()
            .map(regex::Regex::new)
            .transpose()
            .map_err(|e| NookError::Schema {
                msg: format!(
                    "field {label:?} in collection {cname:?} has invalid regex pattern: {e}"
                ),
            })?;
        let items = match (&ty, f.items.as_deref()) {
            (FieldType::Array(_), Some(raw_items)) => Some(Box::new(Self::compile_field(
                cname,
                raw_items,
                &format!("{label}[]"),
            )?)),
            _ => None,
        };
        let reference = f
            .reference
            .as_ref()
            .map(|r| Self::compile_ref(cname, label, r))
            .transpose()?;
        Ok(FieldIr {
            name: f.name.clone(),
            ty,
            optional: f.optional,
            nullable: f.nullable,
            min: f.min,
            max: f.max,
            int: f.int,
            email: f.email,
            regex: f.regex.clone(),
            compiled_regex,
            variants: f.variants.clone(),
            items,
            searchable: f.searchable,
            reference,
            max_size: f.max_size,
            accept: f.accept.clone(),
            plaintext: f.plaintext,
        })
    }

    /// Reads the target of a `ref` field. Whether the target exists is
    /// checked once every collection is compiled.
    fn compile_ref(cname: &str, label: &str, r: &RawRef) -> Result<RefIr, NookError> {
        let on_delete = match r.on_delete.as_deref() {
            None => OnDelete::Restrict,
            Some(s) => OnDelete::parse(s).ok_or_else(|| NookError::Schema {
                msg: format!(
                    "field {label:?} in collection {cname:?} has unknown onDelete {s:?} \
                     (expected \"restrict\", \"cascade\" or \"setNull\")"
                ),
            })?,
        };
        let relation = match &r.relation {
            Some(name) if name.is_empty() => {
                return Err(NookError::Schema {
                    msg: format!(
                        "field {label:?} in collection {cname:?} has an empty relation name"
                    ),
                })
            }
            Some(name) => name.clone(),
            None => relation_name(label).to_string(),
        };
        Ok(RefIr {
            collection: r.collection.clone(),
            on_delete,
            relation,
        })
    }

    fn parse_field_type_recursive(raw: &RawField, cname: &str) -> Result<FieldType, NookError> {
        match raw.ty.as_str() {
            "id" => Ok(FieldType::Id),
            "string" => Ok(FieldType::String),
            "number" => Ok(FieldType::Number),
            "boolean" => Ok(FieldType::Bool),
            "enum" => Ok(FieldType::Enum),
            "date" => Ok(FieldType::Date),
            "attachment" => Ok(FieldType::Attachment),
            // A reference stores the target document's id, a string.
            "ref" => {
                if raw.reference.is_none() {
                    return Err(NookError::Schema {
                        msg: format!(
                            "ref field {:?} in collection {cname:?} missing 'ref' target",
                            raw.name,
                        ),
                    });
                }
                Ok(FieldType::String)
            }
            "array" => {
                let items = raw.items.as_deref().ok_or_else(|| NookError::Schema {
                    msg: format!(
                        "array field {:?} in collection {cname:?} missing 'items' descriptor",
                        raw.name,
                    ),
                })?;
                if items.ty == "id" {
                    return Err(NookError::Schema {
                        msg: format!(
                            "array field {:?} in collection {cname:?}: id is not a valid array item type",
                            raw.name,
                        ),
                    });
                }
                let inner = Self::parse_field_type_recursive(items, cname)?;
                if inner == FieldType::Attachment {
                    return Err(NookError::Schema {
                        msg: format!(
                            "array field {:?} in collection {cname:?}: attachments cannot be array items",
                            raw.name,
                        ),
                    });
                }
                Ok(FieldType::Array(Box::new(inner)))
            }
            other => Err(NookError::Schema {
                msg: format!("unknown field type {other:?} in collection {cname:?}"),
            }),
        }
    }

    fn validate_id_field(cname: &str, id_field: &str, fields: &[FieldIr]) -> Result<(), NookError> {
        if !fields
            .iter()
            .any(|f| f.name == id_field && f.ty == FieldType::Id)
        {
            return Err(NookError::Schema {
                msg: format!("collection {cname:?} missing id field {id_field:?} with type \"id\""),
            });
        }
        Ok(())
    }

    fn compile_indexes(
        cname: &str,
        raw_indexes: &[RawIndex],
        fields: &[FieldIr],
    ) -> Result<Vec<IndexIr>, NookError> {
        let mut indexes = Vec::with_capacity(raw_indexes.len());
        for idx in raw_indexes {
            let names: Vec<String> = match (&idx.field, &idx.fields) {
                (Some(f), None) => vec![f.clone()],
                (None, Some(list)) if !list.is_empty() => list.clone(),
                (None, Some(_)) => {
                    return Err(NookError::Schema {
                        msg: format!("index in collection {cname:?} lists no fields"),
                    })
                }
                _ => {
                    return Err(NookError::Schema {
                        msg: format!(
                            "index in collection {cname:?} needs exactly one of \"field\" or \"fields\""
                        ),
                    })
                }
            };
            for (i, name) in names.iter().enumerate() {
                if names[..i].contains(name) {
                    return Err(NookError::Schema {
                        msg: format!("index in collection {cname:?} lists field {name:?} twice"),
                    });
                }
                Self::check_indexable(cname, name, fields)?;
            }
            let plaintext = names
                .iter()
                .map(|n| fields.iter().any(|f| &f.name == n && f.plaintext))
                .collect();
            indexes.push(IndexIr {
                fields: names,
                unique: idx.unique,
                plaintext,
            });
        }
        Ok(indexes)
    }

    /// Checks the `timestamps` entry of a collection: at least one field,
    /// two distinct names, each a declared required non-null `date` field.
    fn compile_timestamps(
        cname: &str,
        raw: Option<RawTimestamps>,
        fields: &[FieldIr],
    ) -> Result<TimestampsIr, NookError> {
        let Some(raw) = raw else {
            return Ok(TimestampsIr::default());
        };
        let ts = TimestampsIr {
            created_at: raw.created_at,
            updated_at: raw.updated_at,
        };
        let bad = |msg: String| NookError::Schema { msg };
        if !ts.is_enabled() {
            return Err(bad(format!(
                "timestamps in collection {cname:?} name neither a createdAt nor an updatedAt field"
            )));
        }
        if ts.created_at.is_some() && ts.created_at == ts.updated_at {
            return Err(bad(format!(
                "timestamps in collection {cname:?} use the same field for createdAt and updatedAt"
            )));
        }
        for name in [&ts.created_at, &ts.updated_at].into_iter().flatten() {
            let Some(f) = fields.iter().find(|f| &f.name == name) else {
                return Err(bad(format!(
                    "timestamp field {name:?} is not declared in collection {cname:?}"
                )));
            };
            if f.ty != FieldType::Date || f.optional || f.nullable {
                return Err(bad(format!(
                    "timestamp field {name:?} in collection {cname:?} must be a required, non-null date field"
                )));
            }
        }
        Ok(ts)
    }

    /// Rejects `searchable` on anything but a string field or an array of
    /// strings, and on array items (the flag belongs on the array field).
    fn check_searchable(cname: &str, fields: &[FieldIr]) -> Result<(), NookError> {
        for f in fields {
            if f.items.as_deref().is_some_and(|i| i.searchable) {
                return Err(NookError::Schema {
                    msg: format!(
                        "field {:?} in collection {cname:?}: mark the array field searchable, not its items",
                        f.name
                    ),
                });
            }
            let ok = match &f.ty {
                FieldType::String => true,
                FieldType::Array(inner) => **inner == FieldType::String,
                _ => false,
            };
            if f.searchable && !ok {
                return Err(NookError::Schema {
                    msg: format!(
                        "field {:?} in collection {cname:?} cannot be searchable: only strings and arrays of strings are full-text indexed",
                        f.name
                    ),
                });
            }
        }
        Ok(())
    }

    /// Checks attachment fields: optional or nullable (a document exists
    /// before its attachment is put), and `maxSize` / `accept` only on
    /// attachment fields, with well-formed MIME patterns.
    fn check_attachments(cname: &str, fields: &[FieldIr]) -> Result<(), NookError> {
        let bad = |msg: String| NookError::Schema { msg };
        for f in fields {
            let name = &f.name;
            if f.ty != FieldType::Attachment {
                if f.max_size.is_some() || !f.accept.is_empty() {
                    return Err(bad(format!(
                        "field {name:?} in collection {cname:?}: maxSize and accept apply to attachment fields only"
                    )));
                }
                continue;
            }
            if !f.optional && !f.nullable {
                return Err(bad(format!(
                    "attachment field {name:?} in collection {cname:?} must be optional or nullable: a document is inserted before its attachment is put"
                )));
            }
            for pattern in &f.accept {
                if !crate::attachments::is_mime_pattern(pattern) {
                    return Err(bad(format!(
                        "attachment field {name:?} in collection {cname:?} has an invalid accept pattern {pattern:?} (expected \"type/subtype\" or \"type/*\")"
                    )));
                }
            }
        }
        Ok(())
    }

    /// Rejects an index component that is unknown, optional, nullable or an
    /// array.
    fn check_indexable(cname: &str, name: &str, fields: &[FieldIr]) -> Result<(), NookError> {
        let Some(fld) = fields.iter().find(|f| f.name == name) else {
            return Err(NookError::Schema {
                msg: format!("index on unknown field {name:?} in collection {cname:?}"),
            });
        };
        if fld.optional || fld.nullable {
            return Err(NookError::Schema {
                msg: format!(
                    "index requires a required, non-null field; {name:?} is optional/nullable"
                ),
            });
        }
        if fld.ty == FieldType::Attachment {
            return Err(NookError::Schema {
                msg: format!("cannot index attachment field {name:?} in collection {cname:?}"),
            });
        }
        if matches!(fld.ty, FieldType::Array(_)) {
            return Err(NookError::Schema {
                msg: format!(
                    "cannot index array field {name:?} in collection {cname:?} (use $contains / $all to filter on array items)",
                ),
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn desc() -> &'static str {
        r#"{"users":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"email","type":"string","email":true},
          {"name":"role","type":"enum","variants":["admin","user"]},
          {"name":"age","type":"number","int":true,"min":0,"optional":true}],
          "indexes":[{"field":"email","unique":true},{"field":"role","unique":false}]}}"#
    }

    #[test]
    fn compiles_valid_descriptor() {
        let ir = SchemaIr::compile(desc()).unwrap();
        let c = ir.collection("users").unwrap();
        assert_eq!(c.id_field, "id");
        assert_eq!(c.fields.len(), 4);
        assert_eq!(c.indexes.len(), 2);
    }

    #[test]
    fn rejects_collection_without_id_field() {
        let d = r#"{"c":{"idField":"id","fields":[{"name":"x","type":"string"}],"indexes":[]}}"#;
        let e = SchemaIr::compile(d).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Schema);
    }

    #[test]
    fn rejects_index_on_optional_field() {
        let d = r#"{"c":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"x","type":"string","optional":true}],
          "indexes":[{"field":"x","unique":false}]}}"#;
        let e = SchemaIr::compile(d).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Schema);
    }

    #[test]
    fn rejects_reserved_meta_collection_name() {
        let d = r#"{"_meta":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]}}"#;
        let e = SchemaIr::compile(d).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Schema);
    }

    #[allow(clippy::too_many_lines)]
    #[test]
    fn schema_hash_diverges_on_constraint_only_diff() {
        // Each pair differs ONLY in one constraint axis. If the hash function
        // doesn't actually feed that axis, the two collide and the assertion
        // fires for that axis — surfacing the regression. The hash must see every
        // constraint so two schemas that validate differently never collide.
        fn h(d: &str) -> [u8; 32] {
            SchemaIr::compile(d).unwrap().schema_hash()
        }

        // min:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","min":1}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","min":2}],"indexes":[]}}"#),
            "min must affect schema_hash",
        );

        // max:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","max":100}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","max":200}],"indexes":[]}}"#),
            "max must affect schema_hash",
        );

        // min present vs absent (verifies the Some/None marker, not just value):
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number"}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","min":0}],"indexes":[]}}"#),
            "Some(min) vs None must affect schema_hash",
        );

        // max present vs absent (verifies the Some/None marker for max):
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number"}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","max":0}],"indexes":[]}}"#),
            "Some(max) vs None must affect schema_hash",
        );

        // int:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","int":true}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"number","int":false}],"indexes":[]}}"#),
            "int must affect schema_hash",
        );

        // email:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string","email":true}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string","email":false}],"indexes":[]}}"#),
            "email must affect schema_hash",
        );

        // variants (extending the list):
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"r","type":"enum","variants":["a","b"]}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"r","type":"enum","variants":["a","b","c"]}],"indexes":[]}}"#),
            "variants set must affect schema_hash",
        );

        // variants (reordering — must STILL differ, length-prefixed feed keeps order significant):
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"r","type":"enum","variants":["a","b"]}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"r","type":"enum","variants":["b","a"]}],"indexes":[]}}"#),
            "variants order must affect schema_hash (declared order is part of the schema)",
        );

        // optional:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string","optional":true}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string","optional":false}],"indexes":[]}}"#),
            "optional must affect schema_hash",
        );

        // nullable:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string","nullable":true}],"indexes":[]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string","nullable":false}],"indexes":[]}}"#),
            "nullable must affect schema_hash",
        );

        // index unique:
        assert_ne!(
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string"}],
                  "indexes":[{"field":"x","unique":true}]}}"#),
            h(r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"x","type":"string"}],
                  "indexes":[{"field":"x","unique":false}]}}"#),
            "index unique must affect schema_hash",
        );
    }

    #[test]
    fn schema_hash_is_stable_and_order_independent() {
        let h1: [u8; 32] = SchemaIr::compile(desc()).unwrap().schema_hash();
        let h2: [u8; 32] = SchemaIr::compile(desc()).unwrap().schema_hash();
        assert_eq!(h1, h2);
        assert!(h1.iter().any(|&b| b != 0));

        // Verify that the hash is independent of the top-level JSON key order
        // (BTreeMap iterates in sorted key order regardless of JSON input order).
        let a = r#"{"alpha":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]},
                    "beta":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]}}"#;
        let b = r#"{"beta":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]},
                    "alpha":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]}}"#;
        assert_eq!(
            SchemaIr::compile(a).unwrap().schema_hash(),
            SchemaIr::compile(b).unwrap().schema_hash(),
            "schema_hash must be independent of top-level collection JSON key order",
        );
    }

    #[test]
    fn array_field_type_compiles_and_distinguishes_inner_type() {
        let str_arr = SchemaIr::compile(
            r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"tags","type":"array","items":{"type":"string"}}],
                  "indexes":[]}}"#,
        )
        .unwrap();

        let num_arr = SchemaIr::compile(
            r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"tags","type":"array","items":{"type":"number"}}],
                  "indexes":[]}}"#,
        )
        .unwrap();

        assert_ne!(
            str_arr.schema_hash(),
            num_arr.schema_hash(),
            "Array(String) and Array(Number) must produce different hashes",
        );

        let c = str_arr.collection("c").unwrap();
        let tags_field = c.field("tags").unwrap();
        match &tags_field.ty {
            FieldType::Array(inner) => assert!(matches!(**inner, FieldType::String)),
            other => panic!("expected Array(String), got {other:?}"),
        }
    }

    fn to_hex(bytes: &[u8]) -> String {
        use std::fmt::Write as _;
        bytes.iter().fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
    }

    #[test]
    fn schema_hash_of_non_array_schema_is_pinned() {
        // Backup headers persist this digest and restore compares it across
        // releases, so the encoding of schemas without array
        // fields must never change. If this fails, the hash format drifted.
        let d = r#"{"users":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"email","type":"string","email":true,"min":3,"max":320},
          {"name":"slug","type":"string","regex":"^[a-z]+$","optional":true},
          {"name":"role","type":"enum","variants":["admin","user"]},
          {"name":"age","type":"number","int":true,"min":0,"nullable":true},
          {"name":"active","type":"boolean"},
          {"name":"born","type":"date"}],
          "indexes":[{"field":"email","unique":true},{"field":"role","unique":false}]}}"#;
        let h = SchemaIr::compile(d).unwrap().schema_hash();
        assert_eq!(
            to_hex(&h),
            "98ba8a96d15ea5720a94822b991f7eb7b1fdc01aabb936b36693d7dfd3258a5e"
        );
    }

    #[test]
    fn schema_hash_diverges_on_array_item_constraint_only_diff() {
        fn h(items: &str) -> [u8; 32] {
            SchemaIr::compile(&format!(
                r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},
                  {{"name":"tags","type":"array","items":{items}}}],"indexes":[]}}}}"#
            ))
            .unwrap()
            .schema_hash()
        }
        let base = h(r#"{"type":"enum","variants":["a","b"]}"#);
        assert_ne!(base, h(r#"{"type":"enum","variants":["a","c"]}"#));
        assert_ne!(
            base,
            h(r#"{"type":"enum","variants":["a","b"],"nullable":true}"#)
        );
        let s = h(r#"{"type":"string"}"#);
        assert_ne!(s, h(r#"{"type":"string","min":1}"#));
        assert_ne!(s, h(r#"{"type":"string","max":1}"#));
        assert_ne!(s, h(r#"{"type":"string","regex":"^a"}"#));
        assert_ne!(s, h(r#"{"type":"string","email":true}"#));
        assert_ne!(
            h(r#"{"type":"number"}"#),
            h(r#"{"type":"number","int":true}"#)
        );
        // Nested: an inner item constraint must also change the digest.
        assert_ne!(
            h(r#"{"type":"array","items":{"type":"string"}}"#),
            h(r#"{"type":"array","items":{"type":"string","min":1}}"#),
        );
    }

    #[test]
    fn array_items_keep_their_full_field_ir() {
        let ir = SchemaIr::compile(
            r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},
              {"name":"tags","type":"array","items":{"name":"__item__","type":"enum","variants":["a","b"],"nullable":true}}],
              "indexes":[]}}"#,
        )
        .unwrap();
        let f = ir.collection("c").unwrap().field("tags").unwrap();
        let items = f.items.as_deref().expect("array field carries its item IR");
        assert_eq!(items.ty, FieldType::Enum);
        assert_eq!(items.variants, vec!["a".to_string(), "b".to_string()]);
        assert!(items.nullable);
    }

    #[test]
    fn invalid_regex_fails_schema_compile() {
        for d in [
            r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},
                {"name":"x","type":"string","regex":"("}],"indexes":[]}}"#,
            r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},
                {"name":"x","type":"array","items":{"type":"string","regex":"["}}],"indexes":[]}}"#,
        ] {
            let e = SchemaIr::compile(d).unwrap_err();
            assert_eq!(e.kind(), crate::error::NookErrorKind::Schema);
            assert!(e.to_string().contains("regex"), "got: {e}");
        }
    }

    #[test]
    fn searchable_fields_are_part_of_the_schema_hash() {
        fn h(body: &str, tags: &str) -> [u8; 32] {
            SchemaIr::compile(&format!(
                r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},
                  {{"name":"body","type":"string"{body}}},
                  {{"name":"tags","type":"array","items":{{"type":"string"}}{tags}}}]}}}}"#
            ))
            .unwrap()
            .schema_hash()
        }
        let s = r#","searchable":true"#;
        let all = [h("", ""), h(s, ""), h("", s), h(s, s)];
        for (i, a) in all.iter().enumerate() {
            for b in &all[i + 1..] {
                assert_ne!(a, b);
            }
        }
        let ir = SchemaIr::compile(&format!(
            r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},{{"name":"b","type":"string"{s}}}]}}}}"#
        ))
        .unwrap();
        assert_eq!(
            ir.collection("c")
                .unwrap()
                .searchable_fields()
                .collect::<Vec<_>>(),
            ["b"]
        );
    }

    #[test]
    fn references_and_searchable_fields_hash_independently() {
        fn h(r: &str, s: &str) -> [u8; 32] {
            let field = if r.is_empty() {
                r#"{"name":"ownerId","type":"string"}"#.to_string()
            } else {
                format!(r#"{{"name":"ownerId","type":"ref","ref":{{"collection":"u"}}{r}}}"#)
            };
            SchemaIr::compile(&format!(
                r#"{{"u":{{"idField":"id","fields":[{{"name":"id","type":"id"}}]}},
                  "c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},{field},
                  {{"name":"body","type":"string"{s}}}]}}}}"#
            ))
            .unwrap()
            .schema_hash()
        }
        let s = r#","searchable":true"#;
        let all = [h("", ""), h(" ", ""), h("", s), h(" ", s)];
        for (i, a) in all.iter().enumerate() {
            for b in &all[i + 1..] {
                assert_ne!(a, b);
            }
        }
        // Deterministic across compiles.
        assert_eq!(h(" ", s), h(" ", s));
    }

    #[test]
    fn schema_hash_returns_32_bytes() {
        // Invariant: schema_hash MUST be a raw 32-byte digest (SHA-256),
        // not a hex string. The backup format's 32-byte header slot stores
        // these raw bytes (no padding).
        let d = r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]}}"#;
        let h: [u8; 32] = SchemaIr::compile(d).unwrap().schema_hash();
        assert_eq!(h.len(), 32);
        // Not all-zeros (SHA-256 of any non-empty input has high entropy):
        assert!(
            h.iter().any(|&b| b != 0),
            "schema_hash must not be all zeros"
        );
    }
}
