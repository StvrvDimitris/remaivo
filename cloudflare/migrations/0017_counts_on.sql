-- When a transaction belongs to a different day than the one money moved,
-- such as January's salary paid on 21 December, counts_on holds the day it
-- counts on in Insights and the plan. Balances keep following date.
ALTER TABLE transactions ADD COLUMN counts_on TEXT;
