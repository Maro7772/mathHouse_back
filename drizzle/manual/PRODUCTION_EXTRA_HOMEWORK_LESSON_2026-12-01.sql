-- 2026-12-01 — extra homework can belong to a lesson (optional). Admin picks the lesson when adding/editing extra
-- homework; the student's report (Admin → Students → Content & attendance) shows it on that lesson's row,
-- after the lesson's quizzes (Quiz 3, Quiz 4 …).
-- MariaDB 10.3 safe (IF NOT EXISTS). Safe to run twice. Run BEFORE deploying the backend.

ALTER TABLE extra_homework
    ADD COLUMN IF NOT EXISTS lesson_id CHAR(255) NULL DEFAULT NULL,
    ADD INDEX IF NOT EXISTS extra_homework_lesson_idx (lesson_id);
