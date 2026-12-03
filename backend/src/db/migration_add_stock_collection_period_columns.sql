-- Structured period columns for accounting_stock_collections, same shape as
-- warnings' period_year/period_month — lets "last collection" and the
-- collection history actually sort by the period they're FOR, not by
-- collected_at (when the record was typed in, which can be well after the
-- fact when backfilling several months at once).
ALTER TABLE accounting_stock_collections ADD COLUMN period_year INTEGER;
ALTER TABLE accounting_stock_collections ADD COLUMN period_month INTEGER;

-- Backfill from the now-normalized "<Month> <Year>" period_label.
UPDATE accounting_stock_collections SET
  period_year = CAST(substr(period_label, -4) AS INTEGER),
  period_month = CASE substr(period_label, 1, instr(period_label, ' ') - 1)
    WHEN 'January' THEN 1 WHEN 'February' THEN 2 WHEN 'March' THEN 3
    WHEN 'April' THEN 4 WHEN 'May' THEN 5 WHEN 'June' THEN 6
    WHEN 'July' THEN 7 WHEN 'August' THEN 8 WHEN 'September' THEN 9
    WHEN 'October' THEN 10 WHEN 'November' THEN 11 WHEN 'December' THEN 12
  END
WHERE period_year IS NULL;
