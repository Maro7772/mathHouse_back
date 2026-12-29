-- MathsHouse — payments recorded by hand for live sessions (Admin → Reports → Student accounts), 2026-12-29
-- payment.live_sessions = how many live sessions the payment paid for (NULL = the package's number, as before)
-- payment.course_id     = the course those sessions are for (NULL for every other payment)
-- Run on the live database (MariaDB 10.3) BEFORE deploying the backend that uses it. Safe to run twice.

ALTER TABLE `mathshouseDB`.`payment`
  ADD COLUMN IF NOT EXISTS `live_sessions` INT NULL DEFAULT NULL AFTER `includedAnswers`,
  ADD COLUMN IF NOT EXISTS `course_id` CHAR(255) NULL DEFAULT NULL AFTER `live_sessions`;

ALTER TABLE `mathshouseDB`.`payment`
  ADD CONSTRAINT `payment_course_id_courses_id_fk` FOREIGN KEY IF NOT EXISTS (`course_id`)
  REFERENCES `mathshouseDB`.`courses` (`id`) ON DELETE SET NULL;

-- check: should return 2 rows (course_id, live_sessions)
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'payment' AND COLUMN_NAME IN ('live_sessions', 'course_id');
