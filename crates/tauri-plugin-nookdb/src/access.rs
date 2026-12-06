//! Collection-level access control from the Tauri ACL scopes.
//!
//! A capability can attach `allow` / `deny` entries of the form
//! `{ "collection": "todos" }` (or `"*"`) to any nookdb permission, or set
//! them for every nookdb command with the `nookdb:scope` permission. The
//! command and global entries are merged into one [`Access`]: a denied
//! collection is always refused; when there is at least one allow entry,
//! only the allowed collections are reachable; with no entries at all every
//! collection is.

use std::collections::BTreeSet;

use serde::Deserialize;

use crate::error::{Error, Result};

/// One scope entry from a capability file.
#[derive(Debug, Clone, Deserialize)]
pub struct CollectionScope {
    /// A collection name, or `"*"` for every collection.
    pub collection: String,
}

/// Which collections the calling webview may reach.
#[derive(Debug, Clone, Default)]
pub struct Access {
    allow: BTreeSet<String>,
    deny: BTreeSet<String>,
}

impl Access {
    /// Every collection is reachable.
    #[must_use]
    pub fn all() -> Self {
        Self::default()
    }

    /// Only the `allowed` collections are reachable.
    #[must_use]
    pub fn only<I, S>(allowed: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            allow: allowed.into_iter().map(Into::into).collect(),
            deny: BTreeSet::new(),
        }
    }

    /// Builds the access from scope entries.
    pub fn from_scopes<'a>(
        allow: impl IntoIterator<Item = &'a CollectionScope>,
        deny: impl IntoIterator<Item = &'a CollectionScope>,
    ) -> Self {
        Self {
            allow: allow.into_iter().map(|s| s.collection.clone()).collect(),
            deny: deny.into_iter().map(|s| s.collection.clone()).collect(),
        }
    }

    /// The same access with `denied` refused as well.
    #[must_use]
    pub fn deny<I, S>(mut self, denied: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.deny.extend(denied.into_iter().map(Into::into));
        self
    }

    /// `true` when nothing is restricted: every collection is reachable.
    #[must_use]
    pub fn is_unrestricted(&self) -> bool {
        self.deny.is_empty() && (self.allow.is_empty() || self.allow.contains("*"))
    }

    /// `true` when `collection` is reachable.
    #[must_use]
    pub fn allows(&self, collection: &str) -> bool {
        if self.deny.contains("*") || self.deny.contains(collection) {
            return false;
        }
        self.allow.is_empty() || self.allow.contains("*") || self.allow.contains(collection)
    }

    /// Fails with `[forbidden]` unless `collection` is reachable.
    ///
    /// # Errors
    ///
    /// [`Error::Forbidden`] naming the collection.
    pub fn check(&self, collection: &str) -> Result<()> {
        if self.allows(collection) {
            Ok(())
        } else {
            Err(Error::Forbidden(format!(
                "collection '{collection}' is not allowed for this window"
            )))
        }
    }

    /// Fails with `[forbidden]` unless every collection is reachable.
    ///
    /// # Errors
    ///
    /// [`Error::Forbidden`] naming the first refused collection.
    pub fn check_all<'a>(&self, collections: impl IntoIterator<Item = &'a str>) -> Result<()> {
        collections.into_iter().try_for_each(|c| self.check(c))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_scope_allows_everything() {
        let a = Access::all();
        assert!(a.allows("todos"));
        assert!(a.is_unrestricted());
    }

    #[test]
    fn allow_list_restricts() {
        let a = Access::only(["todos"]);
        assert!(a.allows("todos"));
        assert!(!a.allows("users"));
        assert!(!a.is_unrestricted());
        assert_eq!(a.check("users").unwrap_err().kind(), "forbidden");
    }

    #[test]
    fn deny_wins_over_allow() {
        let a = Access::only(["*"]).deny(["secrets"]);
        assert!(a.allows("todos"));
        assert!(!a.allows("secrets"));
        assert!(!a.is_unrestricted());
    }

    #[test]
    fn wildcard_deny_refuses_everything() {
        let a = Access::all().deny(["*"]);
        assert!(!a.allows("todos"));
    }
}
