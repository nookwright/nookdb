//! Single-field secondary index over a dedicated redb table.
pub mod engine;
pub mod sync;

pub use sync::{sync_indexes, IndexSyncReport};
