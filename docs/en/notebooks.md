# Notebooks

**Create Notebook** (`aantje.createNotebook`) on a table or view node opens an untitled Jupyter notebook with everything needed to query that table or view with DuckDB: install, imports, configuration, the connection to the DuckLake, and a query cell to edit. It is the "go further" companion of the [preview grid](grid.md): the grid shows the first rows, the notebook gives a Python session at the same place.

First it asks for the DataFrame of the query cell: **pandas** (`con.sql(QUERY).df()`) or **Polars** (`con.sql(QUERY).pl()`, which installs `polars` and `pyarrow`). The last choice comes first next time; Escape creates no notebook.

| File                          | Job                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| `src/notebook/build.ts`       | `buildNotebook(spec)`: pure function from a `NotebookSpec` to cells. No I/O, no clock.  |
| `src/notebook/python.ts`      | `pyString(value, triple?)`: the one place that turns text into a Python string literal. |
| `src/notebook/storage.ts`     | The storage secret of a notebook and its device code sign-in.                           |
| `src/notebook/files.ts`       | `buildFileNotebook(spec)`: the cells for a file or folder of the Files folder.          |
| `src/notebook/polars.ts`      | The readers of Polars and their `storage_options`, from the storage of the connection.  |
| `src/notebook/open.vscode.ts` | `openNotebook(cells)`: opens the cells as an untitled Jupyter notebook.                 |
| `src/notebook/pick.vscode.ts` | `pickDataFrame(state)`: pandas or Polars, the last choice first.                        |

```ts
export interface NotebookSpec {
  readonly connectionName: string;
  readonly profile: ConnectionProfile; // never a password
  readonly table: TableRef;
  readonly snapshot?: SnapshotId; // undefined: follows the latest snapshot
  readonly shownSnapshot?: SnapshotId; // the snapshot the tree showed, informational
  readonly storage?: StorageConfig; // where the data files are and how to sign in; never a secret
  readonly dataPath?: string; // the data path of the catalog
  readonly extensionDirectory?: string;
  readonly generatedOn: string; // YYYY-MM-DD, passed in so the function stays pure
  readonly frame?: 'pandas' | 'polars'; // the DataFrame of the query cell; pandas when left out
}
export function buildNotebook(spec: NotebookSpec): NotebookCell[]; // { kind, language, source }
```

`openNotebook` throws an `AantjeError` "Creating a notebook needs the Jupyter extension (ms-toolsai.jupyter). Install it and try again." when that extension is missing. Otherwise it opens the document (`jupyter-notebook`); Jupyter then asks for a kernel.

## The cells

The notebook has these eight cells. A connection whose storage signs in with Microsoft Entra gets one more code cell for that sign-in ([below](#storage-sign-in-in-the-notebook)).

| #   | Kind     | Content                                                                                                                                 |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | markdown | Title `schema.table`, where the notebook comes from (date, connection, catalog kind, snapshot), how to run it, how secrets are handled. |
| 2   | code     | `%pip install "duckdb>=2.0.0" pandas` (or `polars pyarrow`), alone, so a failed install is easy to see and repeat.                      |
| 3   | code     | Imports (`getpass`, `os`, `duckdb`) and the helper `lit()` that quotes a SQL string literal.                                            |
| 4   | code     | Configuration: catalog variables, `SNAPSHOT`, the storage variables (`S3_*`, `AZURE_*`), `EXTENSION_DIRECTORY`.                         |
| 5   | code     | Connection: `duckdb.connect`, `INSTALL`/`LOAD`, the secrets, the read-only `ATTACH`, `USE lake` (or its first schema).                  |
| 6   | markdown | "Ask your question": `QUERY` is the statement of **Select Top 1000 Rows**; DuckDB has no `TOP`; tables are addressed through `lake`.    |
| 7   | code     | `QUERY = '''SELECT * FROM lake."schema"."table" LIMIT 1000'''` and `con.sql(QUERY).df()` (or `.pl()`).                                  |
| 8   | markdown | Next steps: change `QUERY`, `.show()`, `.fetchall()`, time travel with `SNAPSHOT` and `ducklake_snapshots('lake')`.                     |

The configuration cell of a PostgreSQL profile:

```python
# DuckLake catalog (PostgreSQL).
PG_HOST = 'db.example.com'
PG_PORT = 5433
PG_DATABASE = 'lake'
PG_USER = 'reader'
PG_PASSWORD = os.environ.get('PGPASSWORD') or getpass.getpass('PostgreSQL password: ')
PG_SSL = True
PG_METADATA_SCHEMA = None

# Snapshot to read; None follows the latest snapshot.
SNAPSHOT = 6

# Storage (S3-compatible store): only needed when the data files of the table are stored there.
S3_ENDPOINT = 'http://localhost:9000'
S3_REGION = 'us-east-1'
S3_URL_STYLE = 'path'
S3_KEY_ID = os.environ.get('AWS_ACCESS_KEY_ID')
S3_SECRET_KEY = os.environ.get('AWS_SECRET_ACCESS_KEY')
# ... prompts for a missing key when S3_ENDPOINT is set

# Where DuckDB keeps its extensions; None uses the default and downloads on first use.
EXTENSION_DIRECTORY = None
```

SQLite and DuckDB profiles have one catalog variable, `CATALOG_PATH`, instead of `PG_*`. A Quack profile has `QUACK_HOST`, `QUACK_PORT`, `QUACK_TOKEN`, `QUACK_TLS` and `QUACK_FINGERPRINT` (`None` checks the certificate against the system trust store). The connection cell attaches `ducklake:sqlite:<path>`, `ducklake:<path>` (DuckDB file), `ducklake:postgres:` with `META_SECRET 'aantje_pg'`, or `ducklake:quack:<host>:<port>` with the secret `aantje_quack`, `META_DISABLE_SSL` and, with a fingerprint and TLS on, `META_SSL_FINGERPRINT`. The extensions are `ducklake` plus `sqlite`, `postgres`, or `quack` with `httpfs` (none for a DuckDB file), and the extensions of the storage of the connection (`httpfs` for S3 and R2, `aws` only for the credential chain, `azure` for Azure and OneLake) and the storage secret, which is the same statement the extension builds for its own engine. With `PG_SSL` the `aantje_pg` secret carries `SSLMODE 'verify-full'` and `SSLROOTCERT 'system'`, without it `SSLMODE 'disable'`. `PG_SSL` holds the connection's `ssl` value. The connection cell ends by deleting the secrets from the kernel ([Secrets](#secrets)).

## Relation to the grid and to the data package

The notebook and the preview grid run the same logic on purpose: the connection cell builds the SQL of `setupStatements` in `src/data/attach.ts` ([Data access](data-access.md)) in Python. A test keeps the two in step. The engine is set up like the extension's own ([Security](security.md)): `allow_persistent_secrets` `false` (DuckDB would otherwise write the notebook's secrets to the home directory), a `temp_directory` created for the kernel and removed on exit, and `memory_limit` `2GiB`. After the `ATTACH`, `autoinstall_known_extensions` and `autoload_known_extensions` are set to false. Two differences are intended:

- The notebook does not run `SET lock_configuration = true`. The session belongs to the user, who may load more extensions or change settings. The `ATTACH` is read-only either way.
- The notebook ends with `USE lake`; on a lake without the schema `main`, where that fails, it uses the first schema by name (`USE lake."<schema>"`), as the SQL session does. Its query still names the catalog: `lake."schema"."table"`. After `USE lake`, `"lake"."table"` is ambiguous when a schema is itself called `lake` (`Binder Error: Ambiguous reference to catalog or schema`). The grid runs `LIMIT 1001` (one row more than shown, to detect more rows); the notebook uses `LIMIT 1000`.

## Requirements

- The Jupyter extension `ms-toolsai.jupyter` and a Python 3 kernel the user selects. aantje does not install or select a kernel.
- `pip` in that kernel. The lower bound `duckdb>=2.0.0` matters: `pip` keeps an older installed `duckdb`, and DuckLake spec 1.1 catalogs cannot be attached with it (`DuckLake catalog version mismatch`). If the import in cell 3 fails afterwards, restart the kernel and run again from cell 3. The run test uses Python 3.12 and DuckDB 2.0.0.
- Network access on the first run: DuckDB downloads `ducklake`, `sqlite`, `postgres` or `quack`, and `httpfs`. Offline, set `aantje.duckdb.extensionDirectory`; it is written to `EXTENSION_DIRECTORY`.

## Secrets

The cells never contain a password or a key. `NotebookSpec` has no field for them, and `buildNotebook` reads only named fields of the profile and the storage configuration, so an object that carries a password at runtime cannot leak it. See [Security](security.md#notebooks).

- The PostgreSQL password is read from `PGPASSWORD` or asked for with `getpass` when the configuration cell runs (PostgreSQL profiles only). The Quack token is read from `QUACK_TOKEN` or asked for the same way (Quack profiles only).
- The storage secrets come from environment variables, else they are asked for with `getpass`: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` for S3, `AZURE_STORAGE_CONNECTION_STRING` for a connection string, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` for a service principal. Microsoft Entra uses a device code sign-in instead. What is stored for the connection (**Set Storage Sign-in...**) or by **Set S3 Credentials** serves the extension and does not reach the notebook, which runs in another process. A missing S3 key is asked for only when an endpoint is set; with an endpoint and a local file catalog both prompts still appear, and Enter leaves the value empty.
- The values live in Python variables of the kernel and in the `CREATE SECRET` statements DuckDB receives, never in the `ATTACH` string.
- The connection cell deletes the lists `pg` and `s3` and the variables `PG_PASSWORD` (or `QUACK_TOKEN`) and the storage secrets (for example `S3_KEY_ID` and `S3_SECRET_KEY`) from the kernel afterwards. The sign-in of a Microsoft Entra notebook keeps its credential, because the token has to be renewed. Run the notebook from the configuration cell on; running the connection cell alone fails because the variables are gone.

## Storage

The notebook reads the storage of its connection ([Data access](data-access.md#storage-of-a-connection)); the cells hold the endpoint, region, URL style, account name, tenant and client ID, never a secret. The storage secret has a name of its own per connection and **no scope**: a notebook belongs to one connection, and what its account may read at the service is the decision of the storage. A scope is not written, not even as a comment.

| Storage                   | What the cells do                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AWS S3, keys              | `S3_KEY_ID`, `S3_SECRET_KEY` and `S3_SESSION_TOKEN` from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, else asked for with `getpass` |
| AWS S3, credential chain  | the secret uses the chain with the chain and profile of the connection; `aws` is loaded; no key is asked for                                                 |
| S3-compatible store, R2   | the endpoint (`http://` turns TLS off, `https://` turns it on, no scheme leaves it to DuckDB) or the R2 account ID, region, URL style, and the keys as above |
| Azure, connection string  | `AZURE_STORAGE_CONNECTION_STRING`, else `getpass`                                                                                                            |
| Azure, account key or SAS | composed into a connection string; the key or token comes from a prompt, a value with `;` is refused                                                         |
| Azure, service principal  | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` (or the certificate path), else asked for                                                     |
| Azure or OneLake, chain   | the secret uses the credential chain of the kernel's machine                                                                                                 |
| Azure or OneLake, Entra   | a sign-in cell with device code ([below](#storage-sign-in-in-the-notebook))                                                                                  |

A connection without `storage` still uses the machine settings `aantje.s3.endpoint`, `aantje.s3.region` and `aantje.s3.urlStyle` to pre-fill `S3_ENDPOINT`, `S3_REGION` and `S3_URL_STYLE`; an empty value becomes `None`. The credentials stored by **Set S3 Credentials** serve the extension and do not reach the notebook. The secret is created only when an endpoint or both keys are present.

### Storage sign-in in the notebook

The token of the Microsoft account of VS Code cannot be handed to a kernel, so the kernel signs in itself. For `azure` and `onelake` with `signIn` `entra` the notebook gets a sign-in cell, modelled on the Azure notebooks of the [Docker stack](../../docker/README.md#azure-notebooks):

- The install cell also installs `azure-identity`.
- The cell creates a `DeviceCodeCredential` for the tenant of the connection (the home tenant without one), prints the code to enter at the sign-in page of Microsoft, asks for a token for `https://storage.azure.com/.default` and creates the secret with `PROVIDER access_token`. The token lives in a Python variable of the kernel, never in the notebook.
- A token lasts about an hour. The cell defines `refresh_storage_secret()`, which replaces the secret with a new token from the same credential; call it when requests start to fail with an expired token. The credential stays in the kernel, so a second sign-in is usually not needed. The token for PostgreSQL is not renewed in the kernel: run the sign-in cell again, then the connect cell.
- A connection that also signs in to PostgreSQL with Microsoft Entra (`azureAuth` `entra`) gets the token for `https://ossrdbms-aad.database.windows.net/.default` from the same credential in the same cell.

**Limit.** A tenant that blocks the device code flow with Conditional Access gives no notebook with Microsoft Entra for this connection. Use another sign-in for the connection (service principal, credential chain, connection string) or the SQL editor.

## Snapshots

A notebook created while the tree is pinned to a snapshot gets `SNAPSHOT = <id>` and attaches with `SNAPSHOT_VERSION <id>`. One created while the tree follows the latest snapshot gets `SNAPSHOT = None` and reads the newest state on every run. Change the variable and run from the configuration cell on to travel in time. **Query at Snapshot...** with **Create Notebook** ([Time travel](time-travel.md)) creates a notebook pinned to any snapshot at which the table exists.

## A file or folder of the Files folder

**Create Notebook** on a root, a folder or a file of a kind that DuckDB reads ([Files](files.md#context-menu)) is a submenu. Each entry asks what to read, as the import scripts do (the kind of file on the level of a folder, or the levels of its subfolders), the two loads also the schema and the name of the new table, and then opens a notebook. Nothing runs.

| Entry                            | What the notebook does                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Explore with DuckDB**          | Reads the source with DuckDB in memory and shows its columns (`DESCRIBE`), a summary of each column (`SUMMARIZE`) and the first 1000 rows.                                                                                           |
| **Load with pandas**             | Reads the source with DuckDB in memory into the pandas DataFrame `df`.                                                                                                                                                               |
| **Load with Polars**             | Reads the source with the readers of Polars into the Polars DataFrame `df`: `scan_csv`, `scan_parquet`, `scan_ndjson`, `read_json` (with `read_ndjson` when the file holds one value per line) and `read_excel` with `fastexcel`.    |
| **Load into DuckDB Database...** | Below a DuckDB database without DuckLake: opens its database file writable, creates the table with `CREATE TABLE ... AS SELECT ...` and closes the file again.                                                                       |
| **Load into DuckLake...**        | Below a lake: attaches it writable (no `READ_ONLY`, no snapshot) and creates the table in one transaction with the commit message `Load <name> into <schema>.<table>`, whose author is `aantje.commitAuthor` or the PostgreSQL user. |

DuckDB reads the source with the `SELECT` of **Script as Import into New Table** ([Files](files.md#context-menu)): a path is a quoted literal with its glob characters escaped, a folder reads its level or its subfolders, and an Excel file loads the extension `excel` first.

- **Polars.** Its readers need Python 3.11 or newer; the first cell installs `polars`, and `fastexcel` for an Excel file. A `.tsv` file is read with a tab as the separator, a single file with `glob=False`. The files of a folder are read with the same pattern as in DuckDB. Hive levels of Parquet files become typed columns through `hive_partitioning`; other levels become text columns from the path of each file (`include_file_paths`). A folder of JSON files with an array is read file by file on this machine and joined with `pl.concat(..., how='diagonal_relaxed')`.
- **Remote files.** A file on S3, R2, Azure or OneLake is read with the storage of the connection. DuckDB gets the same secret as the notebook of a table ([Storage](#storage)). Polars gets `storage_options`, and for an Entra, service principal or credential chain sign-in a `credential_provider` of azure-identity (`pl.CredentialProviderAzure`) or boto3 (`pl.CredentialProviderAWS`). The secret values come from the same environment variables or prompts. `read_json` and `read_excel` read local files only: for a remote Excel file or JSON file with an array, Load with Polars says so and opens no notebook.
- **Writes.** The two loads are the only notebooks that write, and only when you run their cells. A DuckDB database file has one writer: disconnect the connection in aantje before you run the connection cell, and run the last cell to close the file. A lake whose catalog is a DuckDB file has one writer too; a PostgreSQL or SQLite catalog takes more. Load into DuckDB Database refuses a database in memory, which has no file, and a connection opened read-only.

## Limits

- A Microsoft Entra sign-in to the storage needs the device code flow ([above](#storage-sign-in-in-the-notebook)); a tenant that blocks it gives no such notebook.
- Two lakes of the same service in one kernel (two S3 endpoints, two Azure accounts) do not work side by side: each notebook creates an unscoped secret for its service, and which of two secrets of the same type DuckDB picks for a path is not defined. Add a scope to the secrets yourself if you need both in one kernel.
- Google Cloud Storage is not supported.
- The notebook is generated once; later changes to the tree, connection or settings do not reach an open notebook.
- Paths and hosts in the cells are those of the extension host. A kernel on another machine does not find a local catalog file or a host reachable only from the extension host.
- A relative `DATA_PATH` of a DuckLake resolves against the kernel's working directory, not the catalog file ([Data access](data-access.md)).
- The relation to `src/data/attach.ts` is kept by a test, not by shared code, because one side is Python text.
- Only the first 1000 rows are queried by the template; edit `QUERY` for anything else.
- Load with pandas and Load with Polars read every row of the source into `df`: add a `LIMIT` to `QUERY`, or read lazily with `frame.head(1000).collect()`, for a large source.
- The PostgreSQL case is verified by the recorded statements, not against a running server. The Quack case is checked in the generated cells only.
