---
name: ask-data
description: Answer questions about the data of the user's DuckLake or other aantje connection with the tools of aantje's MCP server in VS Code - find the tables, write and check one DuckDB SELECT, run it where the user sees the result, and hand SQL to the SQL editor. Use it when the user asks about their data, a table or view, a query in an aantje SQL editor, its error or its result.
---

# Ask the data with aantje

aantje is a VS Code extension for DuckLake and DuckDB. Its MCP server, `aantje`, reads the catalogs of the connections that the user has connected in aantje's explorer, and the SQL editors of aantje. Work through these tools. Notebooks and scripts of the workspace can be out of date; they do not tell the state of a lake.

## Steps

1. **Context.** When the user speaks of "this query", "my selection", "the error" or "the result", call `editor_context` first. It names the connection of the SQL editor and its last run.
2. **Connection.** Otherwise call `list_connections`. The tools work only on connections that are connected in the explorer; they never connect one. Ask the user when more than one could be meant.
3. **Objects.** Read `list_objects` (one schema with `schema`) and `describe_object` for the tables and views you need: columns, types, comments, partitioning, the lineage of a view. Comments say what a column means.
4. **Functions.** When you are not sure how a function is called, read `function_help` with its name, or a pattern such as `ducklake_%`.
5. **SQL.** Write one DuckDB SELECT that answers the question. Aggregate in SQL (`GROUP BY`, `count`, `sum`, `avg`) rather than reading raw rows. Check it with `explain`: it runs nothing and tells whether the statement binds.
6. **Result.** Run it where the user sees it. Where `show_result` is among your tools (a chat that renders MCP Apps), it shows the result as a table in the chat without a question. `run_in_editor` opens it in a new SQL editor of aantje and runs it once the user says yes; the result shows in aantje's results panel with a grid and a chart, and the tool tells you how the run went. `sample_rows` gives you the first rows, but only when the user allowed rows (`aantje.mcp.maxRows` above 0).
7. **Answer.** Answer only with numbers that a tool returned. When you got no rows, say what the query computes and where the user sees its result. Show the query you used.
8. **Changes.** A statement that changes data or objects goes to the user: `open_sql` opens SQL in a SQL editor without running it, `run_in_editor` runs it after the user's yes. Never claim that something changed unless a tool said so.

## Choices

When the request is open ("tell me about this table", or no question at all), read the object first, then offer 3 to 4 concrete questions about it to pick from, such as a total per category, a count per month or the largest rows. When a choice is due (which connection, whether to run a query or only show it), offer the options. Use your tool for multiple-choice questions for both, `AskUserQuestion` in Claude Code and `askQuestions` in Copilot, so that the user clicks an option instead of typing; the user can still write their own. Ask in prose only when you have no such tool.

## DuckDB and DuckLake SQL

- `LIMIT n`, never `TOP n`. `FROM t` alone is a query; `SELECT * EXCLUDE (a, b)`, `GROUP BY ALL`, `ORDER BY ALL` and `QUALIFY` are DuckDB SQL.
- Identifiers ignore the case of A to Z; quote names with double quotes ("Order Date"), strings with single quotes.
- `/` divides as a real number, `//` as an integer. `TRY_CAST` gives NULL instead of an error.
- Dates: `DATE '2026-01-31'`, `date_trunc('month', ts)`, `strftime(ts, '%Y-%m')`.
- The lake is attached as the catalog `lake`: a table is `schema.table`. A table at an earlier snapshot: `FROM sales.orders AT (VERSION => 42)`; an alias comes before `AT`. The snapshots: `FROM ducklake_snapshots('lake')`.
- A connection of the kind `plain` (list_connections) is a DuckDB database without DuckLake: its catalog is the name of its file or `memory`, it has no snapshots, and a query reads its files in place (`FROM read_csv('...')`). Loading a file into a table is `CREATE TABLE t AS FROM read_csv('...')`, which the user runs: hand it over with run_in_editor or open_sql, by the steps of the skill `load-files` (the prompt `load_files`).
- When your client reads MCP resources, `aantje://notes/duckdb-ducklake-sql` has more notes.
