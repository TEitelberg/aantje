# Search Data

**Search Data...** (`aantje.searchData`) finds a value in the data of the tables of a lake, a schema or one table: a customer number, a mail address or an order id whose table you do not know. It reads the tables at the snapshot the tree shows, one query per table in the read-only engine of [Data access](data-access.md), and fills a panel on the [report shell](reports.md) while it runs. [Search Catalog...](snapshot-search-status.md) finds names of tables, views and columns; Search Data looks into the rows.

## Starting a search

- **Where.** The context menu of a connected connection, a schema, its Tables folder and a table (group `2_query`, after **New Query**). The command needs a node, so it is hidden from the Command Palette. A closed connection gives `Connect to a catalog first to search its data.`
- **The questions**, three steps whose title names the scope and the number and size of its tables from the catalog (`Search Data in "Lake": 12 tables, 3.4 GB of data files (1/3)`):
  1. **The text.** It must not be empty; it is searched as typed.
  2. **Match:** **Contains** (the default: the value holds the text), **Whole value** (the value is the text) or **Regular expression** (DuckDB's `regexp_matches` finds the pattern in the value; anchor it with `^` and `$` for the whole value). DuckDB compiles the pattern before any table is read, so a mistake in it stops the search with DuckDB's words.
  3. **Options**, none picked by default: **Case sensitive** (otherwise case is ignored, through DuckDB's `lower`), **Also numbers, dates and UUIDs** (every plain column by its text, as DuckDB casts it to `VARCHAR`) and **Also nested values** (structs, lists and maps by their JSON text, `to_json`). Text columns (`VARCHAR` and `JSON`) are always searched.
- **The cost.** A search reads the chosen columns of every data file of the tables it searches: time, and egress on a cloud storage. Above `aantje.searchData.confirmAboveGb` (10 GB of data files in the catalog by default; `0` asks before every search that reads data files) a modal question names the number of tables and their size first. Rows inlined in the catalog are searched too; DuckDB reads them with the data files.
- **One panel per connection and scope**, titled `Search Data · Lake`, `Search Data: shop · Lake` or `Search Data: shop.orders · Lake`. A new search on the same scope replaces the one that runs there; **Refresh** searches again with the same text and options, at the snapshot the tree shows then (and asks about the cost again above the limit).

## How a table is searched

The search opens one private in-memory DuckDB with the lake attached `READ_ONLY` at the snapshot the tree shows (`SNAPSHOT_VERSION`), its configuration locked, as every read does. Three tables are searched at the same time (`TABLES_AT_ONCE` in `src/search-data/run.ts`), each on a connection of its own, and each in a transaction of its own:

1. `guardRelation`, the checks of every read: the files of the table must be at home, and the name must mean one relation ([Security](security.md#reading-data-tables-and-views)).
2. `DESCRIBE` of the table: the columns of the chosen kinds. A table without one is skipped and counted as without a column to search.
3. One query that counts, per column, the rows whose value matches and keeps up to three different values found (DuckDB's `approx_top_k`, the most frequent ones). Only the rows where some column matches are aggregated:

   ```sql
   SELECT count(*) FILTER (WHERE m0), approx_top_k(left(v0, 121), 3) FILTER (WHERE m0), ...
   FROM (SELECT *, contains(lower(v0), lower($1)) AS m0, ...
         FROM (SELECT CAST("email" AS VARCHAR) AS v0, ... FROM lake."shop"."customers"))
   WHERE m0 OR ...
   ```

The text is always bound as the parameter `$1`, never pasted into the SQL; on a Quack catalog, whose extension loses bound parameters, it is a session variable (`SET VARIABLE` with the text as a literal) that the query reads with `getvariable`. Names are quoted identifiers. DuckDB compares: `contains`, `=`, `lower` and `regexp_matches` are DuckDB's, aantje has no matcher of its own.

`aantje.queryTimeoutSeconds` limits the attach and each table (its checks and its query). A table that runs out of time is interrupted and listed as not searched; so is a table whose read fails (a missing file, a refused file on a foreign server), with the reason. The others go on. Views are left out: they read the tables that are searched anyway.

No index is built and no extension is installed: DuckDB's `fts` extension would need an index per table, which changes the lake.

## The panel

- The header: the heading, the connection, the match and the options, the number and size of the tables, the snapshot (`(pinned)` when the tree is pinned to it) and when the search started; **Cancel** while it runs, **Refresh** and **Open as Markdown**.
- **The progress line**, a status that a screen reader reads out: `Searching... 12 of 40 tables · 5 hits in 3 columns of 2 tables · 1 not searched · 4 without a column to search`, and `Done: 35 of 40 tables searched`, `Cancelled after` or `Failed after` when it ends. A search that fails as a whole (the lake does not open, the pattern is not valid) says why below it. **Cancel** stops the search; what it found so far stays.
- **The columns with hits**, as the tables end: table, the icons **Open** and **Show in Tree**, column, the number of rows that match, and up to three values found, each on one line without control characters and cut after 120 characters. 50 columns to a page with a **Filter** box over table, column and values (`pagedTable` of `src/shell/paged-table.ts`); the box and the page stay while the outcomes arrive and for a hidden panel.
- **Not searched**: the tables that ran out of time or failed, with the reason and **Show in Tree**.

| Icon             | What happens                                                                                                                                                                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Open**         | Opens a new SQL document of the connection with `SELECT * FROM "shop"."customers" WHERE contains(lower(CAST("email" AS VARCHAR)), lower('alice')) LIMIT $limit{1000};`, the condition of the search with the text as a literal, and `AT (VERSION => n)` when the tree was pinned to the snapshot. Nothing runs. |
| **Show in Tree** | Selects the table in the tree, at the snapshot the tree shows.                                                                                                                                                                                                                                                  |

## Open as Markdown

`searchMarkdown` (`src/search-data/markdown.ts`) writes the text searched for, the options, the snapshot, the progress line, the columns with hits and the tables not searched, at most 200 rows each (`… n more omitted (limit: 200).`). Names, values and the text are code; nothing of the lake renders as Markdown.

## Security

- The search reads only, in the read-only engine of every read, after the checks of a read for each table. The text is bound, never part of the SQL text; the statements are built by aantje from quoted names.
- The page uses the shared policy of the reports ([Reports](reports.md#the-shell)); text from the lake goes into it with `textContent`.
- A request of the page is `ready`, `refresh`, `markdown`, `cancel`, `open` with the index of a column with hits, or `revealTable` with a table id; the extension acts only on what its data lists (`planSearchAction` in `src/search-data/actions.ts`) and logs a warning for anything else.
- The values found are data of the lake; the text you searched for stays in the panel and in the document you open, and is not stored.

## Module

`src/search-data/`: `model.ts` (data, outcomes, texts), `sql.ts` (the kinds of columns, the conditions, the query of a table, the statement of Open), `read.ts` (the tables of the scope from the catalog), `run.ts` (the engine, its connections and the time limit of a table), `controller.ts` (one search per panel, the outcomes in batches), `actions.ts`, `protocol.ts`, `kind.ts`, `markdown.ts`, `page.ts`, `style.ts`, `ask.vscode.ts` (the three questions), `commands.vscode.ts` (the command, the cost question, Open and Show in Tree).

## Known limits

- The size in the question is that of the whole data files; the search reads only the chosen columns of them, so it reads less.
- The values found are the most frequent ones of a column as DuckDB's `approx_top_k` estimates them, not the first rows.
- A statement that DuckDB cannot interrupt (a read blocked in the network) keeps its connection busy; the tables left over are listed as not searched.
