# Connections

`src/connections/` turns the `aantje.connections` setting into validated connection profiles, keeps passwords, Quack tokens and storage sign-in values in the editor's secret storage, implements the dialogs to add, edit and remove a connection, and opens a catalog, asking for the password or token only when the server needs it. A lake in Azure is created and imported by `src/azure/` ([Azure DuckLake](azure-lake.md)); it saves its profile and password through the same store. The editor is reached through three ports in `ports.ts` (`SettingsPort`, `SecretsPort`, `WizardUi`); only `ports.vscode.ts` and `commands.vscode.ts` import `vscode`.

| File                 | Job                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `profile.ts`         | Profile types, tolerant parsing of the setting, ids, input validators                           |
| `environment.ts`     | The environment of a connection: parsing, the wizard questions, the badge and the status text   |
| `folder.ts`          | The folder of a connection in the explorer: parsing, the known folders, Move to Folder          |
| `store.ts`           | `ConnectionStore`: profiles in the setting, passwords in the secret storage                     |
| `remembered-ids.ts`  | `IdMemory`: the ids that entries without `id` were given, in the state of the extension         |
| `connect.ts`         | `openWithPassword`: opens a catalog, asks for the password only if needed; `testConnection`     |
| `../storage/`        | The storage of a connection: model, secrets, statements ([Data access](data-access.md))         |
| `wizard.ts`          | The add, edit and remove flows on top of `WizardUi`                                             |
| `commands.vscode.ts` | The commands that add, edit, remove, test, connect, disconnect and refresh a connection         |
| `fingerprint.ts`     | `certificateFingerprint`: the SHA-256 fingerprint of a TLS server's certificate, for the wizard |
| `ports.ts`           | Interfaces to the editor                                                                        |
| `ports.vscode.ts`    | VS Code implementations of the ports                                                            |

## Profile model

A profile says where the DuckLake metadata tables (`ducklake_*`) are stored, or, for the kind `plain`, which DuckDB database opens without DuckLake. The `kind` selects one of four shapes; all have an `id` and a `name`.

| Kind               | Further fields                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres`         | `host`, `port` (default 5432), `database`, `user`, optional `metadataSchema`, `ssl` (default `true`; `false` for `localhost`, `127.0.0.1` and `::1`), optional `storage`, `fileRoots`, `azureAuth` and `azureTenant`; legacy `azureAccount` |
| `sqlite`, `duckdb` | `path` of the database file, optional `storage` and `fileRoots`                                                                                                                                                                             |
| `quack`            | `host` (not `quack`), `port` (default 9494), `ssl` (default as for `postgres`), optional `fingerprint`                                                                                                                                      |
| `plain`            | optional `path` of a DuckDB database file (none: a database in memory), `fileRoots`, `storage` for folders on a storage, `readOnly`; see [DuckDB without DuckLake](plain-duckdb.md)                                                         |

A `quack` profile is a DuckDB server that serves the catalog over Quack. It reuses the `ssl` property of `postgres`, with the same meaning and the same default rule (`defaultSsl`), instead of a new `tls` property: one TLS property, one wizard question. `fingerprint` is the SHA-256 fingerprint of the server certificate, 64 hex digits with or without colons, stored as `AB:CD:...` (`normalizeFingerprint`). It pins that certificate instead of the system trust store and needs `ssl: true`. The host name `quack` is refused (`validateQuackHost`), because the quack client then parses `quack:quack:<port>` wrongly.

**Storage.** One connection is one lake, one storage and one sign-in. A `postgres`, `sqlite` or `duckdb` profile can carry `storage`, an object that says where the data files of the lake live and how aantje signs in there. Any catalog kind can use any storage; a `quack` profile has none, because the server reads the files, and `storage` is refused there. The kinds, the fields and what each sign-in needs are in [Data access](data-access.md#storage-of-a-connection):

| `kind`    | Fields besides `signIn`                                                                              | `signIn`                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `aws`     | `region`; with the chain `chain` and `awsProfile`                                                    | `keys`, `chain`                                                               |
| `s3`      | `endpoint` or `accountId` (exactly one), `region`, `urlStyle`                                        | `keys`                                                                        |
| `azure`   | `account`, `tenant`; for a service principal `clientId` and `certificatePath`; for the chain `chain` | `entra`, `connectionString`, `accountKey`, `sas`, `servicePrincipal`, `chain` |
| `onelake` | `tenant`; for a service principal `clientId` and `certificatePath`; for the chain `chain`            | `entra`, `servicePrincipal`, `chain`                                          |

The settings hold no secret and the parser names any field a kind does not know, so a key pasted into an entry is refused. Keys, tokens, strings and client secrets are kept in the secret storage under `aantje.connection.<id>.storage`, bound to the service they were entered for ([Passwords](#passwords)). `storage` is part of what opens a connection, so changing it closes the open SQL sessions of that connection. `storage` and `azureAccount` in one entry are refused.

A profile without `storage` keeps working as before: it uses the machine settings `aantje.s3.*` and the global S3 keys (**Set S3 Credentials...**), and a `postgres` profile with the legacy `azureAccount` is read as an Azure storage with Microsoft Entra (`azureTenant` names the tenant). aantje does not rewrite such an entry. A new Azure lake writes `storage` (`{ "kind": "azure", "account": ..., "tenant": ..., "signIn": "entra" }`); **Create Azure DuckLake...**, **Finish Creating Azure DuckLake...** and **Import Azure DuckLake...** write it, and so do Add Connection and Edit Connection ([below](#storage)). `isAzureLake` is true for a `postgres` profile whose storage is of kind `azure`, in either form, so the Azure menus stay when only the sign-in changes ([Azure DuckLake](azure-lake.md)).

`azureAuth` is `"password"` (the default when absent) or `"entra"` and describes the sign-in to PostgreSQL: with `entra` a token of your Microsoft account is the password, `user` is your user principal name and no password is stored. The connection then ignores any stored password and does not ask for one. `azureTenant` names the tenant of that token. Add Connection and Edit Connection ask for these ([below](#signing-in-with-microsoft-entra-id)).

`awsAuth` is `"iam"` for IAM database authentication of Amazon RDS: a token that the AWS profile `awsProfile` signs is the password of `user`, a role with `rds_iam`, and no password is stored. Without `awsProfile` the profile of an AWS `storage` signs it, else the credentials of the environment. `awsAuth` and `azureAuth: "entra"` exclude each other ([below](#signing-in-with-aws-iam)).

**File roots.** `postgres`, `sqlite` and `duckdb` profiles can carry `fileRoots`, a list of paths: the roots of the folder **Files** below the connection ([Files](files.md)). Without it the folder has one root, the bucket, container or OneLake workspace of the data path, or for a local data path the folder above it. A root lies on the storage of the lake (a local root next to a local data path, any other on the service of the connection's storage, in any bucket or container) and is listed with the access of the connection; a root on another storage needs a connection of its own. Edit Connection asks for the roots, separated by semicolons; a root that holds a semicolon can only be written in the setting, and Edit Connection then leaves the roots as they are. A `quack` profile with `fileRoots` is refused: the server reads the files there, not aantje.

`postgres`, `sqlite` and `duckdb` profiles can carry `readOnly`: the SQL editor then opens its sessions on this connection read-only ([SQL editor](sql-editor.md)). Absent means writable. The explorer reads the catalog read-only anyway; it shows a padlock in the bottom right corner of the icon of a read-only connection ([Explorer tree](tree.md#connection-lifecycle)). A `quack` profile with `readOnly` is refused: the switch exists to avoid the lock of a DuckDB file, a Quack server has none, and what the token may do is the server's decision.

**Environment.** Every profile can carry `environment`, a label and an optional colour (`{ "label": "prod", "color": "charts.red" }`), so that you see at once against which lake an editor runs. The colour is one of the chart colours of the theme (`charts.red`, `charts.orange`, `charts.yellow`, `charts.green`, `charts.blue`, `charts.purple`), so it fits light, dark and high contrast themes. The label follows the name of the connection in the explorer (its description) and in the status bar items of the explorer and of a SQL editor; the colour is on the label of the connection in the explorer and on the tabs of the SQL documents bound to it, whose badge is the first two letters or digits of the label ([Explorer tree](tree.md#descriptions-and-tooltips), [SQL editor](sql-editor.md#documents-and-connections)). An environment is only a marking: it changes no behaviour, and `prod` asks for no extra confirmation. It is not part of what opens the catalog (`openingSignature` leaves it out), so a change of it closes no SQL session, and a change in the setting reopens no connection. What a connection may do is the decision of its server. **Set Environment...** on the connection sets or changes it without the other questions of Edit Connection ([Set Environment](#set-environment)). A single SQL document can have an environment of its own, with or without a connection, which wins over that of its connection: **Set Environment of Document...** ([SQL editor](sql-editor.md#documents-and-connections)).

**Folder.** Every profile can carry `folder`, a path of folders of the explorer nested by `/` (`"Customers/Contoso"`), for finding a connection among many. The explorer shows the folders above their connections, sorted by name, and a connection without one at the top level ([Explorer tree](tree.md#structure)). The parts are kept without surrounding blanks, empty parts are dropped (`" Customers / /Contoso/ "` is `Customers/Contoso`), and a blank folder is none. A folder exists while a connection is in it or below it. **Move to Folder...** on a connection sets it ([below](#move-to-folder)). Like the environment it is not part of what opens the catalog: a move reopens nothing and closes no SQL session.

A profile never contains a password. The password of a `postgres` profile lives in the secret storage under `aantje.connection.<id>.password`, and the token of a `quack` profile under the same key. The sign-in values of a storage (keys, session token, connection string, account key, SAS token, client secret) live under `aantje.connection.<id>.storage`, in one entry. SQLite and DuckDB profiles have no password.

The stored secret carries the server it was given for (host, port, database and user; host and port for a Quack token). `store.password(profile)` returns the password only when that target matches, so a password is never sent to a server it was not given for: after the host is edited, or after a new entry reuses an old id, the user is asked again and the orphaned secret is removed on the next `update` or `remove`.

The storage entry is bound the same way, to the service it was entered for: the endpoint or R2 account of S3-compatible storage, the AWS profile, the storage account of Azure, the sign-in and the tenant and client of a service principal. `StorageSecretStore.get` returns the values only when that target matches, so after the endpoint or the account is edited, or the sign-in changes, the values count as not stored and are never sent elsewhere. `update` and `remove` delete an entry that no longer belongs to the profile. Every value the store reads or writes goes to the log redactor.

## Settings format

`aantje.connections` is a machine-scoped array, so a workspace cannot smuggle a connection into the user's editor.

```jsonc
[
  // Minimal: the id (example-lakehouse) and the port (5432) are derived. Without "ssl" a remote host gets TLS;
  // this server sits in an internal network and has none, so the entry says so.
  {
    "name": "Example Lakehouse",
    "kind": "postgres",
    "host": "postgres",
    "database": "ducklake",
    "user": "ducklake",
    "ssl": false,
  },
  {
    "id": "lab",
    "name": "Lab (TLS)",
    "kind": "postgres",
    "host": "lab.example.org",
    "port": 6543,
    "database": "lake",
    "user": "reader",
    "metadataSchema": "ducklake_meta",
    "ssl": true,
    // A marking only: the label and the colour show on the connection and on its SQL editors.
    "environment": { "label": "prod", "color": "charts.red" },
    // The explorer shows it in the folder Customers, below it in Contoso.
    "folder": "Customers/Contoso",
  },
  { "name": "Local SQLite", "kind": "sqlite", "path": "D:\\data\\ducklake.sqlite" },
  { "name": "Local DuckDB", "kind": "duckdb", "path": "/data/ducklake.duckdb", "readOnly": true },
  // Data files on a MinIO server; the keys are not here, they are in the secret storage.
  {
    "name": "Lake on MinIO",
    "kind": "sqlite",
    "path": "/data/minio-lake.sqlite",
    "storage": { "kind": "s3", "endpoint": "http://minio:9000", "urlStyle": "path", "signIn": "keys" },
  },
  // Data files in ADLS Gen2, read with the Microsoft account of VS Code.
  {
    "name": "Lake in Azure",
    "kind": "postgres",
    "host": "lake.postgres.database.azure.com",
    "database": "ducklake_catalog",
    "user": "ducklakeadmin",
    "storage": { "kind": "azure", "account": "lakestorage01", "signIn": "entra" },
  },
  // A DuckDB server that serves the catalog over Quack: port 9494 and TLS are derived, the pin replaces the system
  // trust store.
  {
    "name": "Served lake",
    "kind": "quack",
    "host": "lake.example.org",
    "fingerprint": "5C:9E:12:7A:B3:40:6D:E8:21:F4:0B:97:C6:3A:58:E1:0F:72:AD:94:3B:C8:16:E5:7D:20:A9:4F:B1:63:08:DE",
  },
]
```

`parseProfiles(raw)` reads the value tolerantly and returns `{ profiles, problems }`; it never throws.

- `name` is required and unique, ignoring case and surrounding spaces.
- `postgres`: `host` (no spaces, not a URL), `database` and `user` are required; `port` is an integer from 1 to 65535; `ssl` and `readOnly` are booleans. A text such as `"true"` is rejected, not guessed.
- `sqlite` and `duckdb`: `path` is required, must not be wrapped in quotes and must name the file, not a folder: a path that ends with `/` or `\` is refused. A leading `~` is the home folder of the user that runs the extension host (on the server in code-server or a remote window).
- `plain`: `path` is optional and checked as for `duckdb`; `readOnly` without `path` is refused, as a database in memory starts empty.
- `quack`: `host` is required and must not be `quack`; `port` and `ssl` as for `postgres`; `fingerprint` must be a SHA-256 fingerprint and needs `"ssl": true`; `readOnly` is refused.
- `storage` (`postgres`, `sqlite`, `duckdb`): an object with a known `kind` and `signIn`; `s3` needs exactly one of `endpoint` and `accountId`; `azure` needs `account`; a service principal needs `tenant` and `clientId`; a field that its kind does not have, or that belongs to another sign-in, is refused by name. `storage` with `kind: "quack"` or together with `azureAccount` is refused.
- `fileRoots` (`postgres`, `sqlite`, `duckdb`): a list of paths that are not empty and hold no control character; an empty list means the default root. Refused for `quack`.
- `folder` (every kind): a text without control or invisible characters; blanks around its parts and empty parts are dropped.
- `environment` (every kind): an object with `label`, a text that is not empty and holds no control or invisible character, and optionally `color`, one of the six chart colours above. Another colour, such as `#ff0000`, is refused.
- Unknown properties of the entry are ignored; text values are trimmed.
- An entry that breaks a rule is skipped and reported as `aantje.connections[<index>]: <reason>` (the first reason per entry). The other entries are not affected.
- A value that is not an array is one problem, and nothing is written over it.

The wizard uses the same validators as the parser (`validateS3Endpoint`, `validateStorageAccountName` and the others of `src/storage/config.ts`), so what it accepts is accepted when the setting is read again.

### Ids

The `id` is optional. Without it the profile gets the slug of its name: lower case, accents removed, other characters replaced by `-` (`Café Münster` becomes `cafe-munster`; a name without letters or digits becomes `connection`). A collision gets a numeric suffix (`prod-db`, `prod-db-2`).

- Explicit ids win and are reserved first, so adding or repairing an entry never changes the id of another. A second entry with the same explicit id is skipped.
- aantje remembers the id that an entry without `id` was given, by its name (case and surrounding spaces do not count), in the state of the extension (`aantje.connectionIds`); the setting is never rewritten. The entry keeps that id when other entries are removed, added or reordered. The ids that exist when the memory is empty are the ones the rules above give.
- An id that is remembered for a name belongs to that name: no other entry without `id` gets it, also when the entry of that name has been removed from the setting by hand, because what it left in the secret storage is still under that id. Writing the same name again gives the old id back. A new entry whose slug is taken gets the next free suffix.
- **Remove Connection** deletes the secrets of the connection and frees its id, except an id that an entry of an optional module names (below). Nothing else frees an id, and there is no command to clear the memory; it holds the name of every hand-written entry that was ever seen. To free the id of an entry you removed by hand, write the entry again and remove it with **Remove Connection**.
- A connection that a command makes (**Add Connection...**, the Create and Import commands of Azure and AWS) never gets an id that an entry of an optional module names (the entries of an optional module that attach to a lake by its id), also when the connection that had it was removed: it takes the next free suffix. The entry keeps its saved keys and attaches to nothing until it is removed. **Remove Connection** keeps such an id taken on this machine as well, for no name: a hand-written entry without `id` that is written afterwards, also with the name of the removed connection, gets the next free suffix and does not take over the entry of the module and its keys. The id stays taken until the state of the extension is cleared, or until an entry that writes it as its `id` is removed with **Remove Connection** while no entry of a module names it. Another machine or profile has no memory of the Remove and derives the id from the setting as above, so that an existing entry is never moved off its id; give a hand-written entry an `id` of its own.
- An entry that writes a remembered id as its `id` gets that id, and what is stored under it. While the entry the id was remembered for is in the list, that entry is skipped with a problem until you give it an `id`.
- A new name is a new identity. A hand-written entry that is renamed gets a new id, also when its slug stays the same (`Sales` to `Sales!`); what was stored under the old id stays there. Before you rename an entry without `id`, add `"id"` with its current id.
- The memory is kept per VS Code profile and is not synchronised: on another machine, in another profile, or after the state of the extension was cleared, the ids are derived from the setting as above. Give hand-written entries an `id` so that they do not depend on the order of the list. The wizard always writes the id, and such an entry is not remembered.

### Hand-edited entries

The setting belongs to the user. `ConnectionStore` replaces only the entry it works on: `add` appends, `update` replaces in place, `remove` drops it. Every other element, including entries that cannot be parsed, is written back unchanged. A setting that is not an array is not overwritten (`INVALID_PROFILE`). An entry is built from an explicit list of fields (`toSettingEntry`), so a password cannot reach the setting. `update` writes the setting only when the profile changed, so storing just a password leaves a provisioned entry untouched.

## Passwords

Passwords exist only in the secret storage and in memory while the wizard or a connect runs. Settings are plain text that people sync and commit. A Quack token is handled like a password in everything below.

- `add` stores the password; without one it deletes a leftover secret of an earlier connection with the same id.
- `update` replaces the password; an empty password keeps the stored one. A profile that signs in with a token (`azureAuth: "entra"` or `awsAuth: "iam"`) keeps none: `update` deletes the stored password.
- `remove` deletes the entry and the secret.
- The same holds for the storage entry: `add` and `update` store the values typed in the wizard, an empty answer keeps what is stored, and `remove` deletes the entry.
- Every password the store reads, stores or is told about is passed to the log redactor, so it is masked in the log.

## Connecting

`openWithPassword(profile, deps)` is what the tree calls when a connection is expanded, connected or refreshed, and what Test Connection calls. It takes the store, `open(profile, password)` (`openCatalog`, which rejects with an `AantjeError` and leaves nothing open) and `askPassword(profile, previousRejected)` (a masked input box).

1. A `sqlite`, `duckdb` or `plain` profile opens without a password. Nobody is asked. A `plain` profile opens its database once for the explorer, the SQL editors and the MCP server ([DuckDB without DuckLake](plain-duckdb.md#one-duckdb-per-connection)).
2. A `postgres` or `quack` profile opens with the stored password or token, or without one when none is stored. If that works, the user is never asked.
3. Only `AUTH_FAILED` leads to a question (the server wants a password and none is stored, the password is wrong, or the user is not accepted). For Quack that is `Authentication failed` (the server refused the token) or `Could not find a Quack authentication token` (none is stored; the client refuses before it sends anything). `previousRejected` is `true` when a stored password was refused. The prompt says Token instead of Password for a Quack connection.
4. A cancelled or empty answer throws the original error.
5. The typed password is registered with the redactor and the catalog is opened again with it.
6. Only after that second attempt succeeded is the password stored. If it fails, its error is thrown and nothing is stored, so a typing error never replaces a good password. There is no third attempt; the user connects again.

Any other error (`CONNECTION_FAILED`, `TIMEOUT`, ...) is thrown as it is, without a question. A reader that the first attempt returned is never replaced. If storing the password fails after the catalog opened (locked secret storage), the reader is closed and the store's error is thrown, so the problem is not hidden. A secret storage that cannot be read fails the same way, before any attempt. Errors of the ports are not caught here; the command handler shows them.

## Wizard flows

The flows take a `WizardUi` and `WizardDeps` (`store`, `testConnection`, `certificateFingerprint`, and `entraUser`, the sign-in name of the Microsoft account of VS Code). A cancelled prompt returns `undefined` and saves nothing, at every step.

### Add

1. Pick the kind: PostgreSQL, SQLite, DuckDB, DuckDB + Quack or DuckDB (without DuckLake), whose questions are in [DuckDB without DuckLake](plain-duckdb.md#adding-one).
2. Name, then for PostgreSQL host, port (prefilled 5432), database, the sign-in (Password or Microsoft Entra ID, [below](#signing-in-with-microsoft-entra-id)), user, the TLS choice and the password (masked, may stay empty; not with Entra); for SQLite and DuckDB the path of the file (not of a folder; a leading `~` is the home folder); for DuckDB + Quack host, port (prefilled 9494), the TLS choice, the certificate (only with TLS) and the token (masked, required). The last catalog question for PostgreSQL, SQLite and DuckDB is the read-only choice; Quack has none. Steps are numbered, for example `Add Connection (1/11)` for PostgreSQL with a password and `(1/5)` for the file kinds; the total follows the answers that decide which questions come.
3. For PostgreSQL, SQLite and DuckDB the wizard continues with the storage of the data files ([Storage](#storage)).
4. The last question of every kind is the environment: a pick of **None** (preselected), `dev`, `test`, `staging`, `prod` or **Other...**, which asks for a name of your own, then, unless it is None, a pick of the colour: **None** (the label only) or one of the six chart colours. It changes nothing of what the questions before set up.
5. For SQLite and DuckDB, when the file does not exist, a pick offers to create a new DuckLake there (or to edit the settings, or to cancel). On "create" the wizard asks where the data files go (prefilled with a folder next to the file, `<path without extension>.files/`; empty when the connection has a storage of its own, then a path on that storage is needed). The folder of the file is made if needed, the lake is created through a writable attach with that data path, and the test follows. A failure is shown and the wizard goes back to the questions. aantje creates nothing else on its own: an existing file is never touched, and the explorer and the SQL editor still never create a lake.
6. `testConnection` opens the catalog and reads its info, then checks the storage, inside a progress notification ([Test](#test)).
7. On success the profile, the password and the storage sign-in values are saved and the DuckLake spec version and latest snapshot are reported.
8. On failure the user message is shown (never the text of an unexpected error) and a pick offers: save anyway, edit the answers (all questions again, prefilled), or cancel.

Every text input except the password is validated, so an invalid value cannot be confirmed.

- **TLS** is a `No`/`Yes` pick. When adding, the first item follows the host (`defaultSsl`: `Yes` for a remote host, `No` for `localhost`, `127.0.0.1`, `::1`), so Enter keeps the safe choice. The test already uses the choice, so a server without TLS is reported before anything is saved.
- **Read-only** is a `No`/`Yes` pick. `Yes` saves `readOnly: true`; `No` saves nothing. A new DuckDB connection starts with `Yes`, because a writable session locks the DuckDB file exclusively and the explorer could not read it.
- **Certificate** (Quack with TLS): trust on first use. `certificateFingerprint` (`src/connections/fingerprint.ts`) connects with Node.js `tls.connect` without checking the certificate, reads its SHA-256 fingerprint and sends nothing. A modal dialog shows the fingerprint and how to compare it on the server (`openssl x509 -noout -fingerprint -sha256 -in <certificate>`); **Trust This Certificate** pins it. Declining, or a certificate that cannot be read (the error is shown), leads to a pick: keep the pinned certificate (when one is pinned) or use the system trust store, for a certificate from a CA. TLS off saves no fingerprint.

### Storage

After the catalog questions of a PostgreSQL, SQLite or DuckDB connection the wizard asks where the data files are. It opens the catalog (as the test does), reads the `data_path` and suggests the kind from it: `s3://` is AWS or an S3-compatible store, `abfss://` and `az://` are Azure, a OneLake host is OneLake. If the catalog cannot be opened, the kind is asked without a suggestion. A local data path asks nothing more. The steps after the kind depend on it and can be skipped back and forth like all steps:

- **AWS S3:** the region (optional), then **Access keys** (key id, masked secret, optional masked session token) or the **credential chain** (optional provider list, optional AWS profile).
- **S3-compatible:** **Cloudflare R2** (the account ID) or an **endpoint** (`host:port` or `http(s)://host:port`; the scheme decides TLS), region and URL style, then the keys.
- **Azure:** the storage account (3 to 24 lowercase letters and digits), then the sign-in: **Microsoft Entra** (the account of VS Code; the tenant is optional, a GUID, and empty uses the home tenant of the account), **connection string**, **account key**, **SAS token**, **service principal** (tenant, client ID, then the client secret or the path of a certificate) or the **credential chain** (Azure CLI, managed identity, environment). Secrets are asked masked.
- **OneLake:** the sign-in as for Azure, without an account: Entra, service principal or credential chain.

Edit Connection asks the same, prefilled. A secret is never prefilled: an empty answer keeps the stored one. After the endpoint, the account or the sign-in changed, the stored values belong to the previous target and are not reused; the prompt says so.

### Test

**Test Connection** and the test of the wizard check the catalog first and then the storage: they open the engine like a read does and look for a data file below the data path. The message names the part that failed: the catalog, the sign-in or the storage. A lake with a local data path has no storage part.

### Set Storage Sign-in

**Set Storage Sign-in...** (`aantje.setStorageSignIn`, on the connection node) asks only for the secrets of the storage sign-in again, for a changed key, a new SAS token or a new client secret. It stores them for that connection and closes its open SQL sessions. A connection without `storage`, and a sign-in with Microsoft Entra, a certificate or a credential chain, has no secret to enter; the command then says so. **Set S3 Credentials...** and **Clear S3 Credentials** stay as the global keys of connections without `storage`.

### Signing in with Microsoft Entra ID

The sign-in of a PostgreSQL catalog is a pick after the database: **Password** (the default), **Microsoft Entra ID**, for Azure Database for PostgreSQL, or **AWS IAM**, for Amazon RDS ([below](#signing-in-with-aws-iam)). With Entra:

- **Tenant** comes next, optional. The tenant (`azureTenant`, a GUID) picks the directory of the token for PostgreSQL; empty uses the home tenant of the account. The storage account and its sign-in are a question of their own ([Storage](#storage)); an Azure lake that reads its files with the Microsoft account has `storage` of kind `azure` with `signIn` `entra`, and the data engine then uses a token of the same account instead of a key ([Azure DuckLake](azure-lake.md#reading-and-writing-the-data-files)).
- **User** is prefilled with the sign-in name of the Microsoft account (`upn`, else `preferred_username`, of a token for that tenant). VS Code asks to sign in when there is no session. If that fails, the error is shown and the user types the name: any Entra principal that is a role on the server, also a group or a managed identity.
- **No password** is asked or stored. The test and every connect get a new token (`openWithPassword`); the profile saves `azureAuth: "entra"`.

Edit Connection asks the same. Switching to Entra deletes the stored password; switching back to Password asks for one, with the prompt of a new connection. The prefilled user name is read only when the sign-in changes to Entra, so an edited Entra user is kept.

**Windows sign-in (SSPI, Kerberos) is not possible**, checked with DuckDB 2.0.0:

- The explorer reads the catalog with node-postgres (`pg` 8.23), which knows only the cleartext, MD5 and SCRAM-SHA-256 password methods. A server that asks for GSSAPI or SSPI is answered with `Unknown authenticationOk message type`.
- The `postgres` extension of DuckDB, which the data engine and the SQL editor use, is built without GSSAPI: `gssencmode=require` fails with `gssencmode value "require" invalid when GSSAPI support is not compiled in`. Its Windows build contains the SSPI code of libpq, which was not tried against a server.

Azure Database for PostgreSQL has no Kerberos login anyway; Entra is its passwordless login.

### Signing in with AWS IAM

With **AWS IAM** (IAM database authentication of Amazon RDS):

- **AWS profile** comes next, optional: the profile of `~/.aws/config` that signs the token (`awsProfile`). Empty uses the profile of an AWS storage of the connection, else the credentials of the environment.
- **User** is the database role that has `rds_iam`; for a lake that aantje created it is `ducklake_iam` ([AWS DuckLake](aws-lake.md#signing-in)).
- **TLS** is not asked: RDS takes an IAM token only over TLS, so the profile saves `ssl: true`.
- **No password** is asked or stored. The test and every connect get a new token (valid 15 minutes), signed with the AWS SDK; the profile saves `awsAuth: "iam"`.

Edit Connection asks the same; switching to AWS IAM deletes the stored password.

### Edit

The same questions, prefilled. TLS and read-only list the current value first. The password or token is never prefilled: empty keeps the stored one, and the test uses it. If the host, port, database or user was changed, the stored password belongs to the previous server and is not reused: the prompt says so, and an empty field tests without a password. For Quack the certificate is read again: an unchanged one is kept without a question, a changed one is shown with the note that it is not the pinned one. Kind and id never change; `metadataSchema` is carried over, and the sign-in, tenant and storage are asked again, prefilled. The last question of a PostgreSQL, SQLite or DuckDB connection is the one for the roots of the Files folder (`fileRoots`), prefilled with the current roots separated by semicolons; empty means the default root. Add Connection does not ask it: a new connection starts with the default root. The environment comes last, with the current label and colour first, so that Enter keeps them; **None** removes it. On a profile with the legacy `azureAccount` the entry stays untouched unless the storage is changed; then `storage` is written and `azureAccount` removed. The own name is accepted, another connection's name is not. The wizard does not use the password retry. After saving, Edit Connection refreshes the connection explicitly (a new password does not change the setting), and the setting listener leaves it alone while the flow runs, so it opens once.

### Set Environment

**Set Environment...** (`aantje.setConnectionEnvironment`, on the connection node, in every state, connected or not) sets the environment of the connection on its own, without the other questions of Edit Connection: the label (**None**, `dev`, `test`, `staging`, `prod`, the current one or **Other...** for a name of your own), then its colour, each with the current choice first so that Enter keeps it. It rewrites only the entry of the connection, as Move to Folder does; **None** removes the environment. An environment is a marking only, so nothing reopens. A single SQL document can have an environment of its own: **Set Environment of Document...** ([SQL editor](sql-editor.md#documents-and-connections)).

### Move to Folder

**Move to Folder...** (`aantje.moveToFolder`, on the connection node) offers **New Folder...**, which asks for a path nested by `/` (prefilled with the current folder and a `/`), every folder that a connection is in, with the folders above them, in the order of the explorer, and **No Folder**, the top level; the current place says so. It rewrites only the entry of the connection, as Edit Connection does, but from the entry as the setting has it, so that a path with a leading `~` stays as written; an unchanged entry is not written. The explorer follows the setting. Edit Connection keeps the folder, it does not ask for it.

### Remove

A confirmation names the connection and says that the catalog is not touched; for PostgreSQL and Quack also that the stored password (the token, for Quack) is deleted too, and the stored storage sign-in of a connection that has one. Only then are the entry and the secret deleted.

## The DuckLake demo

**Add DuckLake Demo Connection**, in the welcome of the explorer, in the `...` menu of its title and in the Command Palette, adds **Oog Shop Lake (demo)**: the shop of the [DuckDB demo](plain-duckdb.md#the-demo) as a DuckLake whose catalog is a DuckDB file, made for trying the features of a lake without one of your own.

- **What it holds.** The schemas `shop` and `gold` with the rows of the DuckDB demo. DuckLake has no user-defined types, sequences, keys, `CHECK` constraints or indexes, so the tables of `shop` keep `NOT NULL` and the defaults and the status of an order is a `VARCHAR`. The orders are partitioned by year and month, the order lines and the fact table `gold.fact_sales` are sorted. The views and the macros of `gold` are there too.
- **Its history.** The lake is built in steps, each a snapshot with an author and a commit message: the tables, the master data, the orders of each quarter of 2025, the returns, the star schema, then a price raise (an update), the removal of the cancelled orders (a delete, with delete files) and a new column `loyalty_points` (a change of the schema). Snapshots, Show Changes, Time travel, Compare and the Files folder have something to show.
- **How it is made.** The extension ships no lake, only the SQL script `src/demo/ducklake-shop.sql`. The bundled DuckDB builds the shop of the DuckDB demo in memory and copies it into a new lake in the global storage of the extension (`demo-lake/oog-shop.ducklake`, the data files in `oog-shop.ducklake.files`), in a few seconds. DuckLake keeps the absolute path of the data files in the catalog, so the lake is built where it stays.
- **Read-only.** The connection is read-only, so that the explorer and the SQL documents read the lake at the same time: a session that writes to a lake in a DuckDB file holds the file alone. **Toggle Read-only Session** lets a document write; the explorer lets go of the lake while it does. aantje trusts the views of the demo lake, which it wrote itself.
- **The queries.** The command connects the lake and opens a SQL document with queries of the snapshots, a table at an earlier snapshot, the rows a snapshot changed, the data files and the reports, and a change of your own with a commit message.
- **Open and Reset.** As for the DuckDB demo: **Open** connects the lake and opens the document again, **Reset** closes the explorer and the SQL sessions of the lake and builds it again; what you changed in it is lost.

## Provisioning with machine settings

An administrator can ship connections without passwords by putting `aantje.connections` into the machine settings ([Installation](installation.md#preconfigure-connections)).

1. The entry is valid without `id` and `port`. Without `ssl` a remote host gets TLS, so write `"ssl": false` for a server without it.
2. No secret exists, so the first connect fails with `AUTH_FAILED` and the user is asked for the password.
3. After the second attempt worked, only the password is stored. The setting is not written and the entry stays as the administrator wrote it.
4. From then on the user is asked again only if the server refuses the password or the connection is pointed at another server.

A provisioned entry can carry `environment` and `folder`, so that every user sees which lake is production and finds the lakes of one customer together; the user can change them with Edit Connection and Move to Folder like any other field (the change is written to the user settings, see the last of the [known limits](#known-limits)).

A provisioned `quack` entry works the same way, with the token as the secret; without `fingerprint` its certificate is checked against the system trust store. A `password` property in an entry is ignored. In code-server passwords are kept in the browser by default ([Security](security.md)), so a provisioned profile leads to one password question per user and browser.

## Known limits

- `metadataSchema` can only be set in the settings.
- One connection has one storage and one sign-in. A lake whose files lie on two storages, or that two accounts must read, needs a connection for each; a catalog can be added twice.
- aantje puts no scope on the storage secret, so a connection's account reaches everything it may read at that service ([Security](security.md#storage-sign-in-and-its-reach)).
- Google Cloud Storage is not a storage kind.
- Windows sign-in to PostgreSQL is not supported ([above](#signing-in-with-microsoft-entra-id)).
- Updating an entry rewrites it from the profile, so unknown properties of that entry are dropped. VS Code replaces the whole array on write, which can drop comments inside it.
- A stored password can be replaced but not cleared; removing the connection deletes it.
- `AUTH_FAILED` also stands for a user the server does not accept, and a server that requires TLS often answers a connection without it the same way. The user is asked for a password anyway; if the second attempt fails, the server's message is shown. Fix the profile (user, TLS).
- `openWithPassword` does not guard against two simultaneous calls for the same profile; the caller ignores a second connect while one runs.
- The store writes the array without locking. Two wizards saving at the same moment could overwrite each other.
- Provisioned and saved connections must end up in the same effective setting, because VS Code does not merge arrays from different settings files.
