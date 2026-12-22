// schema/sessions.ts
import { mysqlTable, varchar, char, timestamp, datetime, mysqlEnum, date, time, int, text, uniqueIndex, index } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { teachers } from "./teacher";
import { Student } from "./Student";
import { groups } from "./Groups";
import { lessons } from "./lessons";
import { Exams } from "./exams";

export const sessions = mysqlTable("sessions", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    name: varchar("name", { length: 255 }).notNull(),

    // Schedule type: "once" → single sessionDate, "repeat" → startDate + endDate range
    scheduleType: mysqlEnum("schedule_type", ["once", "repeat"]).notNull().default("once"),
    sessionDate: date("session_date"),            // used when scheduleType = "once"
    startDate:   date("start_date"),             // used when scheduleType = "repeat"
    endDate:     date("end_date"),               // used when scheduleType = "repeat"

    timeFrom: time("time_from").notNull(),
    timeTo:   time("time_to").notNull(),

    teacherId: char("teacher_id", { length: 255 }).notNull().references(() => teachers.id, { onDelete: "cascade" }),
    examId: char("exam_id", { length: 255 }).references(() => Exams.id, { onDelete: "set null" }),

    session_link:          varchar("session_link",          { length: 500 }),
    material_link:         varchar("material_link",         { length: 500 }),
    teacher_material_link: varchar("teacher_material_link", { length: 500 }),
    // the class recording (Google Drive link) the teacher adds after the session — students who attended see it
    recordingLink:         varchar("recording_link",        { length: 500 }),

    sessionRelationalType: mysqlEnum("session_relational_type", ["Explanation", "Re-Explanation", "Mistakes", "Exam"]).default("Explanation"),

    // How many days after attending can a student access the session's lesson content.
    // NULL = permanent access (no expiry).
    contentAccessDays: int("content_access_days"),

    // ── Session PDFs ────────────────────────────────────────────────────────────
    // Blank PDF (admin uploads at session creation — sent to teacher and all enrolled students)
    session_pdf:         varchar("session_pdf",         { length: 500 }),
    // Answers PDF (admin uploads at session creation — visible to teacher only)
    session_answers_pdf: varchar("session_answers_pdf", { length: 500 }),
    // Explanation PDF uploaded by teacher after the session (visible to enrolled students)
    teacher_explanation_pdf: varchar("teacher_explanation_pdf", { length: 500 }),

    // ── Cancellation ────────────────────────────────────────────────────────────
    // Set by admin directly, or when admin accepts a teacher's cancellation request.
    status: mysqlEnum("status", ["scheduled", "cancelled"]).notNull().default("scheduled"),
    cancelReason: text("cancel_reason"),
    cancelledBy: mysqlEnum("cancelled_by", ["admin", "teacher"]),
    cancelledAt: timestamp("cancelled_at"),

    // ── Planner dispatch ────────────────────────────────────────────────────────
    // Set when the admin dispatches (confirms) the session from Live → Planner → Timetable;
    // students and the teacher are notified at that moment.
    confirmedAt: timestamp("confirmed_at"),
    confirmedBy: char("confirmed_by", { length: 36 }),

    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
});

/** Junction table – one session can be linked to multiple groups */
export const sessionGroups = mysqlTable("session_groups", {
    id:        char("id",         { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    groupId:   char("group_id",   { length: 36 }).notNull().references(() => groups.id, { onDelete: "cascade" }),
});

export const sessionUsers = mysqlTable("session_users", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
});

export const sessionLessons = mysqlTable("session_academic_info", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    lessonId: char("lesson_id", { length: 36 }).notNull().references(() => lessons.id, { onDelete: "cascade" }),
});

export const sessionRatings = mysqlTable("session_ratings", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
    rating: int("rating").notNull(), // 1-10
    comment: text("comment"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
});

export const sessionAttendance = mysqlTable("session_attendance", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
    status: mysqlEnum("status", ["present", "absent"]).notNull().default("absent"),
    attendedAt: timestamp("attended_at"),
    // when the student pressed "Join" on the student site (first time / latest time / how many times), as Cairo
    // wall-clock time "YYYY-MM-DD HH:MM:SS" — the same clock as the session's date and times, whatever the server's zone.
    // Teacher or admin marking a student present doesn't set these.
    joinedAt: datetime("joined_at", { mode: "string" }),
    lastJoinedAt: datetime("last_joined_at", { mode: "string" }),
    joinCount: int("join_count").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
    uniqueIndex("session_student_unique").on(table.sessionId, table.studentId),
    index("session_attendance_student_status_idx").on(table.studentId, table.status)
]);

/**
 * Optional per-student overrides and teacher explanations for "Mistakes" sessions.
 *
 * Generated mistakes worksheets and answer keys are combined for all students
 * and stored on the session itself. This table supports individual overrides
 * and teacher explanations after reviewing a student's mistakes.
 *
 * Flow:
 *  Admin  →  may add a per-student override
 *  Teacher → may upload a personalised teacher_explanation_pdf
 *  Student → receives the shared session PDF, or their individual override
 */
export const sessionStudentPdfs = mysqlTable("session_student_pdfs", {
    id:        char("id",         { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),

    // Blank PDF assigned by admin (visible to student and teacher)
    session_pdf:         varchar("session_pdf",         { length: 500 }),
    // Answers PDF assigned by admin (visible to teacher only)
    session_answers_pdf: varchar("session_answers_pdf", { length: 500 }),
    // Explanation PDF uploaded by teacher (visible to student once uploaded)
    teacher_explanation_pdf: varchar("teacher_explanation_pdf", { length: 500 }),

    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
}, (table) => [
    uniqueIndex("session_student_pdf_unique").on(table.sessionId, table.studentId),
    index("session_student_pdfs_session_idx").on(table.sessionId),
    index("session_student_pdfs_student_idx").on(table.studentId),
]);

/**
 * Tracks balance deduction for sessions (1 session deducted from student's live package
 * 24 hours prior to the upcoming session start, or upon join).
 * Ensures a student is NEVER deducted more than once for the same session.
 */
export const sessionPackageDeductions = mysqlTable("session_package_deductions", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
    deductedAt: timestamp("deducted_at").defaultNow().notNull(),
    // "paid"   = 1 live session was taken from the balance
    // "free"   = Re-Explanation of lessons the student already attended (nothing taken)
    // "unpaid" = teacher/admin marked the student present while the balance was 0 (nothing taken)
    chargeStatus: varchar("charge_status", { length: 16 }).notNull().default("paid"),
}, (table) => [
    uniqueIndex("session_student_deduction_unique").on(table.sessionId, table.studentId),
    index("session_deduction_session_idx").on(table.sessionId),
    index("session_deduction_student_idx").on(table.studentId),
]);

/**
 * session_teacher_files — every file the teacher uploads for a session (name + order).
 * sessions.teacher_explanation_pdf keeps file 1's link, which the older pages show.
 * A teacher can upload several PDFs / PowerPoints after class; students who attended see all of them,
 * and the admin sees them beside the session in the teacher report.
 */
export const sessionTeacherFiles = mysqlTable("session_teacher_files", {
    id:        char("id",         { length: 36 }).primaryKey(),
    sessionId: char("session_id", { length: 36 }).notNull().references(() => sessions.id, { onDelete: "cascade" }),
    teacherId: char("teacher_id", { length: 255 }),
    url:       varchar("url",  { length: 500 }).notNull(),
    name:      varchar("name", { length: 255 }),
    position:  int("position").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
    index("session_teacher_files_session_idx").on(t.sessionId),
]);
