-- MathsHouse — notes for one admin account (2026-12-23)
-- An assistant is told "N new students were added to you" (bell + a toast when they open the admin site) after an
-- admin gives them students (new student or student edit); and every admin is told "New parent added: …" when
-- someone adds a parent account (ref_id = the parent).
-- Run on the live database (MariaDB 10.3) BEFORE deploying the backend that uses it.
-- Tables are written as `mathshouseDB`.`…`: the check at the end reads information_schema, and phpMyAdmin then
-- switches the current database, so an unqualified name would be created in the wrong place (#1044).

CREATE TABLE IF NOT EXISTS `mathshouseDB`.`admin_notifications` (
  `id`          CHAR(36)     NOT NULL,
  `admin_id`    CHAR(255)    NOT NULL,
  `type`        VARCHAR(40)  NOT NULL,
  `student_ids` TEXT         NULL DEFAULT NULL,
  `ref_id`      CHAR(36)     NULL DEFAULT NULL,
  `by_admin_id` CHAR(255)    NULL DEFAULT NULL,
  `read_at`     TIMESTAMP    NULL DEFAULT NULL,
  `created_at`  TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `admin_notifications_admin_idx` (`admin_id`, `read_at`),
  CONSTRAINT `admin_notifications_admin_fk` FOREIGN KEY (`admin_id`) REFERENCES `mathshouseDB`.`admins` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- if the table was already created from an earlier copy of this file: add the parent column
ALTER TABLE `mathshouseDB`.`admin_notifications` ADD COLUMN IF NOT EXISTS `ref_id` CHAR(36) NULL DEFAULT NULL AFTER `student_ids`;

-- check: should return 1 row (admin_notifications, utf8mb4_general_ci)
SELECT TABLE_NAME, TABLE_COLLATION FROM information_schema.TABLES
WHERE TABLE_SCHEMA = 'mathshouseDB' AND TABLE_NAME = 'admin_notifications';
