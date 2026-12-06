## Default Permission

Reads and writes every collection: queries, live queries, inserts, updates,
deletes, transactions, migrations, the change log and undo. Backup and
restore, which take file paths from the webview, are not included: add
`nookdb:allow-backup` / `nookdb:allow-restore` to opt in. Restrict the
collections with `nookdb:scope` or by attaching `allow` / `deny` entries.

#### This default permission set includes the following:

- `allow-open`
- `allow-close`
- `allow-verify-references`
- `allow-undo-state`
- `allow-watch-commits`
- `allow-unwatch-commits`
- `allow-migrate-status`
- `allow-migrate-plan`
- `allow-migrate-list-applied`
- `allow-migrate-list-pending`
- `allow-list-collection-names`
- `allow-find`
- `allow-find-one`
- `allow-count`
- `allow-explain`
- `allow-search`
- `allow-explain-search`
- `allow-aggregate`
- `allow-explain-aggregate`
- `allow-live`
- `allow-live-cancel`
- `allow-change-log-read`
- `allow-insert`
- `allow-insert-many`
- `allow-delete-many`
- `allow-update`
- `allow-upsert`
- `allow-begin-tx`
- `allow-commit-tx`
- `allow-rollback-tx`
- `allow-tx-insert`
- `allow-tx-insert-many`
- `allow-tx-find`
- `allow-tx-find-one`
- `allow-tx-count`
- `allow-tx-search`
- `allow-tx-aggregate`
- `allow-tx-delete-many`
- `allow-tx-update`
- `allow-tx-upsert`
- `allow-tx-record-migration`
- `allow-migrate-run`
- `allow-undo`
- `allow-redo`
- `allow-clear-undo`

## Permission Table

<table>
<tr>
<th>Identifier</th>
<th>Description</th>
</tr>


<tr>
<td>

`nookdb:allow-aggregate`

</td>
<td>

Enables the aggregate command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-aggregate`

</td>
<td>

Denies the aggregate command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-backup`

</td>
<td>

Enables the backup command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-backup`

</td>
<td>

Denies the backup command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-begin-tx`

</td>
<td>

Enables the begin_tx command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-begin-tx`

</td>
<td>

Denies the begin_tx command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-change-log-read`

</td>
<td>

Enables the change_log_read command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-change-log-read`

</td>
<td>

Denies the change_log_read command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-clear-undo`

</td>
<td>

Enables the clear_undo command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-clear-undo`

</td>
<td>

Denies the clear_undo command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-close`

</td>
<td>

Enables the close command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-close`

</td>
<td>

Denies the close command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-commit-tx`

</td>
<td>

Enables the commit_tx command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-commit-tx`

</td>
<td>

Denies the commit_tx command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-count`

</td>
<td>

Enables the count command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-count`

</td>
<td>

Denies the count command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-delete-many`

</td>
<td>

Enables the delete_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-delete-many`

</td>
<td>

Denies the delete_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-explain`

</td>
<td>

Enables the explain command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-explain`

</td>
<td>

Denies the explain command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-explain-aggregate`

</td>
<td>

Enables the explain_aggregate command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-explain-aggregate`

</td>
<td>

Denies the explain_aggregate command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-explain-search`

</td>
<td>

Enables the explain_search command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-explain-search`

</td>
<td>

Denies the explain_search command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-find`

</td>
<td>

Enables the find command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-find`

</td>
<td>

Denies the find command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-find-one`

</td>
<td>

Enables the find_one command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-find-one`

</td>
<td>

Denies the find_one command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-insert`

</td>
<td>

Enables the insert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-insert`

</td>
<td>

Denies the insert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-insert-many`

</td>
<td>

Enables the insert_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-insert-many`

</td>
<td>

Denies the insert_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-list-collection-names`

</td>
<td>

Enables the list_collection_names command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-list-collection-names`

</td>
<td>

Denies the list_collection_names command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-live`

</td>
<td>

Enables the live command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-live`

</td>
<td>

Denies the live command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-live-cancel`

</td>
<td>

Enables the live_cancel command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-live-cancel`

</td>
<td>

Denies the live_cancel command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-migrate-list-applied`

</td>
<td>

Enables the migrate_list_applied command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-migrate-list-applied`

</td>
<td>

Denies the migrate_list_applied command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-migrate-list-pending`

</td>
<td>

Enables the migrate_list_pending command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-migrate-list-pending`

</td>
<td>

Denies the migrate_list_pending command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-migrate-plan`

</td>
<td>

Enables the migrate_plan command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-migrate-plan`

</td>
<td>

Denies the migrate_plan command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-migrate-run`

</td>
<td>

Enables the migrate_run command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-migrate-run`

</td>
<td>

Denies the migrate_run command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-migrate-status`

</td>
<td>

Enables the migrate_status command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-migrate-status`

</td>
<td>

Denies the migrate_status command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-open`

</td>
<td>

Enables the open command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-open`

</td>
<td>

Denies the open command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-redo`

</td>
<td>

Enables the redo command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-redo`

</td>
<td>

Denies the redo command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-restore`

</td>
<td>

Enables the restore command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-restore`

</td>
<td>

Denies the restore command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-rollback-tx`

</td>
<td>

Enables the rollback_tx command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-rollback-tx`

</td>
<td>

Denies the rollback_tx command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-search`

</td>
<td>

Enables the search command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-search`

</td>
<td>

Denies the search command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-aggregate`

</td>
<td>

Enables the tx_aggregate command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-aggregate`

</td>
<td>

Denies the tx_aggregate command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-count`

</td>
<td>

Enables the tx_count command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-count`

</td>
<td>

Denies the tx_count command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-delete-many`

</td>
<td>

Enables the tx_delete_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-delete-many`

</td>
<td>

Denies the tx_delete_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-find`

</td>
<td>

Enables the tx_find command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-find`

</td>
<td>

Denies the tx_find command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-find-one`

</td>
<td>

Enables the tx_find_one command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-find-one`

</td>
<td>

Denies the tx_find_one command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-insert`

</td>
<td>

Enables the tx_insert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-insert`

</td>
<td>

Denies the tx_insert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-insert-many`

</td>
<td>

Enables the tx_insert_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-insert-many`

</td>
<td>

Denies the tx_insert_many command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-record-migration`

</td>
<td>

Enables the tx_record_migration command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-record-migration`

</td>
<td>

Denies the tx_record_migration command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-search`

</td>
<td>

Enables the tx_search command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-search`

</td>
<td>

Denies the tx_search command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-update`

</td>
<td>

Enables the tx_update command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-update`

</td>
<td>

Denies the tx_update command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-tx-upsert`

</td>
<td>

Enables the tx_upsert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-tx-upsert`

</td>
<td>

Denies the tx_upsert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-undo`

</td>
<td>

Enables the undo command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-undo`

</td>
<td>

Denies the undo command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-undo-state`

</td>
<td>

Enables the undo_state command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-undo-state`

</td>
<td>

Denies the undo_state command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-unwatch-commits`

</td>
<td>

Enables the unwatch_commits command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-unwatch-commits`

</td>
<td>

Denies the unwatch_commits command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-update`

</td>
<td>

Enables the update command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-update`

</td>
<td>

Denies the update command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-upsert`

</td>
<td>

Enables the upsert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-upsert`

</td>
<td>

Denies the upsert command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-verify-references`

</td>
<td>

Enables the verify_references command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-verify-references`

</td>
<td>

Denies the verify_references command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:allow-watch-commits`

</td>
<td>

Enables the watch_commits command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:deny-watch-commits`

</td>
<td>

Denies the watch_commits command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`nookdb:read-only`

</td>
<td>

Connects and reads: queries, live queries, search, aggregations, explain,
the change log and the undo state. Every write, transaction, migration run,
undo / redo, backup and restore is refused. A window with this set can
connect with a `migrations` list only when none of them is pending.


</td>
</tr>

<tr>
<td>

`nookdb:read-write`

</td>
<td>

Everything in `read-only`, plus inserts, updates, deletes, transactions,
migrations, undo and redo. The same as `default`.


</td>
</tr>

<tr>
<td>

`nookdb:backup-restore`

</td>
<td>

`db.backup(path)` and `db.restore(path)`. Both take a file path from the
webview (a relative path is resolved against the app data directory) and
reach every collection, so they are refused while the collection scope is
restricted.


</td>
</tr>

<tr>
<td>

`nookdb:scope`

</td>
<td>

Grants no command. Use it to set the collection scope for every nookdb
command: `{ "identifier": "nookdb:scope", "allow": [{ "collection": "todos" }] }`.


</td>
</tr>
</table>
