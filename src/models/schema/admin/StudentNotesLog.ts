import { mysqlTable, char, varchar, timestamp, text, mysqlEnum, index, boolean } from "drizzle-orm/mysql-core";
import { Student } from "./Student";
import { teachers } from "./teacher";
import { admins } from "./admin";

/** Notes on a student by teachers and admins — append-only: nothing edits or deletes a note once it is added,
 *  so they read as the student's history. `forStudent` notes are shown to the student too; the others stay
 *  between the admins and the teachers (trial details, sessions, the curriculum plan, how the student is doing).
 *  (The older `notes` table holds admin notes with a title; both show on the student's timeline.) */
export const STUDENT_NOTE_CATEGORIES = ["general", "trial", "sessions", "plan", "behavior"] as const;
export const studentNotesLog = mysqlTable("student_notes_log", {
    id: char("id", { length: 36 }).primaryKey(),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
    authorRole: mysqlEnum("author_role", ["teacher", "admin"]).notNull(),
    teacherId: char("teacher_id", { length: 255 }).references(() => teachers.id, { onDelete: "set null" }),
    adminId: char("admin_id", { length: 255 }).references(() => admins.id, { onDelete: "set null" }),
    authorName: varchar("author_name", { length: 255 }),
    category: mysqlEnum("category", STUDENT_NOTE_CATEGORIES).notNull().default("general"),
    forStudent: boolean("for_student").notNull().default(false),
    body: text("body").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
    index("student_notes_log_student_idx").on(table.studentId, table.createdAt),
]);
