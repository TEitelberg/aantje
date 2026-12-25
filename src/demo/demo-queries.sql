-- The Oog Shop: a DuckDB database without DuckLake, and a folder of files next to it.
-- Ctrl+Enter runs the statement under the cursor, F5 the selection or the whole document. Add DuckDB Demo Connection offers
-- Reset, which builds the database again.

-- 1. The schema gold holds a star schema and its reports.
FROM gold.v_sales_by_category_month ORDER BY year, month, net_amount DESC;

FROM gold.v_store_scorecard ORDER BY sales_rank;

-- 2. A table macro takes its arguments like a table function, a scalar macro like a function.
FROM gold.top_products(10);

SELECT product_name, price, cost, gold.margin(price, cost) AS margin_pct
FROM gold.dim_product
ORDER BY margin_pct DESC
LIMIT 10;

-- 3. Nested types: a STRUCT, a list and a MAP.
SELECT customer_id, first_name, address.city, address.country FROM shop.customers LIMIT 10;

SELECT name, category, tags FROM shop.products WHERE list_contains(tags, 'vegan');

SELECT attributes['channel'] AS channel, count(*) AS orders FROM shop.orders GROUP BY ALL ORDER BY orders DESC;

-- 4. Files are read where they lie, without loading them: Parquet in Hive partitions, CSV, JSON lines, gzip.
SELECT order_month, count(*) AS orders
FROM read_parquet('FILES_FOLDER/orders/*/*.parquet', hive_partitioning = true)
GROUP BY ALL
ORDER BY order_month;

FROM 'FILES_FOLDER/customers.csv' LIMIT 10;

FROM 'FILES_FOLDER/products.jsonl' LIMIT 10;

SELECT reason, count(*) AS lines FROM 'FILES_FOLDER/returns.csv.gz' GROUP BY ALL ORDER BY lines DESC;

-- 5. A file joins a table of the database.
SELECT c.segment, count(*) AS returned_lines
FROM 'FILES_FOLDER/returns.csv.gz' r
JOIN shop.orders o USING (order_id)
JOIN shop.customers c USING (customer_id)
GROUP BY ALL;

-- 6. Load a file into a table. The explorer and every other SQL document of the connection see it at once;
-- Refresh on the schema shows it in the tree.
CREATE OR REPLACE TABLE main.returns_by_reason AS
SELECT reason, count(*) AS lines, sum(quantity) AS units
FROM 'FILES_FOLDER/returns.csv.gz'
GROUP BY ALL;

FROM main.returns_by_reason ORDER BY lines DESC;
