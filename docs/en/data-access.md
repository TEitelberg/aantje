# Data access

The explorer reads the metadata of a DuckLake catalog. `src/data` reads the data: the first rows of a table or of a view of a trusted connection ("Select Top 1000 Rows"), all its rows into a file ("Export...") or into a script ("Script as INSERT with Data...", [DDL generation](ddl.md#script-as-insert-with-data)), the columns of views and the row changes between two snapshots. It uses a private in-memory DuckDB that attaches the DuckLake read-only. The notebook builds the same statements in Python ([Notebooks](notebooks.md)), the grid shows the rows ([Data grid](grid.md)). The SQL editor does not use this read-only path; it has its own writable session ([SQL session](sql-session.md)) that reuses `setupStatements` with a `session` argument.

## How a read runs

Every read opens a fresh DuckDB instance. Nothing survives between two reads, and the file locks of a DuckDB catalog are not touched.

1. Load `@duckdb/node-api` lazily.
2. Create the in-memory instance with the options from `instance.ts`.
3. Run `setupStatements(access)`:
   - `INSTALL` and `LOAD` of `ducklake` and of `postgres`, `sqlite` or `quack` (a DuckDB-file catalog needs none).
   - The extensions of the storage of the connection ([below](#storage-of-a-connection)): `httpfs` for S3 and R2, `aws` only for the AWS credential chain, `azure` for Azure and OneLake (on Linux `azure_transport_option_type` is `curl`). A local lake loads none of them. A Quack catalog always loads `httpfs`, because the quack extension sends its requests through it.
   - The storage secret, one `CREATE OR REPLACE SECRET` per connection (`aantje_storage`; a connection without `storage` keeps the names `aantje_s3` and `aantje_azure`). An Entra token is fetched first, and a session replaces the secret every ten minutes ([Azure DuckLake](azure-lake.md)).
   - With `azureAuth: "entra"` the secret `aantje_pg` carries a token of the Microsoft account as `PASSWORD`, and a session replaces it every ten minutes too. With `awsAuth: "iam"` it carries a token of IAM database authentication (valid 15 minutes), which a session replaces in the same way.
   - For PostgreSQL the secret `aantje_pg` with the password. The password is never in the `ATTACH` string. TLS on means `SSLMODE 'verify-full'` with the system roots (with the certificate authorities of RDS that aantje ships for a host on `*.rds.amazonaws.com`, [AWS DuckLake](aws-lake.md#signing-in)), TLS off means `SSLMODE 'disable'`, so DuckDB never falls back to cleartext on its own.
   - For Quack the secret `aantje_quack` (`TYPE quack`, `SCOPE 'quack:<host>:<port>'`) with the token, and the target `ducklake:quack:<host>:<port>` with `META_DISABLE_SSL` from the TLS flag and, for a pinned certificate with TLS on, `META_SSL_FINGERPRINT`. A Quack attach never has `READ_ONLY`; a read uses `CREATE_IF_NOT_EXISTS false` instead, so that the attach cannot create a lake. No `ca_cert_file` is set, because it would replace the trust store for every HTTPS request of the engine ([Security](security.md#tls-for-quack)).
   - `ATTACH ... AS lake (READ_ONLY ...)`, with `SNAPSHOT_VERSION n` when a snapshot is pinned (`access.snapshot`; unset means the newest).
   - `SET autoinstall_known_extensions = false` and `SET autoload_known_extensions = false` (after the `ATTACH`, which may load `httpfs` itself for an `s3://` lake), then `SET lock_configuration = true`.
4. Begin a transaction, run `guardRelation`, run the query, roll back. The guard and the read see the same snapshot, so a PostgreSQL catalog author cannot swap a view or a path in between. The query is `SELECT * FROM lake."schema"."table" LIMIT 1001`; the extra row tells `truncated`.
5. Convert the result and close connection and instance on every path.

Values arrive JSON-safe. `BIGINT`, `HUGEINT`, `UBIGINT` and `DECIMAL` are text so nothing is rounded; `NaN` and `Infinity` are text; `STRUCT`, `LIST`, `MAP`, `UNION` and `INTERVAL` are compact JSON text (`kind: 'nested'`); `NULL` stays `null`. `TIMESTAMP WITH TIME ZONE` is shown in the time zone of the extension host. `elapsedMs` covers the query only.

### Time limits and cancel

- Installing and loading the extensions has its own limit of 5 minutes (about 40 MB on first use). No setting changes it.
- `aantje.queryTimeoutSeconds` starts after that and covers secrets, attach and query. It is 30 seconds when the setting is missing, 0, negative or not a number, and a value above 86400 (one day) counts as 86400; the limit cannot be switched off. Export is limited only up to the attach ([Export](#export)).
- `TIMEOUT` and `ABORTED` release the caller at once and interrupt the statement. A statement blocked in the network (unreachable S3 endpoint) cannot be interrupted: the call ends on time, but the engine stays open until DuckDB's own network timeout (about 90 seconds) and closes then.

## Changes between snapshots

`readChanges` reads the rows a table gained, lost or changed after snapshot `from` up to and including `to`, with DuckLake's `table_changes`. It uses the same one-shot engine, guard and limits as the preview. The commands are in [Time travel](time-travel.md#show-changes), the grid in [Data grid](grid.md#the-changes-of-a-table).

- The range needs whole numbers with `0 <= from < to`. The result starts at the first snapshot after `from` that still exists, so the changes `from` itself made are not included.
- The attached snapshot stays unset, because `to` may be newer than the tree's snapshot. The guard judges the table at `to`, where `table_changes` binds its name.
- The grid columns are `snapshot_id`, `rowid`, `change_type`, then the table's columns as of `to`. A column added later is NULL (or its default) for older changes. Rows are ordered by snapshot and `rowid`, the pre-image of an update before its post-image. At most 1000 rows are read; a cut never splits an update pair.
- Updates that change nothing are dropped. `ducklake_rewrite_data_files` rewrites rows under the same row ids, and `table_changes` reports them as updates with equal pre- and post-image. Both statements filter such pairs, so an `UPDATE` that sets a value to itself shows no change.
- The summary (`counts`, per-snapshot counts, `total`) covers the whole range, not only the 1000 rows, and counts an update once. Rows of an unknown change type are left out and reported in the summary line.
- A snapshot that does not exist, or a table that does not exist at `to`, gets a readable `QUERY_FAILED` message. DuckLake refuses a view.

The range itself has no limit. A range over millions of changes is read twice (rows, counts) until the time limit or the user ends it.

## Export

**Export...** in the context menu of a table or a view, next to Select Top 1000 Rows, writes the whole relation to a CSV, Parquet, JSON, Markdown, Excel or HTML file, without the 1000 rows of the grid (`src/data/export.ts`, `src/data/export.vscode.ts`).

1. A save dialog with the filters CSV, Parquet, JSON, Markdown, Excel (`.xlsx`) and HTML (`.html`) proposes `<schema>.<table>.csv` (made safe for a file name) in the first workspace folder, else in the home folder. The extension of the chosen file decides the format. For `.json` the pick of the layout follows (one object per line, or one array); a CSV file holds every value as DuckDB writes it, without a question. The file is the same as with Run to File in the SQL editor ([SQL editor](sql-editor.md#run-to-file)). For Markdown and HTML a first read counts the rows (`countRelation`) and above 10,000 rows a modal dialog asks before the file is written: nobody reads a Markdown table that long, and a browser lays out every row of an HTML page.
2. The relation is read at the snapshot that the tree shows: the engine attaches the lake with `SNAPSHOT_VERSION n`, as the preview does, which reads the same rows as `AT (VERSION => n)`.
3. It runs in the one-shot engine of the preview, with its `READ_ONLY` attach, the locked configuration and the guard in the same transaction (`withWholeRelation` in `src/data/engine.ts`): a view needs the trust confirmation, its stored SQL must not call the maintenance functions, and the data files must be at home. Then it runs `COPY (SELECT * FROM lake."schema"."table") TO '<file>' (...)`; for Markdown, HTML and Excel it binds the relation first (`LIMIT 0`) to find the columns. For Excel the engine installs and loads DuckDB's extension `excel` while it sets up, with the extensions of the lake and before the attach; the autoload of extensions stays off.
4. A notification with Cancel shows the progress; at the end a message names the rows written and the file.

What DuckDB 2.0 does with the `COPY`:

- **The read-only engine writes the file.** `READ_ONLY` protects the lake, and `lock_configuration` only stops settings from changing; neither stops `COPY ... TO` a local file, and external access stays on in this engine anyway (the preview needs it for S3 and for views). So Export needs no engine of its own. With `enable_external_access = false` DuckDB would refuse the file ("file system operations are disabled by configuration"). The `COPY` is built by aantje from quoted names and the path literal; it writes only the file chosen in the dialog, and the lake stays as it was.
- **Time limit.** `aantje.queryTimeoutSeconds` covers the secrets and the attach, not the export itself, which runs until it ends or you cancel it.
- **Cancel** interrupts the statement and releases the command at once. DuckDB deletes the file it was writing; aantje deletes it too, with a few retries while the engine closes, but only when there was no file before. DuckDB writes over an existing file through a temporary file, so a cancelled export keeps the old file.
- **Quack.** The `COPY` runs in the DuckDB of aantje on this machine; the Quack server only serves the catalog. The file is written locally.
- **A file that cannot be written** (access denied, open in another program, folder gone) fails with a message that names the file, not with the advice for a data file of the lake.
- **A file that is not on this machine.** In code-server, **Show Local** in the save dialog picks a file on the computer of the browser, and VS Code knows other file systems too. DuckDB and aantje write files on the machine of the extension, so such a file is written to a temporary folder first, under the same name, and then copied to the chosen place through VS Code (`workspace.fs.copy`); the temporary folder goes in any case. The same holds for Run to File and for Excel and HTML of Export as File. Before, aantje refused such a file, and the browser had already created it empty.

### Excel and HTML

**Excel** is written by DuckDB's core extension `excel` (`COPY ... (FORMAT xlsx, HEADER true)`, `src/export/excel.ts`): one sheet, the column names in the first row. aantje has no writer of its own. Without the extension (offline, and not in `aantje.duckdb.extensionDirectory`) the export stops before anything is written, with a message that names the extension and the setting. What DuckDB 2.0.1 writes, checked by reading the files back with `read_xlsx`:

| Values                                                                   | In the sheet                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TINYINT` to `HUGEINT`, the unsigned ones, `DECIMAL`, `FLOAT`, `DOUBLE`  | Number cells with all their digits. Excel computes with 15 significant digits, so a `BIGINT`, `HUGEINT` or `DECIMAL` with more is rounded once Excel opens it (the file still holds every digit). For exact digits write CSV or Parquet, or cast the column to `VARCHAR` in Run to File. |
| `DATE`, `TIME`, `TIMESTAMP` (also `_S`, `_MS`, `_NS`), `TIMESTAMPTZ`     | Date and time cells. A `TIMESTAMPTZ` in the time zone of the engine (DuckDB's `TimeZone`, the machine's by default), without its offset; a `TIME WITH TIME ZONE` without its offset. Excel's calendar starts in 1900: an older date is a number Excel does not show as a date.           |
| `BOOLEAN`                                                                | TRUE or FALSE.                                                                                                                                                                                                                                                                           |
| NULL                                                                     | An empty cell.                                                                                                                                                                                                                                                                           |
| `STRUCT`, `MAP`, `LIST`, `ARRAY`                                         | Their JSON text, as the grid shows them. aantje converts them (`to_json`): DuckDB would write its own text form (`{'a': 1}`, `{k=1}`).                                                                                                                                                   |
| NaN and the infinities of `FLOAT`, `DOUBLE`, `DATE` and `TIMESTAMP`      | An empty cell. aantje converts them: DuckDB would write `nan` or `inf` into a number cell, which Excel calls a damaged file.                                                                                                                                                             |
| Everything else (`VARCHAR`, `INTERVAL`, `UUID`, `BLOB`, `ENUM`, `UNION`) | Text, as DuckDB casts it to `VARCHAR`. A text that starts with `=` stays text; no cell becomes a formula.                                                                                                                                                                                |

A sheet holds 1,048,576 rows, its header row included. DuckDB refuses a longer result ("Sheet row limit ... exceeded") once it reaches the limit and removes the file it began; aantje then says that the sheet is full and that CSV or Parquet hold such a result. A file that was there before stays.

**HTML** is one self-contained page in the look of aantje (`src/export/html.ts`): its CSS inline, no script, no picture or font from elsewhere, so it opens with a double-click in any browser and shows the same offline. A header with the logo of aantje (`media/logo.png`, carried in the page as a `data:` image), the name of the table, the connection, the snapshot, the number of rows and the time of the export; then the table: the DuckDB type below each column name, zebra stripes, numbers right aligned, NULL dimmed and in italics, structs, maps, lists and arrays as their JSON text, every other value as DuckDB casts it to text. Every name and value is escaped. The colours are those of the logo, navy, orange and slate ([The colours of aantje](branding.md#the-colours-of-aantje)), light or dark by the colour scheme of the system that opens the file (`prefers-color-scheme`). DuckDB writes the table, as it writes a Markdown table: a `SELECT` around the relation builds the line of each row and the CSV writer puts the lines out as they are, with the head of the table as `PREFIX`. Then aantje puts the head and the foot of the page around it (`wrapFile`, through a temporary file that replaces the file), so the statement holds no page. A later chart or notebook page can use the same builder.

## The statistics of the columns

**Column Statistics** of the data preview ([Data grid](grid.md#the-statistics-of-the-columns)) asks for the statistics of the whole table or view: `summarizeRelation` (`src/data/summary.ts`) describes `SELECT * FROM lake."schema"."table"` and runs one aggregate and one scan over it at the snapshot that the tree shows, in the one-shot engine of the preview with its checks (`withWholeRelation`), under a notification with Cancel. The line above the grid has its own Cancel as well. Nothing is read while the statistics are hidden.

## Two lakes in one engine

Data Compare reads two tables of two connections in one engine (`withLakes`, `src/data/lakes.ts`): every lake is attached read-only under its own name at its snapshot (`lakesSetup` in `src/data/attach.ts`), its secrets have names of their own, and its storage secret is limited to the data path of its lake (`SCOPE`), so that neither lake's credentials reach the other's storage. The extensions of both lakes load first, the configuration lock comes after the last attach. The checks of a read run for every table, with the name of its lake; a view is refused. A message of the engine is masked with the secrets of every lake. A SQL session can attach further lakes the same way (`setupStatements(..., also)`), which Script as Update of Data Compare uses ([Data Compare](compare.md#data-compare)).

## Views and trust

DuckLake stores only the SQL of a view. DuckDB can name its columns only by binding it, and binding runs the SQL of the catalog author with external access enabled. A view could read local files or reach the network, so views need trust.

- `describeRelation` binds the relation (`LIMIT 0`, `DESCRIBE`) and reads no rows. Types are written like the grid header; `DESCRIBE` only supplies `nullable`. A view that cannot be bound fails with `QUERY_FAILED` and the first line of the engine message; the tree shows it below `Columns`.
- `guardRelation` decides from the relation that the read binds at the snapshot, not from the tree node. A view without `viewsTrusted` fails with `VIEW_UNTRUSTED` before any SQL is bound. This also covers a name that is a table now and a view at an older snapshot. The command layer passes `ViewTrustStore.isTrusted(profile)` into the access, asks in a modal on `VIEW_UNTRUSTED` and retries once. The tree button "Trust and Resolve Views" does the same through `resolveViewColumns`. Completion in the SQL editor uses `resolveViewColumns` too, with a check instead of the question: it binds a view only of a trusted connection ([SQL IntelliSense](sql-intellisense.md#columns-of-views)). Tables are never subject to this.
- `ViewTrustStore` keeps the trusted connections in the extension's `Memento`. The key is the profile id plus the connection target (PostgreSQL host, port, database, user, metadata schema, TLS flag; for SQLite and DuckDB the kind and path; for Quack the kind, host, port, TLS flag and, with TLS on, the pinned fingerprint). Name, password or token are not part of it and nothing secret is stored. Editing the target asks again. `revoke(profile)` forgets one connection, `revokeAll()` all.

## Storage of a connection

One connection is one lake, one storage and one sign-in. The profile field `storage` says where the data files are and how aantje signs in there. The same access serves every reader of the connection: the preview, Show Changes, the SQL editor, the health check, the advisor and the notebook check. A lake on another storage is another connection. Any catalog kind (DuckDB, SQLite, PostgreSQL) can use any storage. A Quack catalog has no `storage`, because the server reads the files.

| Kind      | Where                                                                                 | Sign-in                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aws`     | Amazon S3; the endpoint follows from the region                                       | Access keys (key id, secret, optional session token), or the credential chain of DuckDB's `aws` extension (environment, configuration, profile, SSO, instance)                                     |
| `s3`      | An S3-compatible store: MinIO, Wasabi (an `endpoint`), Cloudflare R2 (an `accountId`) | Access keys                                                                                                                                                                                        |
| `azure`   | ADLS Gen2 or Blob storage of one storage account (`account`)                          | Microsoft Entra (the account of VS Code), connection string, account key, SAS token, service principal (secret or certificate), or the credential chain (Azure CLI, managed identity, environment) |
| `onelake` | Microsoft Fabric OneLake (`abfss://<workspace>@onelake.dfs.fabric.microsoft.com/...`) | Microsoft Entra, service principal, or the credential chain                                                                                                                                        |

```jsonc
{
  "name": "Lake on MinIO",
  "kind": "duckdb",
  "path": "/data/lake.duckdb",
  "storage": {
    "kind": "s3",
    "endpoint": "http://minio:9000",
    "region": "us-east-1",
    "urlStyle": "path",
    "signIn": "keys",
  },
}
```

- **S3-compatible stores** name exactly one of `endpoint` (`host:port` or `http(s)://host:port`, no path) and `accountId` (R2: the endpoint is built from it, with path style). `region` and `urlStyle` (`path` or `vhost`) are optional. TLS follows the scheme of the endpoint: `http://` turns it off, `https://` or no scheme leaves it on.
- **Secrets are never in the settings.** Keys, session token, connection string, account key, SAS token and client secret are kept in the secret storage, one entry per connection (`aantje.connection.<id>.storage`), together with the service they were entered for (endpoint, account, tenant, sign-in). When one of those changes, the values count as not stored and are never sent elsewhere; aantje asks again. Every value is registered for log redaction. **Set Storage Sign-in...** on the connection replaces them ([Connections](connections.md#set-storage-sign-in)). A Microsoft Entra token is not stored: aantje asks VS Code for it when it is used.
- **Account key and SAS token** have no secret parameter in DuckDB, so aantje puts them into a connection string. A value that contains `;` is refused, because it would add a part to the string.
- **No scope.** In the engines of aantje the secret has no scope. An engine belongs to one connection, and what that connection's account may read at the service is the decision of the storage; aantje adds no permission check. Another bucket of the same S3 endpoint, or another container of the same account, reads like the first one, also with `read_parquet` in the SQL editor. The file guard still refuses files that a catalog names on other servers ([Security](security.md#reading-data-tables-and-views)).
- **The AWS credential chain** is checked when the connection opens, so an expired SSO sign-in fails there with the message of the engine. `chain` (for example `sso;env`) and `awsProfile` narrow it; without them DuckDB's default order applies.
- **OneLake.** Creating the secret and parsing the paths are verified; reading from a real workspace is tested by hand.
- **Google Cloud Storage is not supported.** `gs://` stays a foreign server for the file guard.

### Connections without `storage`

A profile without `storage` works as before. It uses the machine settings and the global keys:

| Setting                            | Meaning                                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `aantje.queryTimeoutSeconds`       | Time limit of the attach and the query, 30 seconds by default (see above)                             |
| `aantje.s3.endpoint`               | `host:port` or `http(s)://host:port` of an S3-compatible store; empty means AWS. No scheme means TLS. |
| `aantje.s3.region`                 | Region of the S3 secret, default `us-east-1`                                                          |
| `aantje.s3.urlStyle`               | `path` (MinIO, most self-hosted stores) or `vhost`                                                    |
| `aantje.duckdb.extensionDirectory` | Directory for the DuckDB extensions, see below                                                        |

The key id and secret are never settings. `S3CredentialStore` keeps them in the editor's secret storage; "aantje: Set S3 Credentials..." and "aantje: Clear S3 Credentials" write them. With nothing stored it falls back to `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (a half pair counts as nothing). Every key it handles is registered for log redaction. These global keys have no session token; use a connection with `storage` of kind `aws` for temporary credentials.

- The keys sign every request to `aantje.s3.endpoint`, the same for all connections without `storage` in the window. With a plain `http://` endpoint on another machine, data and key id are readable on the way. The [health check](health-check.md#connection-and-configuration) warns; nothing is blocked.
- A lake on S3 with an empty endpoint sends every request to AWS. For MinIO or RustFS that gives `NoSuchBucket` or `403`. The health check reports it as `connection.endpoint-not-set`. The data features read only the settings and the secret storage, never `AWS_ENDPOINT_URL*`.
- A lake with an `s3://` data path and nothing configured (public bucket, default credential chain) relies on the `ATTACH`, which loads `httpfs` itself with DuckDB's own defaults (region `us-east-1`). That download counts against the attach limit.
- The legacy `azureAccount` (with `azureTenant`) still works and means `azure` with Microsoft Entra. aantje does not rewrite such a profile; a new Azure lake writes `storage` ([Azure DuckLake](azure-lake.md)). `azureAuth` and `azureTenant` describe the sign-in to PostgreSQL and stay.

## Extension directory and offline use

DuckDB downloads `ducklake`, `postgres`, `sqlite` or `quack`, and the extensions of the storage (`httpfs`, `aws`, `azure`) from `extensions.duckdb.org` on first use (about 40 MB). Without internet access, install them elsewhere, copy them and point `aantje.duckdb.extensionDirectory` to the copy. The layout is `v<version>/<platform>/<name>.duckdb_extension`; version and platform must match the DuckDB of `@duckdb/node-api`. A local lake needs only `ducklake` and the metadata extension; a Quack catalog needs `quack` and `httpfs`. The storage adds to that: S3 and R2 need `httpfs`, the AWS credential chain `aws` as well, Azure and OneLake `azure`. An offline directory for all three kinds holds `httpfs`, `aws` and `azure`.

## Errors

| Code                | When                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONNECTION_FAILED` | Engine or an extension cannot load, or the lake cannot be attached (server unreachable, TLS check failed, file missing, unknown snapshot, catalog of another DuckLake version; aantje opens read-only and cannot migrate)   |
| `AUTH_FAILED`       | PostgreSQL rejects the login, or a Quack server the token (or none is stored)                                                                                                                                               |
| `QUERY_FAILED`      | The query fails, a view cannot be bound, the guard refuses a file location or a view. File and network failures name the storage sign-in of the connection (the `aantje.s3.*` settings for a connection without `storage`). |
| `VIEW_UNTRUSTED`    | A view is read on a connection that is not trusted                                                                                                                                                                          |
| `TIMEOUT`           | `aantje.queryTimeoutSeconds` or the 5 minutes for the extensions exceeded                                                                                                                                                   |
| `ABORTED`           | The signal fired                                                                                                                                                                                                            |

Only the first line of the engine message is used. Every message and `cause` goes through `scrubbed` (`src/duckdb/messages.ts`), which masks with `maskSecrets` (`src/secrets.ts`): PostgreSQL password, Quack token and S3 keys become `***`, also inside SQL string literals and across line breaks. On a Quack catalog the messages of the quack extension are explained by the table of `quackProblem` (`src/duckdb/quack.ts`); a refusal by the server's authorization function while attaching counts as `CONNECTION_FAILED`.

A failed read carries `AantjeError.table` and `connectionId`. For a missing file (HTTP 404, or a local file that is gone), a 403 or a broken connection, the message gets a button, **Check Table Health** or **Check Health**, that starts the quick [health check](health-check.md#the-button-in-error-messages).

A data file that the catalog lists but the store or disk does not have is explained, not repeated. The message names the file, says that the catalog lists it (only when it lies below the catalog's `data_path`), and names the likely causes: file removed or moved, `data_path` or endpoint pointing to another store, only the catalog copied here. A pinned read also says whether a newer snapshot exists. A 403 keeps its text with advice about the storage sign-in of the connection.

## Missing data files

aantje reports a lost file and does not repair it. What holds for DuckDB 2.0 with DuckLake:

- Renaming a table keeps its directory, and the reader takes every path from the catalog.
- Compaction plus `ducklake_cleanup_old_files` removes merged-away files, but older snapshots stay readable. `ducklake_expire_snapshots` removes snapshots; reading one then fails with "Snapshot @N does not exist", not with a 404.
- A 404 at the newest snapshot therefore means the object is gone: deleted by hand or by a lifecycle rule, a reset bucket or volume, `ducklake_delete_orphaned_files` racing a writer, or another store behind the endpoint. A wrong region or URL style does not give a 404.
- Each read uses a new DuckDB, so a file that comes back is read on the next try. A long-lived SQL session may still serve cached rows.

The tree also lists tables whose files are gone. To find out why, read `ducklake_files_scheduled_for_deletion` on the metadata database and compare `data_path` in `ducklake_metadata` with the bucket and prefix of the settings.

## Security

The full model is in [Security](security.md). In short:

- Tables never execute catalog SQL. Reading a table reads only the Parquet files the catalog names, and only at the storage service of the connection, on this machine or below the data path.
- Views execute catalog SQL, so only after trust. A trusted view must not call DuckLake maintenance functions (the names come from the engine's `duckdb_functions()`), `checkpoint`, functions that run assembled SQL or `quack_*` functions (`quack_query` runs any SQL on a Quack server with your token). Its definition is parsed with `json_serialize_sql` and nothing of it runs. A view that reaches another catalog (`memory`, `temp`, the metadata database) is refused. Names that differ only in ASCII case are refused as ambiguous.
- Read-only: `READ_ONLY` attach, locked configuration, SQL built from quoted names. No user-typed SQL runs here. On a Quack catalog the attach is not read-only: DuckDB 2.0.0 accepted `READ_ONLY` on a Quack attach without enforcing it, and DuckDB 2.0.1 refuses it (`READ_ONLY is not currently supported for Quack databases`), so aantje attaches a Quack catalog without it. Only the server can refuse a write. DuckLake's maintenance functions deleted files through a `READ_ONLY` attach until DuckDB 2.0.1 and still can on a Quack catalog, which has none, which is why the guard refuses views that call them.
- Secrets exist only in `CREATE SECRET` statements in the memory of the private instance. They are not in the `ATTACH` string, in messages, in the webview data or in the notebook.
- PostgreSQL TLS uses `verify-full`; there is no switch to accept an untrusted certificate. The engine ignores `NODE_EXTRA_CA_CERTS`. For a private CA, or a CA only in the Windows trust store, set `SSL_CERT_FILE` or `SSL_CERT_DIR` in the extension host environment. Quack TLS checks the system trust store or a pinned fingerprint ([Security](security.md#tls-for-quack)).
- A catalog names its data files. A file on another server (`http(s)://`, `hf://`, `gs://`, `\\host\share`, a `file://` URL with a real host) that is not the origin of the data path or the storage service of the connection is refused before any request (`assertFilesStayHome`). Show Changes checks the files of the whole range. A trusted view is refused when a lake table it reads has such a file. A catalog from an untrusted source can still make a read open any Parquet file on this machine or in a bucket the sign-in reaches, and the catalog's own `data_path` is followed. Use catalogs you trust.

## Limits

- At most 1000 rows, for the preview and for changes. `truncated` says there are more. No paging, sorting or filtering on the server. Change counts are exact.
- Rows that DuckLake keeps inlined in the catalog are read like any other row.
- An explicitly relative data path (`DATA_PATH 'files/'`) is resolved against the working directory of the extension host and is found only if that is the right one.
- `ARRAY` columns do not exist in DuckLake; a `UNION` can only come from a view and is shown as JSON text.
- The first read downloads the extensions. On a slow network it fails with `TIMEOUT`; copy the extensions beforehand.
