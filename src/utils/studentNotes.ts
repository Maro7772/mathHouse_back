import { randomUUID } from "crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { db } from "../models/connection";
import {
    Student, admins, notes, packages, payment, sessionAttendance, sessions, studentAvailabilityPlans,
    studentCancelRequests, studentFreeSessions, studentNotesLog, studentPlanSessions, teachers, teacherStudentRatings,
    STUDENT_NOTE_CATEGORIES,
} from "../models/schema";
import { BadRequest, NotFound } from "../Errors";
import { cairoNow } from "./cairoTime";
import { ymd } from "./teacherSchedule";
import { teacherTeachesStudent } from "../controllers/teacher/scoreSheet";

/* Student notes and history (the same design as Matrix Academy).
   - Notes are append-only: they are added, never edited or deleted, so they read as the student's history.
   - A note "for the student" is shown to the student too (and to the admins and teachers). The others are
     staff-only: trial details, sessions, the curriculum plan, how the student is doing.
   - The timeline puts the notes next to what the system already knows (sessions, free sessions, the study plan,
     ratings, cancel requests and — for the admins only — payments), newest first. */

export type NoteCategory = typeof STUDENT_NOTE_CATEGORIES[number];
export const NOTE_MAX = 3000;
export type Author = { role: "teacher" | "admin"; id: string };

const studentExists = async (studentId: string) => {
    const [row] = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, studentId)).limit(1);
    if (!row) throw new NotFound("Student not found");
};

export const requireTeacherOfStudent = async (teacherId: string, studentId: string) => {
    if (!(await teacherTeachesStudent(teacherId, studentId))) throw new NotFound("This student isn't in any of your sessions");
};

/** Reads and checks a new note from a request body. */
export const readNote = (body: any) => {
    const text = typeof body?.body === "string" ? body.body.trim() : "";
    if (text.length < 2) throw new BadRequest("Write the note");
    if (text.length > NOTE_MAX) throw new BadRequest(`The note is too long (${NOTE_MAX} characters max)`);
    const category: NoteCategory = (STUDENT_NOTE_CATEGORIES as readonly string[]).includes(body?.category) ? body.category : "general";
    return { text, category, forStudent: body?.forStudent === true };
};

export type NoteRow = {
    id: string; body: string; category: NoteCategory; forStudent: boolean;
    authorRole: "teacher" | "admin"; authorName: string | null; createdAt: Date | null;
};

export const listNotes = async (studentId: string, only: { forStudent?: boolean; id?: string } = {}): Promise<NoteRow[]> => {
    const rows = await db.select({
        id: studentNotesLog.id,
        body: studentNotesLog.body,
        category: studentNotesLog.category,
        forStudent: studentNotesLog.forStudent,
        authorRole: studentNotesLog.authorRole,
        // the name as it is now; the name saved with the note if the account was removed
        authorName: sql<string | null>`COALESCE(${teachers.name}, ${admins.name}, ${studentNotesLog.authorName})`,
        createdAt: studentNotesLog.createdAt,
    })
        .from(studentNotesLog)
        .leftJoin(teachers, eq(teachers.id, studentNotesLog.teacherId))
        .leftJoin(admins, eq(admins.id, studentNotesLog.adminId))
        .where(and(
            eq(studentNotesLog.studentId, studentId),
            only.forStudent ? eq(studentNotesLog.forStudent, true) : undefined,
            only.id ? eq(studentNotesLog.id, only.id) : undefined,
        ))
        .orderBy(desc(studentNotesLog.createdAt));
    return rows.map((r) => ({ ...r, forStudent: Boolean(r.forStudent) }));
};

export const addNote = async (studentId: string, author: Author, note: ReturnType<typeof readNote>) => {
    await studentExists(studentId);
    const [who] = author.role === "teacher"
        ? await db.select({ name: teachers.name }).from(teachers).where(eq(teachers.id, author.id)).limit(1)
        : await db.select({ name: admins.name }).from(admins).where(eq(admins.id, author.id)).limit(1);
    const id = randomUUID();
    await db.insert(studentNotesLog).values({
        id, studentId, authorRole: author.role,
        teacherId: author.role === "teacher" ? author.id : null,
        adminId: author.role === "admin" ? author.id : null,
        authorName: who?.name ?? null,
        category: note.category, forStudent: note.forStudent, body: note.text,
        createdAt: new Date(), // the app's clock, as the other times are saved (not the database server's own zone)
    });
    const [saved] = await listNotes(studentId, { id });
    return saved;
};

// ── Timeline ────────────────────────────────────────────────────────────────

export type TimelineEvent = {
    at: string | null;
    kind: "note" | "admin_note" | "attended" | "absent" | "rating" | "free_sessions" | "plan" | "cancel_request" | "payment";
    title: string;
    detail?: string | null;
    by?: string | null;
    tone?: "success" | "danger" | "warning" | "info" | "brand" | "neutral";
    category?: NoteCategory;
    forStudent?: boolean;
};

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null);

/** A Cairo wall-clock time ("YYYY-MM-DD" + "HH:MM[:SS]") as an ISO instant (Egypt's offset, summer time included). */
const cairoIso = (day: string | null, time: string | null) => {
    if (!day) return null;
    const guess = new Date(`${day}T${String(time || "00:00:00").slice(0, 8).padEnd(8, ":00")}Z`);
    if (Number.isNaN(guess.getTime())) return null;
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
        timeZone: "Africa/Cairo", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(guess).map((x) => [x.type, x.value]));
    const asCairo = Date.UTC(+p.year, +p.month - 1, +p.day, +(p.hour === "24" ? 0 : p.hour), +p.minute, +p.second);
    return new Date(guess.getTime() - (asCairo - guess.getTime())).toISOString();
};
const PLAN_STATUS: Record<string, string> = {
    pending_admin_review: "waiting for the admin",
    plan_proposed: "proposed to the student",
    accepted: "accepted by the student",
    rejected: "rejected by the student",
    cancelled: "cancelled",
};

/** Sessions the student is in: directly, or through a group (minus the ones admin cancelled for them). */
const enrolledSessions = (studentId: string) => or(
    sql`EXISTS (SELECT 1 FROM session_users su WHERE su.session_id = ${sessions.id} AND su.student_id = ${studentId})`,
    sql`(EXISTS (SELECT 1 FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id
                 WHERE sg.session_id = ${sessions.id} AND gs.student_id = ${studentId})
         AND NOT EXISTS (SELECT 1 FROM student_cancel_requests cr WHERE cr.session_id = ${sessions.id} AND cr.student_id = ${studentId} AND cr.status = 'accepted'))`,
);

export const buildTimeline = async (studentId: string, viewer: "admin" | "teacher") => {
    const [student] = await db.select({ id: Student.id, liveBalance: Student.livebalance }).from(Student).where(eq(Student.id, studentId)).limit(1);
    if (!student) throw new NotFound("Student not found");
    const { stamp, today } = cairoNow();

    const [noteRows, oldNotes, enrolled, attendance, ratings, grants, plans, cancels, paid] = await Promise.all([
        listNotes(studentId),
        db.select({ title: notes.title, content: notes.content, createdAt: notes.createdAt }).from(notes)
            .where(eq(notes.studentId, studentId)).orderBy(desc(notes.createdAt)),
        db.select({ id: sessions.id, date: sessions.sessionDate, to: sessions.timeTo, status: sessions.status })
            .from(sessions).where(enrolledSessions(studentId)),
        db.select({
            status: sessionAttendance.status, joinedAt: sessionAttendance.joinedAt,
            name: sessions.name, date: sessions.sessionDate, from: sessions.timeFrom, teacher: teachers.name, sessionStatus: sessions.status,
        })
            .from(sessionAttendance)
            .innerJoin(sessions, eq(sessions.id, sessionAttendance.sessionId))
            .leftJoin(teachers, eq(teachers.id, sessions.teacherId))
            .where(eq(sessionAttendance.studentId, studentId)),
        db.select({ stars: teacherStudentRatings.stars, comment: teacherStudentRatings.comment, at: teacherStudentRatings.createdAt, name: sessions.name, teacher: teachers.name })
            .from(teacherStudentRatings)
            .innerJoin(sessions, eq(sessions.id, teacherStudentRatings.sessionId))
            .leftJoin(teachers, eq(teachers.id, teacherStudentRatings.teacherId))
            .where(eq(teacherStudentRatings.studentId, studentId)),
        db.select({ n: studentFreeSessions.sessions, reason: studentFreeSessions.reason, at: studentFreeSessions.createdAt, by: admins.name })
            .from(studentFreeSessions).leftJoin(admins, eq(admins.id, studentFreeSessions.givenBy))
            .where(eq(studentFreeSessions.studentId, studentId)),
        db.select({
            id: studentAvailabilityPlans.id, title: studentAvailabilityPlans.title, status: studentAvailabilityPlans.status,
            createdAt: studentAvailabilityPlans.createdAt, proposedAt: studentAvailabilityPlans.proposedAt, respondedAt: studentAvailabilityPlans.respondedAt,
            sessions: sql<number>`(SELECT COUNT(*) FROM ${studentPlanSessions} WHERE ${studentPlanSessions.planId} = ${studentAvailabilityPlans.id})`,
        })
            .from(studentAvailabilityPlans).where(eq(studentAvailabilityPlans.studentId, studentId)).orderBy(desc(studentAvailabilityPlans.createdAt)),
        db.select({ status: studentCancelRequests.status, reason: studentCancelRequests.reason, at: studentCancelRequests.createdAt, name: sessions.name })
            .from(studentCancelRequests).innerJoin(sessions, eq(sessions.id, studentCancelRequests.sessionId))
            .where(eq(studentCancelRequests.studentId, studentId)),
        viewer === "admin"
            ? db.select({ amount: payment.amount, purpose: payment.purpose, at: payment.createdAt, packageName: packages.name })
                .from(payment).leftJoin(packages, eq(packages.id, payment.packageId))
                .where(and(eq(payment.studentId, studentId), eq(payment.status, "completed"), eq(payment.isDeleted, false)))
            : Promise.resolve([] as { amount: number; purpose: string; at: Date | null; packageName: string | null }[]),
    ]);

    const events: TimelineEvent[] = [];
    noteRows.forEach((n) => events.push({
        at: iso(n.createdAt), kind: "note", title: n.body, by: n.authorName, category: n.category, forStudent: n.forStudent,
        detail: n.authorRole === "teacher" ? "Teacher" : "Admin", tone: n.forStudent ? "brand" : "neutral",
    }));
    oldNotes.forEach((n) => events.push({ at: iso(n.createdAt), kind: "admin_note", title: n.title || "Admin note", detail: n.content, tone: "neutral" }));
    attendance.filter((a) => a.sessionStatus !== "cancelled").forEach((a) => events.push({
        // the class's own Cairo time: when the student joined, else when the class started
        at: a.joinedAt ? cairoIso(String(a.joinedAt).slice(0, 10), String(a.joinedAt).slice(11, 19)) : cairoIso(ymd(a.date) || null, String(a.from ?? "")),
        kind: a.status === "present" ? "attended" : "absent",
        title: `${a.status === "present" ? "Attended" : "Absent from"} “${a.name}”`, by: a.teacher, detail: ymd(a.date) || null,
        tone: a.status === "present" ? "success" : "danger",
    }));
    ratings.forEach((r) => events.push({
        at: iso(r.at), kind: "rating", title: `Rated ${r.stars}/5 in “${r.name}”`, detail: r.comment, by: r.teacher,
        tone: r.stars >= 4 ? "success" : r.stars <= 2 ? "danger" : "warning",
    }));
    grants.forEach((g) => events.push({
        at: iso(g.at), kind: "free_sessions", title: `${g.n} free session${g.n === 1 ? "" : "s"} given`, detail: g.reason, by: g.by, tone: "info",
    }));
    plans.forEach((p) => {
        events.push({ at: iso(p.createdAt), kind: "plan", title: `Study plan requested: ${p.title}`, tone: "info" });
        if (p.proposedAt) events.push({ at: iso(p.proposedAt), kind: "plan", title: `Study plan proposed: ${p.title}`, detail: `${Number(p.sessions) || 0} sessions`, tone: "info" });
        if (p.respondedAt) events.push({ at: iso(p.respondedAt), kind: "plan", title: `Study plan ${PLAN_STATUS[p.status] || p.status}: ${p.title}`, tone: p.status === "accepted" ? "success" : "warning" });
    });
    cancels.forEach((c) => events.push({
        at: iso(c.at), kind: "cancel_request", title: `Asked to cancel “${c.name}” — ${c.status}`, detail: c.reason, tone: c.status === "accepted" ? "warning" : "neutral",
    }));
    paid.forEach((p) => events.push({
        at: iso(p.at), kind: "payment", title: p.purpose === "purchase" ? `Bought ${p.packageName || "a package"}` : "Wallet recharged", detail: `${p.amount} EGP`, tone: "success",
    }));
    events.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));

    const live = enrolled.filter((s) => s.status !== "cancelled");
    const ended = (s: (typeof live)[number]) => { const d = ymd(s.date); return !!d && `${d} ${String(s.to ?? "23:59:59").slice(0, 8)}` < stamp; };
    const counted = attendance.filter((a) => a.sessionStatus !== "cancelled");
    const present = counted.filter((a) => a.status === "present").length;
    const absent = counted.filter((a) => a.status === "absent").length;
    const dates = live.map((s) => ymd(s.date)).filter(Boolean).sort();
    const plan = plans[0];
    const trial = noteRows.filter((n) => n.category === "trial");
    const planNote = noteRows.find((n) => n.category === "plan"); // newest "Curriculum plan" note

    return {
        summary: {
            sessions: {
                total: live.length,
                done: live.filter(ended).length,
                upcoming: live.filter((s) => !ended(s)).length,
                attended: present,
                absent,
                rate: present + absent ? Math.round((present / (present + absent)) * 100) : null,
                first: dates[0] || null,
                last: dates.filter((d) => d <= today).pop() || null,
            },
            liveBalance: student.liveBalance,
            freeSessions: grants.reduce((n, g) => n + Number(g.n || 0), 0),
            plan: plan ? { title: plan.title, status: plan.status, statusText: PLAN_STATUS[plan.status] || plan.status, sessions: Number(plan.sessions) || 0 } : null,
            trial: trial.length ? { at: iso(trial[trial.length - 1].createdAt), note: trial[0].body } : null,
            planNote: planNote ? { at: iso(planNote.createdAt), note: planNote.body, by: planNote.authorName } : null,
            notes: noteRows.length + oldNotes.length,
        },
        events,
    };
};
