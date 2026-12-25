-- The Oog Shop as a DuckLake: the lake of the DuckLake demo connection of aantje (#547). The build runs the script of the
-- DuckDB demo (oog-shop.sql) in memory first, then this one on the new lake, attached as lake: it takes the rows from the
-- shop in memory in steps, each step a snapshot with a commit message, so that the lake has a history to look at.
-- DuckLake has no user-defined types, sequences, keys, CHECK constraints or indexes: the tables keep NOT NULL and the
-- defaults. The build puts the views, the macros and the comments of the schema gold of the shop in memory into the step
-- that builds the star schema (src/demo/build.ts).

USE lake;

BEGIN;
CREATE SCHEMA shop;
CREATE SCHEMA gold;

CREATE TABLE shop.suppliers (
  supplier_id INTEGER NOT NULL,
  name VARCHAR NOT NULL,
  country VARCHAR NOT NULL
);

CREATE TABLE shop.stores (
  store_id INTEGER NOT NULL,
  name VARCHAR NOT NULL,
  store_type VARCHAR NOT NULL,
  region VARCHAR,
  country VARCHAR NOT NULL,
  opened DATE NOT NULL
);

CREATE TABLE shop.customers (
  customer_id INTEGER NOT NULL,
  first_name VARCHAR NOT NULL,
  last_name VARCHAR NOT NULL,
  email VARCHAR NOT NULL,
  segment VARCHAR NOT NULL,
  address STRUCT(street VARCHAR, postal_code VARCHAR, city VARCHAR, country VARCHAR),
  signed_up DATE NOT NULL
);

CREATE TABLE shop.products (
  product_id INTEGER NOT NULL,
  name VARCHAR NOT NULL,
  category VARCHAR NOT NULL,
  supplier_id INTEGER NOT NULL,
  price DECIMAL(10, 2) NOT NULL,
  cost DECIMAL(10, 2) NOT NULL,
  tags VARCHAR[]
);

CREATE TABLE shop.orders (
  order_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL,
  store_id INTEGER NOT NULL,
  order_date DATE NOT NULL,
  status VARCHAR NOT NULL,
  attributes MAP(VARCHAR, VARCHAR)
);

CREATE TABLE shop.order_items (
  order_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price DECIMAL(10, 2) NOT NULL,
  discount_pct DECIMAL(4, 1) NOT NULL DEFAULT 0
);

CREATE TABLE shop.payments (
  payment_id INTEGER NOT NULL,
  order_id INTEGER NOT NULL,
  method VARCHAR NOT NULL,
  amount DECIMAL(12, 2) NOT NULL,
  paid_at TIMESTAMP NOT NULL
);

CREATE TABLE shop.returns (
  return_id INTEGER NOT NULL,
  order_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  reason VARCHAR NOT NULL,
  returned_on DATE NOT NULL
);

-- The data files of the orders lie in a folder per month; the order lines are written sorted by product.
ALTER TABLE shop.orders SET PARTITIONED BY (year(order_date), month(order_date));
ALTER TABLE shop.order_items SET SORTED BY (product_id);

COMMENT ON TABLE shop.customers IS 'The customers of the shop, one row each; the address is a STRUCT.';
COMMENT ON COLUMN shop.customers.segment IS 'consumer, regular or business';
COMMENT ON TABLE shop.products IS 'The products, with their supplier and a list of tags.';
COMMENT ON COLUMN shop.products.cost IS 'The purchase price; price minus cost is the margin.';
COMMENT ON TABLE shop.orders IS 'One row per order, partitioned by month; attributes is a MAP of the channel and the coupon.';
COMMENT ON COLUMN shop.orders.status IS 'placed, paid, shipped, delivered, cancelled or returned';
COMMENT ON TABLE shop.order_items IS 'The lines of the orders, sorted by product.';
COMMENT ON TABLE shop.returns IS 'The lines that came back.';
CALL lake.set_commit_message('Oog Shop', 'Create the schemas and the tables of the shop');
COMMIT;

BEGIN;
INSERT INTO shop.suppliers FROM memory.shop.suppliers;
INSERT INTO shop.stores FROM memory.shop.stores;
INSERT INTO shop.customers FROM memory.shop.customers;
INSERT INTO shop.products FROM memory.shop.products;
CALL lake.set_commit_message('Oog Shop', 'Load the suppliers, stores, customers and products');
COMMIT;

-- The orders of 2025, one quarter per snapshot.
BEGIN;
INSERT INTO shop.orders FROM memory.shop.orders WHERE quarter(order_date) = 1;
INSERT INTO shop.order_items SELECT i.* FROM memory.shop.order_items i JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 1;
INSERT INTO shop.payments SELECT p.* FROM memory.shop.payments p JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 1;
CALL lake.set_commit_message('Oog Shop', 'Load the orders of Q1 2025');
COMMIT;

BEGIN;
INSERT INTO shop.orders FROM memory.shop.orders WHERE quarter(order_date) = 2;
INSERT INTO shop.order_items SELECT i.* FROM memory.shop.order_items i JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 2;
INSERT INTO shop.payments SELECT p.* FROM memory.shop.payments p JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 2;
CALL lake.set_commit_message('Oog Shop', 'Load the orders of Q2 2025');
COMMIT;

BEGIN;
INSERT INTO shop.orders FROM memory.shop.orders WHERE quarter(order_date) = 3;
INSERT INTO shop.order_items SELECT i.* FROM memory.shop.order_items i JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 3;
INSERT INTO shop.payments SELECT p.* FROM memory.shop.payments p JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 3;
CALL lake.set_commit_message('Oog Shop', 'Load the orders of Q3 2025');
COMMIT;

BEGIN;
INSERT INTO shop.orders FROM memory.shop.orders WHERE quarter(order_date) = 4;
INSERT INTO shop.order_items SELECT i.* FROM memory.shop.order_items i JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 4;
INSERT INTO shop.payments SELECT p.* FROM memory.shop.payments p JOIN memory.shop.orders o USING (order_id) WHERE quarter(o.order_date) = 4;
CALL lake.set_commit_message('Oog Shop', 'Load the orders of Q4 2025');
COMMIT;

BEGIN;
INSERT INTO shop.returns FROM memory.shop.returns;
CALL lake.set_commit_message('Oog Shop', 'Load the returns of 2025');
COMMIT;

-- The star schema of the reports, as the shop in memory holds it; the fact table is written sorted by day.
BEGIN;
CREATE TABLE gold.dim_date AS FROM memory.gold.dim_date;
CREATE TABLE gold.dim_customer AS FROM memory.gold.dim_customer;
CREATE TABLE gold.dim_product AS FROM memory.gold.dim_product;
CREATE TABLE gold.dim_store AS FROM memory.gold.dim_store;
CREATE TABLE gold.fact_sales AS FROM memory.gold.fact_sales WITH NO DATA;
ALTER TABLE gold.fact_sales SET SORTED BY (date_key);
INSERT INTO gold.fact_sales FROM memory.gold.fact_sales;
CREATE TABLE gold.fact_return AS FROM memory.gold.fact_return;
GOLD_VIEWS
CALL lake.set_commit_message('Reporting', 'Build the star schema of the reports');
COMMIT;

-- Changes after the reports were built: an update, a delete and a new column.
BEGIN;
UPDATE shop.products SET price = round(price * 1.08, 2) WHERE name LIKE '%Gouda';
CALL lake.set_commit_message('Pricing', 'Raise the prices of the Gouda by 8 percent');
COMMIT;

BEGIN;
DELETE FROM shop.order_items WHERE order_id IN (SELECT order_id FROM shop.orders WHERE status = 'cancelled');
DELETE FROM shop.orders WHERE status = 'cancelled';
CALL lake.set_commit_message('Oog Shop', 'Remove the cancelled orders');
COMMIT;

BEGIN;
ALTER TABLE shop.customers ADD COLUMN loyalty_points INTEGER DEFAULT 0;
UPDATE shop.customers SET loyalty_points = points.total
FROM (
  SELECT o.customer_id, floor(sum(p.amount))::INTEGER AS total
  FROM shop.payments p JOIN shop.orders o USING (order_id)
  GROUP BY o.customer_id
) points
WHERE points.customer_id = shop.customers.customer_id;
COMMENT ON COLUMN shop.customers.loyalty_points IS 'One point per euro paid; the column came in a later snapshot.';
CALL lake.set_commit_message('Loyalty', 'Add the loyalty points of the customers');
COMMIT;
