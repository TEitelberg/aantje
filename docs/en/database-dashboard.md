# Database Dashboard

**Database Dashboard** (`aantje.showDatabaseDashboard`) opens a panel about a [DuckDB database without DuckLake](plain-duckdb.md): how large its file is and how much of it is free, what the write-ahead log holds, how much memory its DuckDB uses, which tables it has and how DuckDB stores one of them. It is a report on the [report shell](reports.md) with **Refresh** and **Open as Markdown**, the counterpart of the [Catalog Dashboard](catalog-dashboard.md) of a lake.

## Opening the report

- **Where.** The **Reports** submenu of an open connection of the kind `plain`. The command needs a node, so it is hidden from the Command Palette.
- **One panel per connection**, titled `Database Dashboard · <connection>`, as are the page and the Markdown document. The command again reveals it with fresh data.
- **The connection.** The report reads on a connection of the DuckDB that the explorer and the SQL editors of the connection share. A closed connection gives `Connect to a catalog first to show its database dashboard.`

## What it reads

DuckDB's own functions only (`src/plain/figures.ts`): no view is bound, no row of a table is read, nothing is changed.

| Figure                | From                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database, free blocks | `pragma_database_size()`: the blocks of the file and their size, the used and the free ones. A database in memory has no file.                                                                                                |
| Write-ahead log       | The size of the `.wal` file next to the database, as the file system shows it.                                                                                                                                                |
| Memory                | `duckdb_memory()`: what the whole DuckDB of the connection holds, the databases attached to it included, and `memory_limit`.                                                                                                  |
| Tables                | `duckdb_tables()`: rows (DuckDB's estimate), columns, indexes, primary key and comment of each table, largest first.                                                                                                          |
| Views, macros, ...    | `duckdb_views()`, `duckdb_functions()` (each macro name once, whatever its overloads), `duckdb_indexes()`, `duckdb_constraints()` (without NOT NULL), `duckdb_sequences()`.                                                   |
| Storage of a table    | `pragma_storage_info()` of the table that was clicked: per column, type and compression the segments, their rows and blocks, and whether a segment has updates that are not checkpointed. The validity segments are left out. |

DuckDB tells no size per table; the segments of one table show where its blocks go.

## The tables on the page

**Tables** lists the tables, 50 to a page with a **Filter** box that finds a table by its name and its comment (`pagedTable` of `src/shell/paged-table.ts`). The name of a table is a link: a click reads the dashboard again with **Storage of** that table below the list. The page names an action and the index of a table, never SQL (`planDatabaseAction` in `src/database-dashboard/actions.ts`). The filter box and the page stay for a hidden panel and a Refresh.

## Findings

| Finding                | When                                                                    | Action                     |
| ---------------------- | ----------------------------------------------------------------------- | -------------------------- |
| Free blocks (info)     | At least 25 % of the file and at least 16 MiB are free blocks (`FREE`). | none                       |
| Write-ahead log (info) | The `.wal` file of a writable database is not empty.                    | **Open CHECKPOINT Script** |

DuckDB reuses free blocks for new data, and the file does not shrink by itself; **Save Database As...** on the connection writes a copy without them. DuckDB moves the write-ahead log into the file at a checkpoint: by itself when the log grows past `checkpoint_threshold` and when the database closes. **Open CHECKPOINT Script** opens `CHECKPOINT;` in a SQL editor of the connection; it runs nothing.

## Module

`src/database-dashboard/`: `model.ts` (data, thresholds, findings, cards, notes, the CHECKPOINT script), `read.ts`, `actions.ts`, `protocol.ts`, `kind.ts`, `markdown.ts`, `page.ts`, `commands.vscode.ts`. The figures come from `figures` of the reader of the database (`src/plain/figures.ts`, types in `src/catalog/figures.ts`).
