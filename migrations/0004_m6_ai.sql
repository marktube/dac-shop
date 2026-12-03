-- M6 (AI long answers): per-answer retry counter for the /a/:token retry
-- button (DESIGN.md §4.2 — retry is POST-only, failed-only, capped).
-- The counter is bumped by the retry handler; the cap is enforced in
-- code (settings ai.max_retries_per_answer, default 2).
ALTER TABLE answers ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
