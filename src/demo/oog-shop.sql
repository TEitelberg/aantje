-- The Oog Shop: the database of the demo connection of aantje (#512). It runs once on an empty DuckDB file; every
-- value comes from hash(), so that two builds hold the same rows. The schema shop holds the shop as it runs, the schema
-- gold the star schema of the reports, with the names of the gold layer of the Docker stack. The build writes the
-- folder files/ from it afterwards (src/demo/build.ts).

-- A number in [0, 1) and an element of a list, each the same for the same id and salt.
CREATE TEMP MACRO rnd(id, salt) AS (hash(id, salt) % 1000000) / 1000000.0;
CREATE TEMP MACRO pick(id, salt, items) AS items[1 + (hash(id, salt) % len(items))::INTEGER];

CREATE SCHEMA shop;
CREATE SCHEMA gold;

CREATE TYPE shop.order_status AS ENUM ('placed', 'paid', 'shipped', 'delivered', 'cancelled', 'returned');

CREATE TABLE shop.suppliers (
  supplier_id INTEGER PRIMARY KEY,
  name VARCHAR NOT NULL,
  country VARCHAR NOT NULL
);

CREATE TABLE shop.stores (
  store_id INTEGER PRIMARY KEY,
  name VARCHAR NOT NULL,
  store_type VARCHAR NOT NULL,
  region VARCHAR,
  country VARCHAR NOT NULL,
  opened DATE NOT NULL
);

CREATE TABLE shop.customers (
  customer_id INTEGER PRIMARY KEY,
  first_name VARCHAR NOT NULL,
  last_name VARCHAR NOT NULL,
  email VARCHAR NOT NULL UNIQUE,
  segment VARCHAR NOT NULL,
  address STRUCT(street VARCHAR, postal_code VARCHAR, city VARCHAR, country VARCHAR),
  signed_up DATE NOT NULL
);

CREATE TABLE shop.products (
  product_id INTEGER PRIMARY KEY,
  name VARCHAR NOT NULL,
  category VARCHAR NOT NULL,
  supplier_id INTEGER NOT NULL REFERENCES shop.suppliers (supplier_id),
  price DECIMAL(10, 2) NOT NULL,
  cost DECIMAL(10, 2) NOT NULL,
  tags VARCHAR[]
);

-- New orders take their number from the sequence; the generated ones end below its start.
CREATE SEQUENCE shop.order_number START 115001;

CREATE TABLE shop.orders (
  order_id INTEGER PRIMARY KEY DEFAULT nextval('shop.order_number'),
  customer_id INTEGER NOT NULL REFERENCES shop.customers (customer_id),
  store_id INTEGER NOT NULL REFERENCES shop.stores (store_id),
  order_date DATE NOT NULL,
  status shop.order_status NOT NULL,
  attributes MAP(VARCHAR, VARCHAR)
);

CREATE TABLE shop.order_items (
  order_id INTEGER NOT NULL REFERENCES shop.orders (order_id),
  line_no INTEGER NOT NULL,
  product_id INTEGER NOT NULL REFERENCES shop.products (product_id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price DECIMAL(10, 2) NOT NULL,
  discount_pct DECIMAL(4, 1) NOT NULL DEFAULT 0,
  PRIMARY KEY (order_id, line_no)
);

CREATE TABLE shop.payments (
  payment_id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES shop.orders (order_id),
  method VARCHAR NOT NULL,
  amount DECIMAL(12, 2) NOT NULL,
  paid_at TIMESTAMP NOT NULL
);

CREATE TABLE shop.returns (
  return_id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  product_id INTEGER NOT NULL REFERENCES shop.products (product_id),
  quantity INTEGER NOT NULL,
  reason VARCHAR NOT NULL,
  returned_on DATE NOT NULL,
  FOREIGN KEY (order_id, line_no) REFERENCES shop.order_items (order_id, line_no)
);

INSERT INTO shop.suppliers
SELECT
  i + 1,
  pick(i, 'supplier', ['Noord', 'Zuid', 'Delta', 'Polder', 'Duin', 'Haven', 'Molen', 'Tulp'])
    || ' ' || pick(i, 'trade', ['Foods', 'Trading', 'Goods', 'Supply', 'Farms']),
  pick(i, 'country', ['NL', 'BE', 'DE', 'FR', 'DK'])
FROM range(40) t(i);

INSERT INTO shop.stores VALUES
  (1, 'Oog Online', 'online', NULL, 'NL', DATE '2019-03-01'),
  (2, 'Oog Amsterdam', 'flagship', 'Noord-Holland', 'NL', DATE '2019-05-17'),
  (3, 'Oog Rotterdam', 'city', 'Zuid-Holland', 'NL', DATE '2020-02-03'),
  (4, 'Oog Utrecht', 'city', 'Utrecht', 'NL', DATE '2020-09-12'),
  (5, 'Oog Groningen', 'city', 'Groningen', 'NL', DATE '2021-04-01'),
  (6, 'Oog Antwerpen', 'city', 'Antwerpen', 'BE', DATE '2021-06-21'),
  (7, 'Oog Gent', 'outlet', 'Oost-Vlaanderen', 'BE', DATE '2022-03-14'),
  (8, 'Oog Köln', 'city', 'Nordrhein-Westfalen', 'DE', DATE '2022-08-29'),
  (9, 'Oog Düsseldorf', 'outlet', 'Nordrhein-Westfalen', 'DE', DATE '2023-01-09'),
  (10, 'Oog Hamburg', 'flagship', 'Hamburg', 'DE', DATE '2023-05-02'),
  (11, 'Oog Lille', 'city', 'Hauts-de-France', 'FR', DATE '2024-02-19'),
  (12, 'Oog København', 'city', 'Hovedstaden', 'DK', DATE '2024-10-07');

INSERT INTO shop.customers
SELECT
  i + 1,
  first_name,
  last_name,
  lower(replace(first_name || '.' || last_name, ' ', '')) || '.' || (i + 1) || '@example.com',
  CASE WHEN rnd(i, 'segment') < 0.6 THEN 'consumer' WHEN rnd(i, 'segment') < 0.9 THEN 'regular' ELSE 'business' END,
  {
    'street': pick(i, 'street', ['Kerkstraat', 'Dorpsstraat', 'Molenweg', 'Hoofdstraat', 'Stationsplein', 'Marktplatz'])
      || ' ' || (1 + hash(i, 'number') % 120),
    'postal_code': lpad((1000 + hash(i, 'postal') % 8999)::VARCHAR, 4, '0'),
    'city': place.city,
    'country': place.country
  },
  DATE '2019-03-01' + (hash(i, 'signed') % 2100)::INTEGER
FROM (
  SELECT
    i,
    pick(i, 'first', ['Anna', 'Ben', 'Clara', 'Daan', 'Emma', 'Finn', 'Greta', 'Hugo', 'Ida', 'Jonas', 'Karla', 'Lars',
      'Mila', 'Noah', 'Olga', 'Pieter', 'Rosa', 'Sem', 'Tess', 'Vera', 'Willem', 'Yara', 'Zoë']) AS first_name,
    pick(i, 'last', ['de Jong', 'Jansen', 'de Vries', 'Bakker', 'Visser', 'Smit', 'Meijer', 'Peeters', 'Maes', 'Müller',
      'Schmidt', 'Weber', 'Dubois', 'Martin', 'Nielsen', 'Hansen']) AS last_name,
    pick(i, 'place', [
      {'city': 'Amsterdam', 'country': 'NL'}, {'city': 'Rotterdam', 'country': 'NL'}, {'city': 'Utrecht', 'country': 'NL'},
      {'city': 'Groningen', 'country': 'NL'}, {'city': 'Eindhoven', 'country': 'NL'}, {'city': 'Antwerpen', 'country': 'BE'},
      {'city': 'Gent', 'country': 'BE'}, {'city': 'Köln', 'country': 'DE'}, {'city': 'Düsseldorf', 'country': 'DE'},
      {'city': 'Hamburg', 'country': 'DE'}, {'city': 'Lille', 'country': 'FR'}, {'city': 'København', 'country': 'DK'}
    ]) AS place
  FROM range(2000) t(i)
);

INSERT INTO shop.products
SELECT
  i + 1,
  pick(i, 'adjective', ['Classic', 'Organic', 'Fresh', 'Premium', 'Daily', 'Golden', 'Wild', 'Smooth']) || ' ' || kind.noun,
  kind.category,
  1 + (hash(i, 'supplier') % 40)::INTEGER,
  price,
  round(price * (0.35 + rnd(i, 'cost') * 0.35), 2),
  [tag FOR tag IN ['bio', 'new', 'vegan', 'local', 'fairtrade', 'bestseller', 'seasonal'] IF hash(i, tag) % 5 = 0]
FROM (
  SELECT
    i,
    pick(i, 'kind', [
      {'category': 'Coffee', 'noun': 'Espresso Beans'}, {'category': 'Coffee', 'noun': 'Filter Coffee'},
      {'category': 'Tea', 'noun': 'Green Tea'}, {'category': 'Tea', 'noun': 'Rooibos'},
      {'category': 'Bakery', 'noun': 'Sourdough'}, {'category': 'Bakery', 'noun': 'Stroopwafels'},
      {'category': 'Dairy', 'noun': 'Gouda'}, {'category': 'Dairy', 'noun': 'Yoghurt'},
      {'category': 'Snacks', 'noun': 'Bitterballen'}, {'category': 'Snacks', 'noun': 'Crisps'},
      {'category': 'Beverages', 'noun': 'Lemonade'}, {'category': 'Beverages', 'noun': 'Apple Juice'},
      {'category': 'Household', 'noun': 'Dish Soap'}, {'category': 'Household', 'noun': 'Candles'},
      {'category': 'Garden', 'noun': 'Tulip Bulbs'}, {'category': 'Garden', 'noun': 'Watering Can'}
    ]) AS kind,
    round(1.5 + rnd(i, 'price') * 38, 2)::DECIMAL(10, 2) AS price
  FROM range(400) t(i)
);

INSERT INTO shop.orders
SELECT
  100001 + i,
  1 + (hash(i, 'customer') % 2000)::INTEGER,
  CASE WHEN rnd(i, 'online') < 0.4 THEN 1 ELSE 2 + (hash(i, 'store') % 11)::INTEGER END,
  order_date,
  CASE
    WHEN rnd(i, 'status') < 0.03 THEN 'cancelled'
    WHEN rnd(i, 'status') < 0.06 THEN 'returned'
    WHEN order_date >= DATE '2025-12-28' THEN 'placed'
    WHEN order_date >= DATE '2025-12-22' THEN 'shipped'
    ELSE 'delivered'
  END,
  MAP {
    'channel': pick(i, 'channel', ['web', 'app', 'store', 'phone']),
    'coupon': CASE WHEN rnd(i, 'coupon') < 0.15 THEN 'WELCOME10' ELSE 'none' END
  }
FROM (SELECT i, DATE '2025-01-01' + (hash(i, 'day') % 365)::INTEGER AS order_date FROM range(15000) t(i));

INSERT INTO shop.order_items
SELECT
  o.order_id,
  line + 1,
  p.product_id,
  1 + (hash(o.order_id, line, 'quantity') % 4)::INTEGER,
  p.price,
  CASE WHEN rnd(o.order_id * 10 + line, 'discount') < 0.12 THEN 10 ELSE 0 END
FROM shop.orders o, range((1 + hash(o.order_id, 'lines') % 5)::BIGINT) r(line)
JOIN shop.products p ON p.product_id = 1 + (hash(o.order_id, line, 'product') % 400)::INTEGER
ORDER BY o.order_id, line;

INSERT INTO shop.payments
SELECT
  row_number() OVER (ORDER BY o.order_id)::INTEGER,
  o.order_id,
  CASE WHEN o.store_id = 1 THEN pick(o.order_id, 'online pay', ['card', 'ideal', 'paypal', 'invoice'])
    ELSE pick(o.order_id, 'store pay', ['card', 'cash']) END,
  sum(round(i.quantity * i.unit_price * (1 - i.discount_pct / 100), 2)),
  o.order_date + INTERVAL (8 + hash(o.order_id, 'hour') % 13) HOUR + INTERVAL (hash(o.order_id, 'minute') % 60) MINUTE
FROM shop.orders o JOIN shop.order_items i USING (order_id)
WHERE o.status <> 'cancelled'
GROUP BY o.order_id, o.store_id, o.order_date;

INSERT INTO shop.returns
SELECT
  row_number() OVER (ORDER BY i.order_id, i.line_no)::INTEGER,
  i.order_id,
  i.line_no,
  i.product_id,
  i.quantity,
  pick(i.order_id * 10 + i.line_no, 'reason', ['damaged', 'wrong item', 'not as described', 'no longer needed', 'late']),
  o.order_date + (3 + hash(i.order_id, 'back') % 25)::INTEGER
FROM shop.order_items i JOIN shop.orders o USING (order_id)
WHERE o.status = 'returned' AND (i.line_no = 1 OR rnd(i.order_id * 10 + i.line_no, 'return') < 0.3);

CREATE INDEX orders_by_date ON shop.orders (order_date);
CREATE INDEX order_items_by_product ON shop.order_items (product_id);

COMMENT ON TABLE shop.customers IS 'The customers of the shop, one row each; the address is a STRUCT.';
COMMENT ON COLUMN shop.customers.segment IS 'consumer, regular or business';
COMMENT ON TABLE shop.products IS 'The products, with their supplier and a list of tags.';
COMMENT ON COLUMN shop.products.cost IS 'The purchase price; price minus cost is the margin.';
COMMENT ON TABLE shop.orders IS 'One row per order; attributes is a MAP of the channel and the coupon.';
COMMENT ON TABLE shop.order_items IS 'The lines of the orders.';
COMMENT ON TABLE shop.returns IS 'The lines that came back.';

-- The star schema of the reports.
CREATE TABLE gold.dim_date AS
SELECT
  (year(d) * 10000 + month(d) * 100 + day(d))::INTEGER AS date_key,
  d::DATE AS date,
  year(d)::INTEGER AS year,
  month(d)::INTEGER AS month,
  monthname(d) AS month_name,
  quarter(d)::INTEGER AS quarter,
  dayname(d) AS day_name,
  isodow(d) >= 6 AS is_weekend
FROM range(DATE '2025-01-01', DATE '2026-02-01', INTERVAL 1 DAY) t(d);

CREATE TABLE gold.dim_customer AS
SELECT
  customer_id AS customer_key,
  first_name || ' ' || last_name AS customer_name,
  email,
  segment,
  address.city AS city,
  address.country AS country,
  signed_up
FROM shop.customers;

CREATE TABLE gold.dim_product AS
SELECT
  p.product_id AS product_key,
  p.name AS product_name,
  p.category,
  s.name AS supplier_name,
  p.price,
  p.cost
FROM shop.products p JOIN shop.suppliers s USING (supplier_id);

CREATE TABLE gold.dim_store AS
SELECT store_id AS store_key, name AS store_name, store_type, region, country, opened FROM shop.stores;

CREATE TABLE gold.fact_sales AS
SELECT
  i.order_id,
  i.line_no,
  (year(o.order_date) * 10000 + month(o.order_date) * 100 + day(o.order_date))::INTEGER AS date_key,
  o.customer_id AS customer_key,
  i.product_id AS product_key,
  o.store_id AS store_key,
  i.quantity,
  round(i.quantity * i.unit_price, 2)::DECIMAL(12, 2) AS gross_amount,
  round(i.quantity * i.unit_price * i.discount_pct / 100, 2)::DECIMAL(12, 2) AS discount_amount,
  round(i.quantity * i.unit_price * (1 - i.discount_pct / 100), 2)::DECIMAL(12, 2) AS net_amount,
  round(i.quantity * i.unit_price * (1 - i.discount_pct / 100) * 0.09, 2)::DECIMAL(12, 2) AS tax_amount
FROM shop.order_items i JOIN shop.orders o USING (order_id)
WHERE o.status <> 'cancelled'
ORDER BY i.order_id, i.line_no;

CREATE TABLE gold.fact_return AS
SELECT
  r.return_id,
  r.order_id,
  (year(r.returned_on) * 10000 + month(r.returned_on) * 100 + day(r.returned_on))::INTEGER AS date_key,
  r.product_id AS product_key,
  r.quantity,
  round(r.quantity * i.unit_price * (1 - i.discount_pct / 100), 2)::DECIMAL(12, 2) AS refund_amount,
  r.reason
FROM shop.returns r JOIN shop.order_items i USING (order_id, line_no)
ORDER BY r.return_id;

COMMENT ON TABLE gold.fact_sales IS 'One row per order line of an order that was not cancelled.';

CREATE VIEW gold.v_sales_daily AS
SELECT d.date, d.year, d.month, d.day_name, d.is_weekend,
  count(DISTINCT f.order_id) AS orders, count(*) AS order_items, sum(f.quantity) AS units,
  sum(f.gross_amount) AS gross_amount, sum(f.discount_amount) AS discount_amount, sum(f.net_amount) AS net_amount,
  sum(f.tax_amount) AS tax_amount,
  round(sum(f.net_amount) / nullif(count(DISTINCT f.order_id), 0), 2) AS avg_order_value
FROM gold.fact_sales f JOIN gold.dim_date d ON d.date_key = f.date_key
GROUP BY d.date, d.year, d.month, d.day_name, d.is_weekend;

CREATE VIEW gold.v_sales_by_category_month AS
WITH sales AS (
  SELECT d.year, d.month, p.category, count(DISTINCT f.order_id) AS orders, sum(f.quantity) AS units,
    sum(f.net_amount) AS net_amount
  FROM gold.fact_sales f JOIN gold.dim_product p ON p.product_key = f.product_key
    JOIN gold.dim_date d ON d.date_key = f.date_key
  GROUP BY d.year, d.month, p.category
), returned AS (
  SELECT d.year, d.month, p.category, sum(r.quantity) AS returned_units, sum(r.refund_amount) AS refund_amount
  FROM gold.fact_return r JOIN gold.dim_product p ON p.product_key = r.product_key
    JOIN gold.dim_date d ON d.date_key = r.date_key
  GROUP BY d.year, d.month, p.category
)
SELECT s.year, s.month, s.category, s.orders, s.units, s.net_amount,
  coalesce(r.returned_units, 0) AS returned_units, coalesce(r.refund_amount, 0) AS refund_amount,
  round(coalesce(r.returned_units, 0) * 100.0 / nullif(s.units, 0), 2) AS return_rate_pct
FROM sales s LEFT JOIN returned r ON r.year = s.year AND r.month = s.month AND r.category = s.category;

CREATE VIEW gold.v_customer_value AS
WITH o AS (
  SELECT customer_key, count(DISTINCT order_id) AS orders, sum(net_amount) AS net_amount,
    min(date_key) AS first_date_key, max(date_key) AS last_date_key
  FROM gold.fact_sales
  GROUP BY customer_key
)
SELECT c.customer_key, c.customer_name, c.segment, c.city, c.country,
  coalesce(o.orders, 0) AS orders, coalesce(o.net_amount, 0) AS net_amount,
  round(coalesce(o.net_amount, 0) / nullif(o.orders, 0), 2) AS avg_order_value,
  o.first_date_key, o.last_date_key,
  CASE WHEN o.net_amount >= 1500 THEN 'gold' WHEN o.net_amount >= 750 THEN 'silver' ELSE 'bronze' END AS tier
FROM gold.dim_customer c LEFT JOIN o ON o.customer_key = c.customer_key;

CREATE VIEW gold.v_store_scorecard AS
WITH sales AS (
  SELECT store_key, count(DISTINCT order_id) AS orders, sum(quantity) AS units, sum(net_amount) AS net_amount
  FROM gold.fact_sales
  GROUP BY store_key
), returned AS (
  SELECT f.store_key, sum(r.refund_amount) AS refund_amount
  FROM gold.fact_return r JOIN (SELECT DISTINCT order_id, store_key FROM gold.fact_sales) f USING (order_id)
  GROUP BY f.store_key
)
SELECT s.store_key, s.store_name, s.store_type, s.country,
  coalesce(x.orders, 0) AS orders, coalesce(x.units, 0) AS units, coalesce(x.net_amount, 0) AS net_amount,
  coalesce(r.refund_amount, 0) AS refund_amount,
  round(coalesce(r.refund_amount, 0) * 100.0 / nullif(x.net_amount, 0), 2) AS refund_rate_pct,
  rank() OVER (ORDER BY coalesce(x.net_amount, 0) DESC) AS sales_rank
FROM gold.dim_store s LEFT JOIN sales x USING (store_key) LEFT JOIN returned r USING (store_key);

-- A scalar macro and a table macro.
CREATE MACRO gold.margin(price, cost) AS round((price - cost) * 100.0 / nullif(price, 0), 1);

CREATE MACRO gold.top_products(n) AS TABLE
SELECT p.product_name, p.category, sum(f.quantity) AS units, sum(f.net_amount) AS net_amount,
  gold.margin(p.price, p.cost) AS margin_pct
FROM gold.fact_sales f JOIN gold.dim_product p USING (product_key)
GROUP BY p.product_name, p.category, p.price, p.cost
ORDER BY net_amount DESC, p.product_name
LIMIT n;

COMMENT ON VIEW gold.v_customer_value IS 'What each customer bought, with a tier by net amount.';
COMMENT ON MACRO gold.margin IS 'The margin of a price over its cost, in percent.';
COMMENT ON MACRO TABLE gold.top_products IS 'The n products with the highest net amount.';
