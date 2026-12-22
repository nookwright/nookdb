//! Tauri 2 plugin for [nookdb](https://nookdb.js.org): a schema-first,
//! reactive, local-first database.
//!
//! The plugin runs the nookdb core in the app process and exposes it to the
//! webview as commands; the `@nookdb/tauri` npm package turns them back
//! into the typed database handle (`connectNook({ schema })`) with
//! collections, live queries, transactions, migrations, the change log and
//! undo.
//!
//! ```rust,ignore
//! fn main() {
//!     tauri::Builder::default()
//!         .plugin(tauri_plugin_nookdb::Builder::new().path("todos.db").build())
//!         .run(tauri::generate_context!())
//!         .expect("error while running tauri application");
//! }
//! ```
//!
//! The database file lives in the app data directory unless the path is
//! absolute; `":memory:"` keeps it in memory. It is opened when the first
//! webview connects (with the schema that webview sends, or only the schema
//! pinned with [`Builder::schema`]) and stays open until the app exits.
//!
//! Commands are allowed through the Tauri ACL: add `"nookdb:default"` (or
//! `"nookdb:read-only"`) to a capability, and restrict collections with
//! `allow` / `deny` entries such as `{ "collection": "todos" }`. See the
//! guide at <https://nookdb.js.org/guides/tauri/>.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::Database;
use tauri::plugin::TauriPlugin;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, RunEvent, Runtime, WindowEvent};

pub mod access;
mod commands;
pub mod engine;
pub mod error;
mod session;
pub mod wire;

pub use access::{Access, CollectionScope};
pub use engine::{DbLocation, Engine, MEMORY_PATH};
pub use error::{Error, Result};

/// The default database file name, in the app data directory.
pub const DEFAULT_FILE_NAME: &str = "nookdb.db";

/// The plugin's state: the database host. Reach it from Rust with
/// [`NookExt::nookdb`].
pub struct Nook {
    engine: Arc<Engine>,
    data_dir: PathBuf,
    any_backup_path: bool,
}

impl Nook {
    /// The host behind the commands.
    #[must_use]
    pub const fn engine(&self) -> &Arc<Engine> {
        &self.engine
    }

    /// The open core database, to read or write it from Rust (`None` until
    /// a webview connected). Writes made here reach the webview's live
    /// queries like any other.
    #[must_use]
    pub fn database(&self) -> Option<Arc<Database>> {
        self.engine.database()
    }

    /// The compiled schema of the open database.
    #[must_use]
    pub fn schema(&self) -> Option<Arc<SchemaIr>> {
        self.engine.schema()
    }

    /// Resolves a backup / restore path from the webview (see
    /// [`resolve_webview_path`]).
    fn resolve(&self, path: &str) -> Result<PathBuf> {
        resolve_webview_path(&self.data_dir, path, self.any_backup_path)
    }
}

/// Resolves a backup / restore path sent by a webview.
///
/// A relative path is taken from `data_dir`. Unless `any_path` is set
/// (see [`Builder::allow_any_backup_path`]), the path must stay inside
/// `data_dir`: a `..` component is refused, and so is an absolute path
/// outside it. A webview allowed to back up can then not write, or read,
/// files elsewhere on the disk.
///
/// # Errors
///
/// [`Error::Forbidden`] for a path outside `data_dir`.
pub fn resolve_webview_path(data_dir: &Path, path: &str, any_path: bool) -> Result<PathBuf> {
    let p = Path::new(path);
    let resolved = if p.is_absolute() {
        p.to_path_buf()
    } else {
        data_dir.join(p)
    };
    if any_path {
        return Ok(resolved);
    }
    let outside = || {
        Error::Forbidden(
            "backup and restore paths must stay inside the app data directory (see \
             Builder::allow_any_backup_path)"
                .to_string(),
        )
    };
    if p.components().any(|c| c == Component::ParentDir) {
        return Err(outside());
    }
    if p.is_absolute() || p.has_root() {
        let inside = resolved.starts_with(data_dir)
            && resolved
                .strip_prefix(data_dir)
                .is_ok_and(|rest| rest.components().all(|c| matches!(c, Component::Normal(_))));
        if !inside {
            return Err(outside());
        }
    } else if p
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        // A drive-relative path such as `C:x` on Windows.
        return Err(outside());
    }
    Ok(resolved)
}

/// Access to the plugin state from an `App`, `AppHandle`, `Window`, ...
pub trait NookExt<R: Runtime> {
    /// The nookdb plugin state.
    fn nookdb(&self) -> &Nook;
}

impl<R: Runtime, T: Manager<R>> NookExt<R> for T {
    fn nookdb(&self) -> &Nook {
        self.state::<Nook>().inner()
    }
}

/// Configures the plugin.
#[derive(Debug, Clone, Default)]
#[must_use]
pub struct Builder {
    path: Option<PathBuf>,
    schema: Option<String>,
    any_backup_path: bool,
}

impl Builder {
    /// The default configuration: `nookdb.db` in the app data directory,
    /// with whatever schema the first webview connects with.
    pub fn new() -> Self {
        Self::default()
    }

    /// The database file. A relative path is taken from the app data
    /// directory (`app.path().app_data_dir()`); `":memory:"` opens an
    /// in-memory database that lives until the app exits.
    pub fn path(mut self, path: impl Into<PathBuf>) -> Self {
        self.path = Some(path.into());
        self
    }

    /// An in-memory database (the same as `path(":memory:")`).
    pub fn in_memory(self) -> Self {
        self.path(MEMORY_PATH)
    }

    /// Pins the schema: the JSON descriptor `toDescriptor(schema)` produces
    /// in JavaScript. A webview can then only connect with a schema of the
    /// same hash, so a compromised page cannot open the database with a
    /// schema of its own. An invalid descriptor fails the app setup.
    pub fn schema(mut self, descriptor_json: impl Into<String>) -> Self {
        self.schema = Some(descriptor_json.into());
        self
    }

    /// Lets `db.backup(path)` and `db.restore(path)` reach any path the
    /// app can, not only the app data directory. Off by default: with it, a
    /// webview granted `nookdb:allow-backup` can overwrite any file the
    /// user can write. Turn it on only for trusted, local content (for
    /// example to back up to a folder picked in a save dialog).
    pub const fn allow_any_backup_path(mut self, allow: bool) -> Self {
        self.any_backup_path = allow;
        self
    }

    /// Builds the plugin.
    #[must_use]
    pub fn build<R: Runtime>(self) -> TauriPlugin<R> {
        tauri::plugin::Builder::new("nookdb")
            .invoke_handler(tauri::generate_handler![
                commands::open,
                commands::close,
                commands::insert,
                commands::insert_many,
                commands::find,
                commands::find_one,
                commands::count,
                commands::explain,
                commands::search,
                commands::explain_search,
                commands::aggregate,
                commands::explain_aggregate,
                commands::delete_many,
                commands::update,
                commands::upsert,
                commands::begin_tx,
                commands::commit_tx,
                commands::rollback_tx,
                commands::tx_insert,
                commands::tx_insert_many,
                commands::tx_find,
                commands::tx_find_one,
                commands::tx_count,
                commands::tx_search,
                commands::tx_aggregate,
                commands::tx_delete_many,
                commands::tx_update,
                commands::tx_upsert,
                commands::tx_record_migration,
                commands::migrate_status,
                commands::migrate_run,
                commands::migrate_plan,
                commands::migrate_list_pending,
                commands::migrate_list_applied,
                commands::list_collection_names,
                commands::verify_references,
                commands::backup,
                commands::restore,
                commands::live,
                commands::live_cancel,
                commands::change_log_read,
                commands::undo,
                commands::redo,
                commands::undo_state,
                commands::clear_undo,
                commands::watch_commits,
                commands::unwatch_commits,
            ])
            .setup(move |app, _api| {
                let data_dir = app.path().app_data_dir()?;
                let location = location_for(self.path.as_deref(), &data_dir);
                let pinned = self
                    .schema
                    .as_deref()
                    .map(SchemaIr::compile)
                    .transpose()
                    .map_err(|e| format!("tauri-plugin-nookdb: invalid pinned schema: {e}"))?;
                app.manage(Nook {
                    engine: Arc::new(Engine::new(location, pinned)),
                    data_dir,
                    any_backup_path: self.any_backup_path,
                });
                Ok(())
            })
            .on_page_load(|webview, payload| {
                // A reloaded or navigated page starts over: release what its
                // previous document held (transactions, live queries).
                if payload.event() == PageLoadEvent::Started {
                    if let Some(nook) = webview.try_state::<Nook>() {
                        nook.engine.release_owner(webview.label());
                    }
                }
            })
            .on_event(handle_event)
            .build()
    }
}

fn handle_event<R: Runtime>(app: &tauri::AppHandle<R>, event: &RunEvent) {
    match event {
        #[cfg(mobile)]
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Suspended,
            ..
        } => {
            if let Some(nook) = app.try_state::<Nook>() {
                // Invalidate handles now, before resume can start new
                // transactions. Free large overlays off the event loop.
                let pending = nook.engine.detach_owner_txs(label);
                if !pending.is_empty() {
                    tauri::async_runtime::spawn_blocking(move || drop(pending));
                }
            }
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } => {
            if let Some(nook) = app.try_state::<Nook>() {
                nook.engine.release_owner(label);
            }
        }
        RunEvent::Exit => {
            if let Some(nook) = app.try_state::<Nook>() {
                nook.engine.shutdown();
            }
        }
        _ => {}
    }
}

/// Initializes the plugin with the default configuration (see
/// [`Builder::new`]).
#[must_use]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new().build()
}

/// Where the database lives for a configured `path` and the app data
/// directory.
#[must_use]
pub fn location_for(path: Option<&Path>, data_dir: &Path) -> DbLocation {
    match path {
        Some(p) if p.as_os_str() == MEMORY_PATH => DbLocation::Memory,
        Some(p) if p.is_absolute() => DbLocation::File(p.to_path_buf()),
        Some(p) => DbLocation::File(data_dir.join(p)),
        None => DbLocation::File(data_dir.join(DEFAULT_FILE_NAME)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locations() {
        let dir = Path::new("data");
        assert_eq!(
            location_for(None, dir),
            DbLocation::File(dir.join("nookdb.db"))
        );
        assert_eq!(
            location_for(Some(Path::new("a.db")), dir),
            DbLocation::File(dir.join("a.db"))
        );
        assert_eq!(
            location_for(Some(Path::new(":memory:")), dir),
            DbLocation::Memory
        );
        let abs = std::env::temp_dir().join("x.db");
        assert_eq!(location_for(Some(&abs), dir), DbLocation::File(abs.clone()));
    }

    #[test]
    fn webview_paths_stay_in_the_data_dir() {
        let dir = std::env::temp_dir().join("nook-app-data");
        let ok = |p: &str| resolve_webview_path(&dir, p, false).unwrap();
        let refused = |p: &str| {
            let err = resolve_webview_path(&dir, p, false).unwrap_err();
            assert_eq!(err.kind(), "forbidden", "{p}");
            assert!(!err.to_string().contains("  "), "{err}");
        };
        assert_eq!(ok("snap.nbkp"), dir.join("snap.nbkp"));
        assert_eq!(ok("backups/today.nbkp"), dir.join("backups/today.nbkp"));
        assert_eq!(ok(dir.join("a.nbkp").to_str().unwrap()), dir.join("a.nbkp"));
        refused("../escape.nbkp");
        refused("backups/../../escape.nbkp");
        refused(dir.join("../escape.nbkp").to_str().unwrap());
        refused(
            std::env::temp_dir()
                .join("elsewhere.nbkp")
                .to_str()
                .unwrap(),
        );
        #[cfg(windows)]
        {
            refused("C:escape.nbkp");
            refused(r"\escape.nbkp");
        }
        #[cfg(not(windows))]
        refused("/etc/passwd");
        // Opted out: any path, as given.
        let abs = std::env::temp_dir().join("elsewhere.nbkp");
        assert_eq!(
            resolve_webview_path(&dir, abs.to_str().unwrap(), true).unwrap(),
            abs
        );
    }

    /// The command list in `build.rs` (which generates the permissions)
    /// must name every registered command.
    #[test]
    fn build_script_lists_every_command() {
        let build = include_str!("../build.rs");
        let lib = include_str!("lib.rs");
        let start = lib.find("generate_handler![").unwrap();
        let end = start + lib[start..].find("])").unwrap();
        let registered: Vec<&str> = lib[start..end]
            .split("commands::")
            .skip(1)
            .map(|s| s.trim().trim_end_matches(',').trim())
            .collect();
        assert_eq!(registered.len(), 47);
        for cmd in registered {
            assert!(
                build.contains(&format!("\"{cmd}\"")),
                "{cmd} missing in build.rs"
            );
        }
    }
}
