//! The plugin's error type and its wire form.
//!
//! Every command rejects with a string `"[<kind>] <message>"`, the same
//! convention as the Node binding, so `@nookdb/tauri` maps it to the
//! matching `Nook*Error` class. The kinds are those of
//! [`nookdb_core::NookErrorKind`] plus `forbidden` (a collection outside
//! the webview's scope).

use nookdb_core::NookError;
use serde::{Serialize, Serializer};

/// An error returned by a plugin command.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// An error from the database core.
    Nook(NookError),
    /// The operation reaches a collection the calling webview's scope does
    /// not allow.
    Forbidden(String),
}

impl Error {
    /// The wire kind: `storage`, `schema`, `forbidden`, ...
    #[must_use]
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::Nook(e) => e.kind().as_str(),
            Self::Forbidden(_) => "forbidden",
        }
    }

    pub(crate) fn transaction(msg: impl Into<String>) -> Self {
        Self::Nook(NookError::Transaction { msg: msg.into() })
    }

    pub(crate) fn invalid(msg: impl Into<String>) -> Self {
        Self::Nook(NookError::InvalidArg { msg: msg.into() })
    }

    pub(crate) fn schema(msg: impl Into<String>) -> Self {
        Self::Nook(NookError::Schema { msg: msg.into() })
    }

    pub(crate) fn poisoned() -> Self {
        Self::Nook(NookError::Storage(std::io::Error::other(
            "internal mutex poisoned",
        )))
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Nook(e) => write!(f, "[{}] {e}", self.kind()),
            Self::Forbidden(msg) => write!(f, "[forbidden] {msg}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Nook(e) => Some(e),
            Self::Forbidden(_) => None,
        }
    }
}

impl From<NookError> for Error {
    fn from(e: NookError) -> Self {
        Self::Nook(e)
    }
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// `Result` with the plugin's [`Error`].
pub type Result<T> = std::result::Result<T, Error>;
