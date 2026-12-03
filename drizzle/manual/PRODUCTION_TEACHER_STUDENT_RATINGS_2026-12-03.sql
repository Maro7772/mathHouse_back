-- 2026-12-03 — the teacher rates every student after every session: 1–5 stars and a comment (required on the
-- teacher dashboard). Separate from session_student_ratings, which is the STUDENT's rating of the session.
-- One row per session × student; the teacher can change it later.
-- Ratings are required only for sessions that end after this table is created (so teachers aren't asked for
-- old sessions on the day this goes live).
--
-- Live database (MariaDB 10.3) — run in phpMyAdmin on `mathshouseDB` BEFORE deploying the backend.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS `mathshouseDB`.`teacher_student_ratings` (
  `id` char(36) NOT NULL,
  `session_id` char(36) NOT NULL,
  `student_id` char(36) NOT NULL,
  `teacher_id` char(255) NULL DEFAULT NULL,
  `stars` int(11) NOT NULL,
  `comment` text NOT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `teacher_student_ratings_session_student` (`session_id`, `student_id`),
  KEY `teacher_student_ratings_student_idx` (`student_id`),
  KEY `teacher_student_ratings_teacher_idx` (`teacher_id`),
  CONSTRAINT `teacher_student_ratings_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions` (`id`) ON DELETE CASCADE,
  CONSTRAINT `teacher_student_ratings_student_id_student_id_fk` FOREIGN KEY (`student_id`) REFERENCES `student` (`id`) ON DELETE CASCADE,
  CONSTRAINT `teacher_student_ratings_teacher_id_teachers_id_fk` FOREIGN KEY (`teacher_id`) REFERENCES `teachers` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- Check: 8 rows (id, session_id, student_id, teacher_id, stars, comment, created_at, updated_at)
SELECT COLUMN_NAME FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'teacher_student_ratings' ORDER BY ORDINAL_POSITION;
