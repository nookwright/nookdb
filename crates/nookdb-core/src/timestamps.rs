//! Creation and modification timestamps maintained by the core.
//!
//! A collection whose schema declares timestamps (see
//! [`TimestampsIr`]) gets two `date` fields that every write path fills in,
//! whoever issues the write (the typed API, a renderer process, the CLI
//! importer):
//!
//! | write | created field | updated field |
//! | ----- | ------------- | ------------- |
//! | insert, insert many, upsert that inserts | kept if supplied, else now | kept if supplied, else now |
//! | update, upsert that replaces | unchanged | now |
//! | update or upsert that changes nothing | unchanged | unchanged |
//!
//! Values are ISO-8601 UTC strings with millisecond precision
//! (`2026-12-06T09:30:00.000Z`, the shape of JavaScript's
//! `Date.prototype.toISOString`), so they sort chronologically as strings.
//! One write call stamps every document it touches with the same instant.
//!
//! Rules for supplied values:
//!
//! - On insert both fields may be supplied, which keeps imported or migrated
//!   documents' history intact. A supplied value is validated like any
//!   `date` value.
//! - The created field never changes once set: an update or a replacing
//!   upsert may only repeat the stored value. A document stored before the
//!   collection kept timestamps has no created field; the first rewrite
//!   that changes it sets the field to the value it supplies, or to now.
//! - An update may not set the updated field to anything but its stored
//!   value. A replacing upsert ignores a supplied updated field, since a
//!   whole document read earlier carries its old value.
//!
//! The current time comes from a [`Clock`], which a
//! [`crate::collection::Collection`] takes from
//! [`Collection::with_clock`](crate::collection::Collection::with_clock), so
//! tests can pin it without any process-wide state.

use std::borrow::Cow;
use std::fmt;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::error::NookError;
use crate::schema::ir::TimestampsIr;

const MS_PER_DAY: i64 = 86_400_000;

/// The source of the current time for timestamps.
///
/// [`Clock::system`] (the default) reads the system clock. Tests use
/// [`Clock::fixed`] or [`Clock::from_fn`].
///
/// ```
/// use std::time::{Duration, UNIX_EPOCH};
/// use nookdb_core::timestamps::Clock;
///
/// let clock = Clock::fixed(UNIX_EPOCH + Duration::from_millis(1_765_000_000_123));
/// assert_eq!(clock.now_iso8601(), "2025-12-06T05:46:40.123Z");
/// ```
#[derive(Clone)]
pub struct Clock(Arc<dyn Fn() -> SystemTime + Send + Sync>);

impl Clock {
    /// A clock that reads the system time.
    #[must_use]
    pub fn system() -> Self {
        Self(Arc::new(SystemTime::now))
    }

    /// A clock that always returns `at`.
    #[must_use]
    pub fn fixed(at: SystemTime) -> Self {
        Self(Arc::new(move || at))
    }

    /// A clock that calls `f` for the current time.
    pub fn from_fn(f: impl Fn() -> SystemTime + Send + Sync + 'static) -> Self {
        Self(Arc::new(f))
    }

    /// The current time.
    #[must_use]
    pub fn now(&self) -> SystemTime {
        (self.0)()
    }

    /// The current time as an ISO-8601 string (see [`format_iso8601`]).
    #[must_use]
    pub fn now_iso8601(&self) -> String {
        format_iso8601(self.now())
    }
}

impl Default for Clock {
    fn default() -> Self {
        Self::system()
    }
}

impl fmt::Debug for Clock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Clock")
    }
}

/// Formats `t` as an ISO-8601 UTC timestamp with millisecond precision,
/// `YYYY-MM-DDTHH:MM:SS.sssZ` — the format of JavaScript's
/// `Date.prototype.toISOString` for years 0 to 9999.
#[must_use]
pub fn format_iso8601(t: SystemTime) -> String {
    let ms: i64 = match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
        Err(e) => i64::try_from(e.duration().as_millis()).map_or(i64::MIN, |m| -m),
    };
    let (year, month, day) = civil_from_days(ms.div_euclid(MS_PER_DAY));
    let in_day = ms.rem_euclid(MS_PER_DAY);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000,
    )
}

/// Proleptic Gregorian `(year, month, day)` of the day `days` after
/// 1970-01-01 (Howard Hinnant's `civil_from_days`).
const fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    (year, month, day)
}

fn immutable_created(field: &str) -> NookError {
    NookError::Schema {
        msg: format!(
            "timestamp field {field:?} is set when a document is created and cannot be changed"
        ),
    }
}

impl TimestampsIr {
    /// `doc` with every timestamp field it lacks set to `now`. Supplied
    /// values are kept. A non-object `doc` is returned as is (validation
    /// rejects it).
    pub(crate) fn stamp_insert<'d>(&self, doc: &'d Value, now: &str) -> Cow<'d, Value> {
        let Some(obj) = doc.as_object() else {
            return Cow::Borrowed(doc);
        };
        let missing: Vec<&String> = [&self.created_at, &self.updated_at]
            .into_iter()
            .flatten()
            .filter(|f| !obj.contains_key(f.as_str()))
            .collect();
        if missing.is_empty() {
            return Cow::Borrowed(doc);
        }
        let mut out = obj.clone();
        for f in missing {
            out.insert(f.clone(), Value::String(now.to_string()));
        }
        Cow::Owned(Value::Object(out))
    }

    /// Stamps `new`, the result of applying update operators to the stored
    /// document `old`. Returns `None` when nothing changed (the document is
    /// not rewritten), otherwise `new` with the updated field set to `now`
    /// and a missing created field set to `now`.
    ///
    /// # Errors
    ///
    /// `NookError::Schema` when the update changes the created field after
    /// it was set, or sets the updated field.
    pub(crate) fn stamp_update(
        &self,
        old: &Value,
        mut new: Value,
        now: &str,
    ) -> Result<Option<Value>, NookError> {
        if let Some(c) = &self.created_at {
            if old.get(c).is_some() && new.get(c) != old.get(c) {
                return Err(immutable_created(c));
            }
        }
        if let Some(u) = &self.updated_at {
            if new.get(u) != old.get(u) {
                return Err(NookError::Schema {
                    msg: format!(
                        "timestamp field {u:?} is set automatically when a document changes \
                         and cannot be set in an update"
                    ),
                });
            }
        }
        if new == *old {
            return Ok(None);
        }
        self.stamp_changed(&mut new, now);
        Ok(Some(new))
    }

    /// Stamps `doc`, which replaces the stored document `old` as a whole.
    /// The created field is carried over from `old` (a supplied value must
    /// repeat it) and a supplied updated field is ignored. Returns `None`
    /// when the replacement changes nothing.
    ///
    /// # Errors
    ///
    /// `NookError::Schema` when `doc` gives the created field a value other
    /// than the stored one.
    pub(crate) fn stamp_replace(
        &self,
        old: &Value,
        doc: &Value,
        now: &str,
    ) -> Result<Option<Value>, NookError> {
        let Some(obj) = doc.as_object() else {
            return Ok(Some(doc.clone()));
        };
        let mut out = obj.clone();
        if let Some(c) = &self.created_at {
            match (old.get(c), obj.get(c)) {
                (Some(stored), Some(given)) if stored != given => {
                    return Err(immutable_created(c));
                }
                (Some(stored), None) => {
                    out.insert(c.clone(), stored.clone());
                }
                _ => {}
            }
        }
        if let Some(u) = &self.updated_at {
            match old.get(u) {
                Some(stored) => out.insert(u.clone(), stored.clone()),
                None => out.remove(u),
            };
        }
        let mut new = Value::Object(out);
        if new == *old {
            return Ok(None);
        }
        self.stamp_changed(&mut new, now);
        Ok(Some(new))
    }

    /// Marks the changed document `doc` (an object) as written at `now`.
    fn stamp_changed(&self, doc: &mut Value, now: &str) {
        let Some(obj) = doc.as_object_mut() else {
            return;
        };
        if let Some(u) = &self.updated_at {
            obj.insert(u.clone(), Value::String(now.to_string()));
        }
        if let Some(c) = &self.created_at {
            obj.entry(c.clone())
                .or_insert_with(|| Value::String(now.to_string()));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;

    fn at(ms: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_millis(ms)
    }

    #[test]
    fn formats_like_javascript_to_iso_string() {
        assert_eq!(format_iso8601(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        // new Date(951782400000).toISOString() — a leap day.
        assert_eq!(
            format_iso8601(at(951_782_400_000)),
            "2000-02-29T00:00:00.000Z"
        );
        // new Date(1765013400123).toISOString()
        assert_eq!(
            format_iso8601(at(1_765_013_400_123)),
            "2025-12-06T09:30:00.123Z"
        );
        // new Date(253402300799999).toISOString()
        assert_eq!(
            format_iso8601(at(253_402_300_799_999)),
            "9999-12-31T23:59:59.999Z"
        );
        // new Date(-86400000).toISOString()
        assert_eq!(
            format_iso8601(UNIX_EPOCH - Duration::from_secs(86_400)),
            "1969-12-31T00:00:00.000Z"
        );
    }

    #[test]
    fn iso_strings_sort_chronologically() {
        let a = format_iso8601(at(1_000));
        let b = format_iso8601(at(10_000));
        let c = format_iso8601(at(1_765_013_400_123));
        assert!(a < b && b < c);
    }

    #[test]
    fn clocks_report_their_time() {
        assert_eq!(Clock::fixed(at(5)).now(), at(5));
        assert_eq!(
            Clock::from_fn(|| at(7)).now_iso8601(),
            "1970-01-01T00:00:00.007Z"
        );
        assert!(Clock::system().now() > at(1_700_000_000_000));
    }

    fn ts() -> TimestampsIr {
        TimestampsIr {
            created_at: Some("createdAt".into()),
            updated_at: Some("updatedAt".into()),
        }
    }

    #[test]
    fn stamp_insert_fills_only_missing_fields() {
        let t = ts();
        let doc = json!({"id": "a"});
        assert_eq!(
            t.stamp_insert(&doc, "N").into_owned(),
            json!({"id": "a", "createdAt": "N", "updatedAt": "N"})
        );
        let given = json!({"id": "a", "createdAt": "C"});
        assert_eq!(
            t.stamp_insert(&given, "N").into_owned(),
            json!({"id": "a", "createdAt": "C", "updatedAt": "N"})
        );
        let full = json!({"id": "a", "createdAt": "C", "updatedAt": "U"});
        assert!(matches!(t.stamp_insert(&full, "N"), Cow::Borrowed(_)));
    }

    #[test]
    fn stamp_update_rules() {
        let t = ts();
        let old = json!({"id": "a", "n": 1, "createdAt": "C", "updatedAt": "U"});
        // A change refreshes updatedAt only.
        let new = json!({"id": "a", "n": 2, "createdAt": "C", "updatedAt": "U"});
        assert_eq!(
            t.stamp_update(&old, new, "N").unwrap(),
            Some(json!({"id": "a", "n": 2, "createdAt": "C", "updatedAt": "N"}))
        );
        // No change, no rewrite.
        assert_eq!(t.stamp_update(&old, old.clone(), "N").unwrap(), None);
        // createdAt is immutable, updatedAt is managed.
        let moved = json!({"id": "a", "n": 1, "createdAt": "X", "updatedAt": "U"});
        assert!(t.stamp_update(&old, moved, "N").is_err());
        let touched = json!({"id": "a", "n": 1, "createdAt": "C", "updatedAt": "X"});
        assert!(t.stamp_update(&old, touched, "N").is_err());
        // A document stored before timestamps: the first change fills both.
        let legacy = json!({"id": "a", "n": 1});
        assert_eq!(
            t.stamp_update(&legacy, json!({"id": "a", "n": 2}), "N")
                .unwrap(),
            Some(json!({"id": "a", "n": 2, "createdAt": "N", "updatedAt": "N"}))
        );
        // ... or keeps a createdAt the update backfills.
        assert_eq!(
            t.stamp_update(&legacy, json!({"id": "a", "n": 1, "createdAt": "B"}), "N")
                .unwrap(),
            Some(json!({"id": "a", "n": 1, "createdAt": "B", "updatedAt": "N"}))
        );
    }

    #[test]
    fn stamp_replace_rules() {
        let t = ts();
        let old = json!({"id": "a", "n": 1, "createdAt": "C", "updatedAt": "U"});
        assert_eq!(
            t.stamp_replace(&old, &json!({"id": "a", "n": 2}), "N")
                .unwrap(),
            Some(json!({"id": "a", "n": 2, "createdAt": "C", "updatedAt": "N"}))
        );
        // A stale whole document (old updatedAt) that changes nothing.
        let same = json!({"id": "a", "n": 1, "createdAt": "C", "updatedAt": "OLD"});
        assert_eq!(t.stamp_replace(&old, &same, "N").unwrap(), None);
        assert!(t
            .stamp_replace(&old, &json!({"id": "a", "n": 1, "createdAt": "X"}), "N")
            .is_err());
    }

    #[test]
    fn a_single_timestamp_field_works_alone() {
        let only_updated = TimestampsIr {
            created_at: None,
            updated_at: Some("modified".into()),
        };
        let old = json!({"id": "a", "n": 1, "modified": "U"});
        assert_eq!(
            only_updated
                .stamp_update(&old, json!({"id": "a", "n": 2, "modified": "U"}), "N")
                .unwrap(),
            Some(json!({"id": "a", "n": 2, "modified": "N"}))
        );
        let only_created = TimestampsIr {
            created_at: Some("created".into()),
            updated_at: None,
        };
        assert_eq!(
            only_created
                .stamp_insert(&json!({"id": "a"}), "N")
                .into_owned(),
            json!({"id": "a", "created": "N"})
        );
    }
}
