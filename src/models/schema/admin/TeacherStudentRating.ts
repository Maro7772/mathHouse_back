import { mysqlTable, char, int, text, timestamp, uniqueIndex, index } from "drizzle-orm/mysql-core";
import { sessions } from "./Session";
import { Student } from "./Student";
import { teachers } from "./teacher";

/** The teacher's rating of a student after a session: 1–5 stars and a comment (required on the teacher dashboard).
 *  Not the same as session_student_ratings (the student's rating of the session). */
export const teacherStudentRatings = mysqlTable("teacher_student_ratings", {
    id: char("id", { length: 36 }).primaryKey(),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
    teacherId: char("teacher_id", { length: 255 }).references(() => teachers.id, { onDelete: "set null" }),
    stars: int("stars").notNull(),
    comment: text("comment").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
}, (t) => [
    uniqueIndex("teacher_student_ratings_session_student").on(t.sessionId, t.studentId),
    index("teacher_student_ratings_student_idx").on(t.studentId),
]);
