-- MathsHouse — notes on a student by teachers and admins, and the student's timeline (2026-12-29)
-- Append-only: a note is added, never edited or deleted, so the notes read as the student's history.
-- for_student = 1 → the student sees the note too; otherwise only admins and teachers see it.
-- Run on the live database (MariaDB 10.3) BEFORE deploying the backend that uses it.
-- Tables are written as `mathshouseDB`.`…` (phpMyAdmin switches the current database after the check below).

CREATE TABLE IF NOT EXISTS `mathshouseDB`.`student_notes_log` (
  `id`          CHAR(36)     NOT NULL,
  `student_id`  CHAR(36)     NOT NULL,
  `author_role` ENUM('teacher','admin') NOT NULL,
  `teacher_id`  CHAR(255)    NULL DEFAULT NULL,
  `admin_id`    CHAR(255)    NULL DEFAULT NULL,
  `author_name` VARCHAR(255) NULL DEFAULT NULL,
  `category`    ENUM('general','trial','sessions','plan','behavior') NOT NULL DEFAULT 'general',
  `for_student` TINYINT(1)   NOT NULL DEFAULT 0,
  `body`        TEXT         NOT NULL,
  `created_at`  TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `student_notes_log_student_idx` (`student_id`, `created_at`),
  CONSTRAINT `student_notes_log_student_fk` FOREIGN KEY (`student_id`) REFERENCES `mathshouseDB`.`student` (`id`) ON DELETE CASCADE,
  CONSTRAINT `student_notes_log_teacher_fk` FOREIGN KEY (`teacher_id`) REFERENCES `mathshouseDB`.`teachers` (`id`) ON DELETE SET NULL,
  CONSTRAINT `student_notes_log_admin_fk`   FOREIGN KEY (`admin_id`)   REFERENCES `mathshouseDB`.`admins` (`id`)   ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- check: should return 1 row (student_notes_log, utf8mb4_general_ci)
SELECT TABLE_NAME, TABLE_COLLATION FROM information_schema.TABLES
WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'student_notes_log';
