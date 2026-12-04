-- Manager role (2026-12-04): bind_codes carry the role the code grants
-- ("staff" or "manager"), so a staff code cannot be used to join as a
-- product manager (and vice versa). Existing codes keep 'staff'.
-- Apply to live D1 BEFORE deploying the code that inserts with a role:
-- the INSERT lists the role column explicitly.
ALTER TABLE bind_codes ADD COLUMN role TEXT NOT NULL DEFAULT 'staff';
