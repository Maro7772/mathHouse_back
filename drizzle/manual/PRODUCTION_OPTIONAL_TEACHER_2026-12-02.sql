-- 2026-12-02 — chapters and lessons don't need a teacher. "Sync from Drive" (Admin → Courses & content) adds the
-- Drive's chapters and lessons to a course without a teacher; one can still be set on a chapter or lesson later.
-- Same type, collation and foreign key as before — only NOT NULL becomes NULL (existing rows keep their teacher).
-- MariaDB 10.3 safe. Safe to run twice. Run BEFORE deploying the backend.

ALTER TABLE chapters MODIFY COLUMN teacher_id CHAR(255) COLLATE utf8mb4_general_ci NULL DEFAULT NULL;
ALTER TABLE lessons  MODIFY COLUMN teacher_id CHAR(255) COLLATE utf8mb4_general_ci NULL DEFAULT NULL;
