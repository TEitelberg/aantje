---
name: load-files
description: Load CSV, Parquet or JSON files into a table of a DuckDB database with the tools of aantje's MCP server in VS Code - look at the files first, propose a table with names and types, and hand CREATE TABLE ... AS FROM read_csv, read_parquet or read_json to the user, who runs it in aantje's SQL editor. Use it when the user wants to load, import or keep files as a table, or asks which columns a file has.
---

# Load files into a DuckDB database with aantje

aantje is a VS Code extension for DuckLake and DuckDB. Its MCP server, `aantje`, reads the connections that the user has connected in aantje's explorer; it changes nothing by itself. Loading files is one statement that the user runs: DuckDB reads the files where they are and writes the table.

## Steps

1. **Connection.** Call `list_connections`. A connection of the kind `plain` is a DuckDB database without DuckLake, a file or one in memory; `folders` are the folders of its Files folder, where its files usually are. It must be connected in the explorer. Ask the user when more than one could be meant, and which files when the request does not name them.
2. **Paths.** Use absolute paths, a glob (`/data/orders/*.csv`), a list (`['a.csv', 'b.csv']`) or a URL (`s3://`, `az://`, `https://`) that the storage of the connection covers. A relative path does not resolve against the workspace.
3. **Look first.** While the user allows rows (`aantje.mcp.maxRows` above 0), `sample_rows` reads what DuckDB finds in a file:
   - CSV: `SELECT Delimiter, HasHeader, Columns, DateFormat, Prompt FROM sniff_csv('/path/file.csv')`; `Prompt` is the `read_csv` call with every option that DuckDB detected.
   - Any file: `SELECT column_name, column_type FROM (DESCRIBE FROM read_csv('/path/file.csv'))`, likewise with `read_parquet` or `read_json`.
   - Parquet: `SELECT name, type FROM parquet_schema('/path/file.parquet')`.
   - A few rows: `SELECT * FROM read_csv('/path/file.csv') LIMIT 5`.
   - Without rows: while `aantje.mcp.maxRows` is 0 the tools run nothing on such a connection. Read the first lines of a local file with your own tools when you have them, or hand `FROM sniff_csv('...')` to the user with `run_in_editor`, so that the user sees the columns, and ask.
4. **Propose.** A table in a schema of the database, named after the file in lower case with underscores; the column names of the file, renamed with `SELECT a AS b` only where they need quotes; DuckDB's types, with corrections that the look showed: codes with leading zeros as `VARCHAR`, dates in a format of their own with `dateformat`. Ask before the name or the schema is decided, and whether an existing table is replaced or gets more rows.
5. **The statement.** Write it with the options that the look found, for example:
   - `CREATE TABLE sales.orders AS FROM read_csv('/data/orders.csv', delim = ';', header = true, dateformat = '%d.%m.%Y', types = {'zip': 'VARCHAR'});`
   - many files with the same columns: `FROM read_parquet('/data/orders/*/*.parquet', hive_partitioning = true)`; with columns that differ: `union_by_name = true`; the file of each row: `filename = true`.
   - JSON lines: `read_json('/data/events.jsonl', format = 'newline_delimited')`.
   - more rows for an existing table: `INSERT INTO sales.orders BY NAME FROM read_csv('...')`, after `describe_object` of the table; replace it only when the user says so (`CREATE OR REPLACE TABLE`).
   - a file that is to stay a file, read anew by every query: `CREATE VIEW sales.orders_file AS FROM read_parquet('...')`.
   - offer `COMMENT ON TABLE` and `COMMENT ON COLUMN` for what the columns mean.
6. **Hand it over.** `run_in_editor` opens the statement in a new SQL editor of aantje and runs it once the user says yes; `open_sql` only opens it. Never claim that a table exists unless a tool said so.
7. **Check.** After the run, `describe_object` shows the new table with its columns and types, and `sample_rows` with `SELECT count(*) FROM sales.orders` its rows while rows are allowed. The explorer shows the table at once.

## Limits

- A read-only connection cannot write: say so; the user can make it writable in Edit Connection. A database in memory keeps the table until it disconnects: **Save Database As...** on the connection copies it into a file.
- Excel files need DuckDB's `excel` extension (`INSTALL excel; LOAD excel;`, then `read_xlsx`), which the user installs; aantje installs no extension by itself.
- On a DuckLake (the other kinds) the same statement in a writable SQL editor writes the table into the lake as a snapshot with Parquet files on its storage; the table is `schema.table` of the catalog `lake`.
- When a choice is due, offer the options with your tool for multiple-choice questions, `AskUserQuestion` in Claude Code and `askQuestions` in Copilot, rather than asking in prose.
