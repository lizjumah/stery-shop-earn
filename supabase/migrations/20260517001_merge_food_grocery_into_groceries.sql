-- Merge "Food & Grocery" into "Groceries".
-- Any product previously tagged as "Food & Grocery" is re-categorised to "Groceries"
-- while keeping its subcategory unchanged.
UPDATE products
SET category = 'Groceries'
WHERE category = 'Food & Grocery';
