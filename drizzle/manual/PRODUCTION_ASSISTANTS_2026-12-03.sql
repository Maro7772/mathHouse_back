-- 2026-12-03 — Assistants and the risk zone.
--   * student.assistant_id: the assistant (an admin with the "Assistant" role) who follows the student.
--     One assistant has many students; deleting the assistant's account just unlinks them.
--   * student_risks: students an assistant (or admin) puts in the risk zone by hand — today one reason:
--     "parents" = the parents are talkative / aggressive — with a priority (high / medium / low) and a note.
--     The other reason, live sessions left 3, 2, 1, 0, is worked out by the backend from the balance (not stored),
--     so it's always right and leaves by itself when the student gets more sessions.
--   * the "Assistant" role, with what an assistant needs (their own students, risk zone; the rest read-only).
--
-- Live database (MariaDB 10.3) — run in phpMyAdmin on `mathshouseDB` BEFORE deploying the backend.
-- Safe to run more than once.

-- 1) the student's assistant
ALTER TABLE `mathshouseDB`.`student`
    ADD COLUMN IF NOT EXISTS `assistant_id` char(255) COLLATE utf8mb4_general_ci NULL DEFAULT NULL,
    ADD INDEX IF NOT EXISTS `student_assistant_idx` (`assistant_id`);

-- foreign key to admins (added only if it isn't there yet)
SET @fk_missing := (SELECT COUNT(*) = 0 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'student' AND CONSTRAINT_NAME = 'student_assistant_id_admins_id_fk');
SET @fk_sql := IF(@fk_missing,
    'ALTER TABLE `mathshouseDB`.`student` ADD CONSTRAINT `student_assistant_id_admins_id_fk` FOREIGN KEY (`assistant_id`) REFERENCES `mathshouseDB`.`admins` (`id`) ON DELETE SET NULL',
    'SELECT 1');
PREPARE fk_stmt FROM @fk_sql;
EXECUTE fk_stmt;
DEALLOCATE PREPARE fk_stmt;

-- 2) the risk zone (reasons set by hand)
CREATE TABLE IF NOT EXISTS `mathshouseDB`.`student_risks` (
  `id` char(36) NOT NULL,
  `student_id` char(36) NOT NULL,
  `reason` varchar(30) NOT NULL DEFAULT 'parents',
  `priority` varchar(10) NOT NULL DEFAULT 'high',
  `note` varchar(500) NULL DEFAULT NULL,
  `added_by` char(255) NULL DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `student_risks_student_reason` (`student_id`, `reason`),
  KEY `student_risks_added_by_idx` (`added_by`),
  CONSTRAINT `student_risks_student_id_student_id_fk` FOREIGN KEY (`student_id`) REFERENCES `student` (`id`) ON DELETE CASCADE,
  CONSTRAINT `student_risks_added_by_admins_id_fk` FOREIGN KEY (`added_by`) REFERENCES `admins` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 3) the "Assistant" role (only if there's none yet). Admins can change its permissions later in Admin Roles.
INSERT INTO `mathshouseDB`.`roles` (`id`, `name`, `permissions`, `status`)
SELECT 'a5515a47-0000-4000-8000-00000000a551', 'Assistant',
       '[{"module":"my_students","actions":["View","Edit"]},{"module":"students","actions":["View"]},{"module":"parents","actions":["View"]},{"module":"groups","actions":["View"]},{"module":"sessions","actions":["View"]},{"module":"extra_homework","actions":["View"]},{"module":"packages","actions":["View"]}]',
       'active'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `mathshouseDB`.`roles` WHERE LOWER(TRIM(`name`)) = 'assistant');

-- Checks: 1 row (assistant_id), 8 rows (student_risks columns), 1 row (the role)
SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'student' AND COLUMN_NAME = 'assistant_id';
SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'student_risks' ORDER BY ORDINAL_POSITION;
SELECT `id`, `name` FROM `mathshouseDB`.`roles` WHERE LOWER(TRIM(`name`)) = 'assistant';
