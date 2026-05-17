-- Standardize Groceries subcategories.
-- Merges legacy/duplicate values into the canonical names.
-- All six mappings are scoped to category='Groceries' so other categories are untouched.

UPDATE products SET subcategory = 'Cooking Oils'        WHERE category = 'Groceries' AND subcategory = 'Cooking Oil';
UPDATE products SET subcategory = 'Flour & Grains'      WHERE category = 'Groceries' AND subcategory = 'Flour';
UPDATE products SET subcategory = 'Sugar & Salt'        WHERE category = 'Groceries' AND subcategory = 'Sugar';
UPDATE products SET subcategory = 'Spices & Seasonings' WHERE category = 'Groceries' AND subcategory = 'Spices';
UPDATE products SET subcategory = 'Breakfast Cereals'   WHERE category = 'Groceries' AND subcategory = 'Cereals';
UPDATE products SET subcategory = 'General Grocery'     WHERE category = 'Groceries' AND subcategory = 'General';
