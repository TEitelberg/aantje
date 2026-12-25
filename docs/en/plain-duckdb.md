# DuckDB without DuckLake

A connection of the kind `plain` opens a DuckDB database without DuckLake: a `.duckdb` file, or a database in memory, and the folders whose files it reads in place. The explorer shows its schemas, tables, views and macros; the SQL editor, Select Top 1000 Rows, Export, the compares and the [MCP server](mcp.md#duckdb-databases-without-ducklake) work on it as on a lake. What only a DuckLake has (snapshots, data files, maintenance, the reports of the lake) is not there.

## Adding one

**Add Connection** offers **DuckDB (without DuckLake)**. The wizard asks:

1. The name.
2. The database file. Empty: a database in memory. A file that does not exist yet is created, after a question.
3. Read-only, only for a file. No is preselected.
4. The folders: local folders or paths on a storage (`s3://...`, `az://...`), separated by semicolons. The **Files** folder lists them.
5. The storage, only for a folder that is not local ([Connections](connections.md)).
6. The environment.

A DuckDB connection whose file holds no DuckLake fails its test with `NOT_A_DUCKLAKE`; the wizard then offers **Add as a DuckDB database without DuckLake**. The other way round, a database whose schema `main` has the table `ducklake_metadata` holds a DuckLake catalog, and the wizard offers **Add as a DuckLake**.

The entry in `aantje.connections`:

```json
{ "name": "Shop", "kind": "plain", "path": "D:\\data\\shop.duckdb", "fileRoots": ["D:\\data\\files"] }
```

`readOnly` needs `path`: a database in memory is empty until you write to it.

## The demo

**Add DuckDB Demo Connection**, in the welcome of the explorer, in the `...` menu of its title and in the Command Palette, adds **Oog Shop (demo)**: a small shop database with a folder of files, made for trying aantje without a lake of your own.

- **What it holds.** The schema `shop` holds the shop as it runs: customers with an address `STRUCT`, products with a list of tags, suppliers, stores, orders with an `ENUM` status and a `MAP` of attributes, their lines, payments and returns, with keys, foreign keys, a sequence, indexes and comments. The schema `gold` holds a star schema with the names of the gold layer of the [Docker stack](../../docker/README.md) (`dim_customer`, `dim_product`, `dim_store`, `dim_date`, `fact_sales`, `fact_return`), the views `v_sales_daily`, `v_sales_by_category_month`, `v_customer_value` and `v_store_scorecard`, the scalar macro `margin(price, cost)` and the table macro `top_products(n)`. About 15,000 orders with 45,000 lines in 2025.
- **The files.** The folder `files` next to the database holds the orders as Parquet in Hive partitions by month (`orders/order_month=2025-01/...`), the customers as CSV, the products as JSON lines and the returns as gzipped CSV. It is the **Files** folder of the connection.
- **How it is made.** The extension ships no database, only the SQL script `src/demo/oog-shop.sql`. The bundled DuckDB runs it into the global storage of the extension, in well under a second; every value comes from `hash()`, so every build holds the same rows.
- **The queries.** The command connects the demo and opens a SQL document bound to it with queries of the views, the macros, the nested types and the files, and a statement that loads a file into a table.
- **Open and Reset.** When the demo connection exists, the command offers **Open**, which connects it and opens the document again, and **Reset**, which disconnects it and builds the database and the files again; what you changed in them is lost. Remove Connection removes the connection; the files stay in the global storage until the next Reset or Add DuckDB Demo Connection replaces them.

## One DuckDB per connection

The connection opens one DuckDB for the database when it connects (`src/plain/database.ts`). The explorer, every SQL editor, the data features and the MCP tools of the connection take a connection of their own on it. What one of them creates, the others see as soon as it is committed: a table made in the SQL editor appears in the explorer after a refresh, and a second editor can query it at once.

- **Lifetime.** The database stays open while the connection is connected. Refresh reads it again and does not reopen it. Disconnect, Remove Connection, an edited path, read-only switch, folder or storage, and the end of the window close it, after the SQL editors gave their sessions back (`src/plain/registry.ts`).
- **The file lock.** DuckDB lets one process write a file, or several read it. A writable connection holds the file for as long as it is connected; another program cannot open it, not even read-only. Disconnect releases it. A read-only connection lets other programs read the file too, but not write it.
- **Read-only.** `readOnly` opens the database with `access_mode = READ_ONLY`: every statement that writes fails in DuckDB, for the explorer, every SQL editor and the MCP server alike.
- **In memory.** Without a path, the database starts empty and loses what it holds when it disconnects or the window reloads. Disconnect asks first when it holds tables or views; **Save Database As...** keeps them in a file.
- **Two connections on one file.** The engine opens a file once per process, so a second connection on the same file cannot connect while the first one is connected.
- **Entra sign-in to the storage.** The secret of the storage of the folders is created when the database opens. The DuckDB `azure` extension does not renew an `access_token`, so the open database replaces the secret every ten minutes with a new token from the same sign-in, as a SQL session of a lake does (#559). A failed renewal is logged, and the database goes on with the old token until it runs out.

## What the explorer shows

Every schema of the database, `main` among them, with its tables (the row count is DuckDB's estimate), views and macros, and the columns with their nested fields. Comments come from `COMMENT ON`. The reader (`src/plain/reader.ts`) reads DuckDB's own catalog functions (`duckdb_schemas()`, `duckdb_tables()`, `duckdb_views()`, `duckdb_columns()`, `duckdb_functions()`); the nested fields of a column come from the column types of a prepared `SELECT * ... LIMIT 0`, which runs nothing. A view is never run to read its columns: DuckDB keeps them from when the view was created.

Below a table, next to **Columns**: **Constraints** with its primary key, unique keys, foreign keys and checks (`duckdb_constraints()`; NOT NULL shows on the columns), and **Indexes** with its indexes (`duckdb_indexes()`), each folder only when the table has any. A constraint shows its kind and columns, and DuckDB's text of it in the tooltip, such as `FOREIGN KEY (customer_id) REFERENCES shop.customers(id)`; an index shows its expressions and `UNIQUE`, and its `CREATE INDEX` in the tooltip. **Script as** on an index gives its `CREATE INDEX` as DuckDB keeps it, a `DROP INDEX` and a `SELECT` of its table.

**Attached Databases** lists the other databases attached to the DuckDB of the connection, when there are any: what a SQL document attached with `ATTACH`, and the other side of a document of Copy to Connection or Data Compare. Every SQL editor of the connection sees them until they are detached. Each shows its type (`duckdb`, `ducklake`, `sqlite`, `postgres`, ...) and whether it is read-only, the file of a DuckDB database in its tooltip (not the path of another type, which can hold a password), and below it its schemas, their tables and views, and their columns as DuckDB keeps them (`duckdb_databases()`, `duckdb_tables()`, `duckdb_views()`, `duckdb_columns()`; no view is bound). A run of `ATTACH` or `DETACH` refreshes the tree; a document that closes detaches its side without a refresh, so **Refresh** removes it from the list. On a table or view of it: Select Top 1000 Rows, Export and Copy Name, which name the attached database; the views of an attached database are asked about as those of the connection, also when the connection's database is in memory. No scripts, renames or drops: their statements would name the connection's database.

The ids of the nodes come from the names of the objects, because DuckDB's object ids change each time the database opens.

## The SQL editor

A SQL document bound to the connection runs on two connections of its database (`src/sql/plain-session.ts`): no setup runs, nothing is attached but the other side of a document of Copy to Connection or Data Compare, and the explorer stays connected while the document writes. Its mode is the connection's: read-only when `readOnly` is set, else writable; **Toggle Read-only Session** does not switch it, Edit Connection does. A run never asks for a commit message, since there is no DuckLake to keep it.

What a statement changes in the database, every document and the explorer share: a table, an `ATTACH`, a `DETACH`, a secret and a global setting (`SET threads`, `SET memory_limit`). What stays with the document: its temporary tables, `USE` and the `search_path`, and its open transaction.

Completion knows the database under its catalog name (the file stem, or `memory`), and the columns of its views, which DuckDB keeps. It offers none of what a DuckLake adds: no `ducklake_*` calls, no `AT (VERSION => ...)`, no snapshots and no `SET PARTITIONED BY` or `SET SORTED BY`.

When DuckDB invalidates the database after a fatal error, the session ends and the database closes, with the sessions of the other documents; a connected explorer connects again, and the next run opens a new session. A database in memory loses what it held.

## Rows, statistics, export and files

Select Top 1000 Rows, Column Statistics, Summarize, Export, Script as INSERT with Data, Preview File, Inspect Parquet File and the import of a file each take a connection of the database for their read (`src/data/plain-relation.ts`), and give it back after it: nothing is attached and nothing is copied. The grid title names no snapshot. A read that runs too long or that you cancel interrupts only its own connection. Show Changes needs a DuckLake.

A view or a macro of a file runs the SQL that the file keeps, with your rights on this machine. Before aantje resolves one, it asks once whether you trust the database, as it asks for a lake ([Security](security.md)); the question names the file. It then reads the views and macros that the view reaches from `duckdb_views()` and `duckdb_functions()` and refuses one that calls a function whose SQL is assembled while it runs (`query`, `query_table` and the like). A database in memory holds only what your own SQL made, so its views run without the question; the check of what they call stays.

The import loads a file of the **Files** folder into a table of the database, so the table is there for every document at once.

Copilot and Claude Code load files with the skill `load-files` (the MCP prompt `load_files` in Claude Code): the assistant looks at the files, proposes a table and hands `CREATE TABLE ... AS FROM read_csv(...)` to you to run ([Loading files into a table](mcp.md#loading-files-into-a-table)).

## Scripts, reports and notebooks

- **Script as.** CREATE and Copy DDL take the DDL that DuckDB keeps of a table, with its keys, checks and indexes, and add its comments. ALTER offers what DuckDB can change: columns and struct fields, a column type to one that its values cast to, the name and the comment; no partitioning, sort order or options of DuckLake. SELECT on the connection lists the schemas, tables, views and macros under the database's own name.
- **Generate Scripts** writes the tables with the DDL that DuckDB keeps, then the views and macros in an order that works; its header names no snapshot.
- **Show Details** shows the tables, views and macros with DuckDB's estimate of the rows, their comments and their dependencies; the columns of data files, inlined rows, layout and snapshots, and the actions Statistics, Schema History and maintenance, are left out.
- **Dependencies**, **Rename** and **Edit Comment** work as on a lake, without a snapshot.
- **Database Dashboard** in the Reports submenu of the connection shows the file and its free blocks, the write-ahead log, the memory of the DuckDB, the tables and objects of the database, and how DuckDB stores a table that you click ([Database Dashboard](database-dashboard.md)).
- **Schema Compare** compares the tables and schemas of the database with those of a lake or of another database, without a snapshot and without partitioning and sort order. Script as Update for the database as the target changes a column to any type; one for a lake as the target follows the rules of DuckLake and keeps the lake's partitioning and sort order ([Schema Compare](compare.md#starting)).
- **Copy to Connection** and **Data Compare** work between the database and a lake, and between two DuckDB databases. Each runs in the session of the database, which attaches the other side for as long as it needs it ([DDL generation](ddl.md#with-a-duckdb-database-without-ducklake), [Data Compare](compare.md#data-compare-with-a-duckdb-database-without-ducklake)).
- **Search Data** searches the tables on connections of the database, several at a time, with the same view guard as Select Top 1000 Rows. It does not ask about the size first: the tables have no data files on a storage.
- **Templates.** Use refuses a built-in template that needs a DuckLake (time travel, snapshots, maintenance, commit messages, partitioning) on this connection; the others run as they are.
- **Performance tips** of the query profile are the general ones (cache, spill); the tips about data files need a DuckLake.
- **Create Notebook** writes a notebook that opens the database file read-only with DuckDB (`duckdb.connect(path, read_only=True)`) and queries the table into a pandas or a Polars DataFrame. While a writable connection is connected, aantje holds the file and the notebook cannot open it: disconnect, or make the connection read-only. A database in memory has no file for a notebook. On a file or folder of the connection's folders, **Create Notebook > Load into DuckDB Database...** writes a notebook that opens the database file writable and creates a table from it; Load into DuckLake is not offered there ([Notebooks](notebooks.md#a-file-or-folder-of-the-files-folder)).
- **Save Database As...** on the connection copies the open database into a new DuckDB file with `COPY FROM DATABASE`: schemas, tables with their rows, views, macros, sequences, types, indexes and comments. It is how a database in memory keeps what it holds; a read-only database gives a writable copy. Afterwards it offers **Add as Connection**, with the local folders of the connection.

## What is not there

Snapshots, time travel, the data files and their statistics, the maintenance scripts, the reports of the lake (Storage, Growth, Activity, Schema History, Maintenance Advisor, Health check, Catalog Dashboard; the Database Dashboard takes its place), Sync to Iceberg and the optional modules. Their menu entries are hidden; a command from the palette answers `NOT_A_DUCKLAKE`.
