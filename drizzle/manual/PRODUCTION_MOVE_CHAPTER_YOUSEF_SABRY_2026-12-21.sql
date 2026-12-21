-- =====================================================================================================
-- Move the chapter "Yousef Sabry" (with all its lessons) from the other course's semester "GPA 8"
-- into course "GPA" → semester "GPA 8".                                          (MariaDB 10.3, production)
--
-- What moves with it, unchanged: its lessons, their PDFs, lesson ideas, questions, quizzes, price plans,
-- attendance and the live sessions that teach them (all linked by the chapter / lesson id).
-- What is re-pointed to course GPA: the chapter, its lessons and its quizzes (course + category).
-- Students who bought the WHOLE old course, or its old "GPA 8" semester, keep access to this chapter:
-- they get the chapter itself (same expiry). Students who bought the chapter or single lessons keep them as is.
--
-- HOW TO RUN (phpMyAdmin → the MathsHouse database → SQL):
--   1. Run PART 1 alone. It changes nothing. Check: exactly ONE course "GPA", exactly ONE chapter
--      "Yousef Sabry" under a "GPA 8" semester of another course. If a name is spelled differently,
--      fix the names in PART 2 (every place marked ✎) before running it.
--   2. Run PART 2. If any name matches more than one row, MariaDB stops with
--      "Subquery returns more than 1 row" and NOTHING is changed.
--   3. PART 2 ends by showing the chapter in its new place, how many lessons moved and how many students
--      were given access.
-- =====================================================================================================


-- ─────────────────────────────── PART 1 — CHECK (read only) ───────────────────────────────
SELECT id, name, is_have_semester FROM courses WHERE TRIM(name) = 'GPA';

SELECT s.id AS semester_id, s.name AS semester, c.name AS course
FROM semesters s JOIN courses c ON c.id = s.course_id
WHERE TRIM(s.name) = 'GPA 8';

SELECT ch.id AS chapter_id, ch.name AS chapter, c.name AS course, s.name AS semester,
       (SELECT COUNT(*) FROM lessons l WHERE l.chapter_id = ch.id) AS lessons
FROM chapters ch
JOIN courses c ON c.id = ch.course_id
LEFT JOIN semesters s ON s.id = ch.semester_id
WHERE ch.name LIKE '%sabry%';


-- ─────────────────────────────── PART 2 — MOVE ───────────────────────────────
-- Names are written straight into the comparisons (✎) and ids are compared byte by byte (BINARY),
-- so tables with different text collations can be compared safely.

SET @target_course := (SELECT id FROM courses WHERE TRIM(name) = 'GPA');                                   -- ✎ course
SET @target_cat    := (SELECT category_id FROM courses WHERE BINARY id = BINARY @target_course);
SET @src_chapter   := (SELECT ch.id FROM chapters ch JOIN semesters s ON BINARY s.id = BINARY ch.semester_id
                       WHERE TRIM(ch.name) = 'Yousef Sabry'                                                     -- ✎ chapter
                         AND TRIM(s.name) = 'GPA 8'                                                             -- ✎ semester
                         AND BINARY ch.course_id <> BINARY @target_course);
SET @src_course    := (SELECT course_id   FROM chapters WHERE BINARY id = BINARY @src_chapter);
SET @src_sem       := (SELECT semester_id FROM chapters WHERE BINARY id = BINARY @src_chapter);

START TRANSACTION;

-- the "GPA 8" semester in course GPA (created only if it does not exist yet)
INSERT INTO semesters (id, name, course_id, created_at, updated_at)
SELECT UUID(), 'GPA 8', @target_course, NOW(), NOW() FROM DUAL                                                 -- ✎ semester
WHERE @target_course IS NOT NULL AND @src_chapter IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM semesters WHERE BINARY course_id = BINARY @target_course AND TRIM(name) = 'GPA 8'); -- ✎ semester
SET @target_sem := (SELECT id FROM semesters WHERE BINARY course_id = BINARY @target_course AND TRIM(name) = 'GPA 8' -- ✎ semester
                    ORDER BY created_at LIMIT 1);
-- a course only shows semesters when it is marked as having them
UPDATE courses SET is_have_semester = 1, updated_at = NOW()
WHERE BINARY id = BINARY @target_course AND @target_sem IS NOT NULL AND @src_chapter IS NOT NULL AND IFNULL(is_have_semester, 0) = 0;

-- 1) students who own the whole old course or its old semester keep this chapter (before it leaves)
--    (each student gets ONE row, with the expiry of their best purchase: no end date first, else the latest;
--     the dates are compared as text, '9999-…' standing for "no end date")
INSERT INTO enrolledItems (id, studentId, chapterId, status, expiresAt, createdAt)
SELECT UUID(), e.studentId, @src_chapter, 'active',
       NULLIF(MAX(IFNULL(DATE_FORMAT(e.expiresAt, '%Y-%m-%d %H:%i:%s'), '9999-12-31 23:59:59')), '9999-12-31 23:59:59'),
       NOW()
FROM enrolledItems e
WHERE @src_chapter IS NOT NULL AND @target_sem IS NOT NULL
  AND e.status = 'active' AND (e.expiresAt IS NULL OR e.expiresAt > NOW())
  AND e.chapterId IS NULL AND e.lessonId IS NULL
  AND ((BINARY e.courseId = BINARY @src_course AND e.semesterId IS NULL) OR BINARY e.semesterId = BINARY @src_sem)
  AND NOT EXISTS (SELECT 1 FROM enrolledItems x
                  WHERE BINARY x.studentId = BINARY e.studentId AND BINARY x.chapterId = BINARY @src_chapter AND x.status = 'active')
GROUP BY e.studentId;
SET @students_given_access := ROW_COUNT();

-- 2) the chapter: new course, semester and category, last in the semester's order
SET @next_order := (SELECT IFNULL(MAX(`order`), 0) + 1 FROM chapters WHERE BINARY semester_id = BINARY @target_sem);
UPDATE chapters
SET course_id = @target_course, semester_id = @target_sem, category_id = @target_cat, `order` = @next_order, updated_at = NOW()
WHERE BINARY id = BINARY @src_chapter AND @target_sem IS NOT NULL AND @target_cat IS NOT NULL;

-- 3) its lessons
UPDATE lessons SET course_id = @target_course, category_id = @target_cat, updated_at = NOW()
WHERE BINARY chapter_id = BINARY @src_chapter AND @target_sem IS NOT NULL AND @target_cat IS NOT NULL;
SET @lessons_moved := ROW_COUNT();

-- 4) its quizzes (chapter quizzes and lesson quizzes)
UPDATE quizzes SET course_id = @target_course, category_id = @target_cat, updated_at = NOW()
WHERE @target_sem IS NOT NULL AND @target_cat IS NOT NULL
  AND (BINARY chapter_id = BINARY @src_chapter
       OR BINARY lesson_id IN (SELECT BINARY id FROM lessons WHERE BINARY chapter_id = BINARY @src_chapter));

COMMIT;

-- result
SELECT ch.name AS chapter, c.name AS course, s.name AS semester, ch.`order` AS position,
       @lessons_moved AS lessons_moved, @students_given_access AS students_given_access,
       (SELECT COUNT(*) FROM lessons l WHERE BINARY l.chapter_id = BINARY ch.id AND BINARY l.course_id <> BINARY ch.course_id) AS lessons_left_behind
FROM chapters ch JOIN courses c ON BINARY c.id = BINARY ch.course_id LEFT JOIN semesters s ON BINARY s.id = BINARY ch.semester_id
WHERE BINARY ch.id = BINARY @src_chapter;
-- Expected: course = GPA, semester = GPA 8, lessons_left_behind = 0.
-- If this shows no row, nothing matched: check the names with PART 1 and the ✎ lines.
