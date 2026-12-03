-- Normalize stock-collection period labels to the full month name the
-- period picker now always produces. Checked production data first — the
-- only mismatch against the canonical "<Month> <Year>" format was
-- shorthand "Sep 2026" instead of "September 2026".
UPDATE accounting_stock_collections
SET period_label = 'September 2026'
WHERE period_label = 'Sep 2026';
