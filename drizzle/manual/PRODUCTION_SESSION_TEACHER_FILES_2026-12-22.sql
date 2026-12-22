-- MathsHouse — teachers can upload several files for one session (2026-12-22)
-- Run on the live database (MariaDB 10.3) BEFORE deploying the backend that uses it.
-- Every file the teacher uploads is a row here (name + order); sessions.teacher_explanation_pdf keeps file 1's link
-- so the pages that show one file keep working.
-- Tables are written as `mathshouseDB`.`…`: the check at the end reads information_schema, and phpMyAdmin then
-- switches the current database, so an unqualified name would be created in the wrong place (#1044).

CREATE TABLE IF NOT EXISTS `mathshouseDB`.`session_teacher_files` (
  `id`         CHAR(36)     NOT NULL,
  `session_id` CHAR(36)     NOT NULL,
  `teacher_id` CHAR(255)    NULL DEFAULT NULL,
  `url`        VARCHAR(500) NOT NULL,
  `name`       VARCHAR(255) NULL DEFAULT NULL,
  `position`   INT          NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `session_teacher_files_session_idx` (`session_id`),
  CONSTRAINT `session_teacher_files_session_fk` FOREIGN KEY (`session_id`) REFERENCES `mathshouseDB`.`sessions` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- check: should return 1 row (session_teacher_files, utf8mb4_general_ci)
SELECT TABLE_NAME, TABLE_COLLATION FROM information_schema.TABLES
WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'session_teacher_files';
