-- 2026-11-30 — record when a student presses "Join" on a live session (student site).
-- joined_at = first join, last_joined_at = latest join (Cairo wall-clock time, like sessions.session_date/time_from),
-- join_count = how many times they pressed Join.
-- Admin → Students → profile → Live sessions shows these with the time attended.
-- MariaDB 10.3 safe (ADD COLUMN IF NOT EXISTS). Safe to run twice. Run before deploying the backend.

ALTER TABLE session_attendance
    ADD COLUMN IF NOT EXISTS joined_at DATETIME NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS last_joined_at DATETIME NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS join_count INT NOT NULL DEFAULT 0;
