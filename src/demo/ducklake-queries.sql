-- The Oog Shop as a DuckLake: its catalog is a DuckDB file, its data files lie next to it in Parquet.
-- Ctrl+Enter runs the statement under the cursor, F5 the selection or the whole document. The connection is read-only,
-- so the explorer and this document read the lake at the same time. Add DuckLake Demo Connection offers Reset, which
-- builds the lake again.

-- 1. Every change of the lake is a snapshot, with its author and its commit message. The explorer lists them in
-- Snapshots; choose one there to see the lake as it was.
SELECT snapshot_id, author, commit_message, changes FROM ducklake_snapshots('lake') ORDER BY snapshot_id;

-- 2. Time travel: a table AT a snapshot. The prices of the Gouda before and after they were raised.
SET VARIABLE price_raise = (SELECT snapshot_id FROM ducklake_snapshots('lake') WHERE commit_message LIKE 'Raise the prices%');

SELECT p.name, b.price AS price_before, p.price AS price_now
FROM shop.products p
JOIN shop.products b AT (VERSION => getvariable('price_raise') - 1) USING (product_id)
WHERE p.name LIKE '%Gouda'
ORDER BY p.name;

-- 3. What a snapshot changed, row by row: the update as the row before and after.
SELECT change_type, product_id, name, price
FROM ducklake_table_changes('lake', 'shop', 'products', getvariable('price_raise'), getvariable('price_raise'))
ORDER BY product_id, change_type DESC;

-- 4. A delete: the cancelled orders are gone now, and still there one snapshot before.
SET VARIABLE removal = (SELECT snapshot_id FROM ducklake_snapshots('lake') WHERE commit_message = 'Remove the cancelled orders');

SELECT
  (SELECT count(*) FROM shop.orders b AT (VERSION => getvariable('removal') - 1) WHERE status = 'cancelled') AS cancelled_before,
  (SELECT count(*) FROM shop.orders WHERE status = 'cancelled') AS cancelled_now;

-- 5. The schema changes too: loyalty_points came in the last snapshot, the table before it has no such column.
SELECT customer_id, first_name, last_name, loyalty_points FROM shop.customers ORDER BY loyalty_points DESC LIMIT 10;

SELECT column_name FROM (DESCRIBE FROM shop.customers b AT (VERSION => getvariable('removal')));

-- 6. The data files: the orders lie in a folder per month (the folder Files of the connection shows them), the delete
-- left delete files next to them. A filter on the month reads the files of that month only.
SELECT data_file, data_file_size_bytes, delete_file FROM ducklake_list_files('lake', 'orders', schema => 'shop');

SELECT status, count(*) AS orders
FROM shop.orders
WHERE order_date >= DATE '2025-06-01' AND order_date < DATE '2025-07-01'
GROUP BY ALL
ORDER BY orders DESC;

-- 7. The schema gold holds the star schema of the reports, with views and macros.
FROM gold.v_sales_by_category_month ORDER BY year, month, net_amount DESC;

FROM gold.top_products(10);

-- 8. A change of your own: switch this document to read-write first (Toggle Read-only Session in its title). While it
-- writes, the explorer lets go of the lake, which has one writer; Connect brings it back. The change becomes a snapshot
-- with your commit message.
BEGIN;
INSERT INTO shop.stores VALUES (13, 'Oog Eindhoven', 'city', 'Noord-Brabant', 'NL', DATE '2026-01-15');
CALL lake.set_commit_message('me', 'Open the store in Eindhoven');
COMMIT;

SELECT snapshot_id, author, commit_message FROM ducklake_snapshots('lake') ORDER BY snapshot_id DESC LIMIT 3;
