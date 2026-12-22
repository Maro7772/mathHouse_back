// Teacher → after every session marks each student present or absent (required), and rates every student marked
// PRESENT: 1–5 stars and a comment of at least MIN_COMMENT characters (both required). A student marked absent gets
// no stars and no comment (a rating given before is removed when they're marked absent). On the teacher dashboard a window opens over every page after a session ends
// and stays until every student of that session has attendance marked and a rating. Sessions waiting: the teacher's own, not cancelled, over
// (date + end time passed, Cairo time), in the last 14 days, with students in them — and only sessions that ended
// after ratings went live (when the teacher_student_ratings table was created), so nobody is asked for old ones.
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { sessions, teacherStudentRatings } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound, UnauthorizedError } from "../../Errors";
import { cairoNow } from "../../utils/cairoTime";
import { teacherCanSeeSession } from "../../utils/sessionVisibility";
import { fetchSessionStudentsLite } from "./sessions";

/** the comment is required: at least this many characters (0 would make it optional) */
export const MIN_COMMENT = 10;
const REQUIRED_DAYS = 14;

const teacherOf = (req: Request): string => {
    if (!req.user?.id) throw new UnauthorizedError("Not authenticated");
    return req.user.id;
};
const rowsOf = (r: any) => ((Array.isArray(r) ? r[0] : r?.rows) ?? []) as any[];

/** When ratings went live: the table's creation time, as Cairo wall clock "YYYY-MM-DD HH:MM:SS" (worked out once).
 *  The database says how many seconds ago it was created, so no timezone mix-up between the database and Cairo. */
let liveSince: string | null | undefined;
async function ratingsLiveSince(): Promise<string | null> {
    if (liveSince !== undefined) return liveSince;
    try {
        const [r] = rowsOf(await db.execute(sql`
            SELECT TIMESTAMPDIFF(SECOND, CREATE_TIME, NOW()) AS ago FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'teacher_student_ratings'`));
        if (r?.ago == null) return (liveSince = null);
        const at = new Date(Date.now() - Math.max(0, Number(r.ago)) * 1000);
        liveSince = new Intl.DateTimeFormat("sv-SE", {
            timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
        }).format(at).replace("T", " ");
    } catch {
        liveSince = null;
    }
    return liveSince;
}

const sessionStart = sql`CONCAT(DATE_FORMAT(COALESCE(${sessions.sessionDate}, ${sessions.startDate}), '%Y-%m-%d'), ' ', TIME_FORMAT(${sessions.timeFrom}, '%H:%i:%s'))`;
const sessionEnd = sql`CONCAT(DATE_FORMAT(COALESCE(${sessions.sessionDate}, ${sessions.startDate}), '%Y-%m-%d'), ' ', TIME_FORMAT(${sessions.timeTo}, '%H:%i:%s'))`;

/** The teacher's sessions that are over and (maybe) still need ratings: oldest first. */
async function endedSessions(teacherId: string, sessionId?: string) {
    const { stamp } = cairoNow();
    const since = sessionId ? null : await ratingsLiveSince();
    return db.select({
        id: sessions.id, name: sessions.name,
        date: sql<string>`DATE_FORMAT(COALESCE(${sessions.sessionDate}, ${sessions.startDate}), '%Y-%m-%d')`,
        timeFrom: sql<string>`TIME_FORMAT(${sessions.timeFrom}, '%H:%i')`,
        timeTo: sql<string>`TIME_FORMAT(${sessions.timeTo}, '%H:%i')`,
        type: sessions.sessionRelationalType,
    }).from(sessions).where(and(
        eq(sessions.teacherId, teacherId),
        sql`${sessions.status} <> 'cancelled'`,
        teacherCanSeeSession(),
        // the required window: sessions that are over; one session (the attendance window): once the class has started
        sessionId ? sql`${sessionStart} <= ${stamp}` : sql`${sessionEnd} <= ${stamp}`,
        ...(sessionId ? [eq(sessions.id, sessionId)] : [
            sql`COALESCE(${sessions.sessionDate}, ${sessions.startDate}) >= DATE_SUB(${stamp.slice(0, 10)}, INTERVAL ${REQUIRED_DAYS} DAY)`,
            ...(since ? [sql`${sessionEnd} >= ${since}`] : []),
        ]),
    )).orderBy(sql`COALESCE(${sessions.sessionDate}, ${sessions.startDate})`, sessions.timeFrom);
}

const todo = (x: { attendance: string; rating: unknown }) => x.attendance === "not_marked" || (x.attendance === "present" && !x.rating);

/** Sessions with their students and the ratings already given. */
async function withStudents(list: Awaited<ReturnType<typeof endedSessions>>) {
    if (!list.length) return [];
    const ids = list.map((s) => s.id);
    const [studentsBy, ratings] = await Promise.all([
        fetchSessionStudentsLite(ids),
        db.select({ sessionId: teacherStudentRatings.sessionId, studentId: teacherStudentRatings.studentId, stars: teacherStudentRatings.stars, comment: teacherStudentRatings.comment })
            .from(teacherStudentRatings).where(inArray(teacherStudentRatings.sessionId, ids)),
    ]);
    const rated = new Map(ratings.map((r) => [`${r.sessionId}:${r.studentId}`, { stars: r.stars, comment: r.comment }]));
    return list.map((s) => {
        const students = (studentsBy.get(s.id) || []).map((st) => ({
            id: st.id, name: st.name, avatar: st.avatar, attendance: st.attendance,
            rating: rated.get(`${s.id}:${st.id}`) ?? null,
        })).sort((a, b) => (a.attendance === "present" ? 0 : 1) - (b.attendance === "present" ? 0 : 1) || a.name.localeCompare(b.name));
        // a student still to do: attendance not marked, or marked present without a rating (absent = nothing to rate)
        return { ...s, students, missing: students.filter(todo).length };
    });
}

/** GET /api/teacher/sessions/student-ratings/pending → sessions still waiting for the teacher's ratings (oldest first) */
export const getPendingStudentRatings = async (req: Request, res: Response) => {
    const teacherId = teacherOf(req);
    const list = (await withStudents(await endedSessions(teacherId))).filter((s) => s.students.length && s.missing > 0);
    return SuccessResponse(res, { pending: list, minComment: MIN_COMMENT });
};

/** GET /api/teacher/sessions/:id/student-ratings → one ended session's students and their ratings (to rate or edit) */
export const getSessionStudentRatings = async (req: Request, res: Response) => {
    const teacherId = teacherOf(req);
    const [s] = await withStudents(await endedSessions(teacherId, String(req.params.id)));
    if (!s) throw new NotFound("Session not found, not yours, or not started yet");
    return SuccessResponse(res, { session: s, minComment: MIN_COMMENT });
};

/** PUT /api/teacher/sessions/:id/student-ratings { ratings: [{ studentId, stars 1–5, comment }] } — save (or change) the
 *  ratings of the students marked present (the page saves attendance first). Empty when everyone was absent. */
export const saveSessionStudentRatings = async (req: Request, res: Response) => {
    const teacherId = teacherOf(req);
    const sessionId = String(req.params.id);
    const [s] = await withStudents(await endedSessions(teacherId, sessionId));
    if (!s) throw new NotFound("Session not found, not yours, or not started yet");
    const items: any[] = Array.isArray(req.body?.ratings) ? req.body.ratings : [];
    const inSession = new Map(s.students.map((x) => [x.id, x]));
    const clean = items.map((it) => {
        const studentId = String(it?.studentId ?? "");
        const st = inSession.get(studentId);
        if (!st) throw new BadRequest("A student isn't in this session");
        const name = st.name;
        if (st.attendance === "absent") throw new BadRequest(`${name} is marked absent — absent students aren't rated`);
        const stars = Number(it?.stars);
        if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new BadRequest(`Give ${name} 1 to 5 stars`);
        const comment = typeof it?.comment === "string" ? it.comment.trim() : "";
        if (MIN_COMMENT && comment.length < MIN_COMMENT) throw new BadRequest(`Write a comment about ${name} (at least ${MIN_COMMENT} characters)`);
        if (comment.length > 2000) throw new BadRequest(`The comment about ${name} is too long (2000 characters at most)`);
        return { studentId, stars, comment };
    });
    if (new Set(clean.map((c) => c.studentId)).size !== clean.length) throw new BadRequest("A student is rated twice");
    // attendance first: every rated student must be marked present or absent
    const unmarked = s.students.filter((x) => x.attendance === "not_marked" && clean.some((c) => c.studentId === x.id));
    if (unmarked.length) throw new BadRequest(`Mark ${unmarked.map((x) => x.name).join(", ")} present or absent first`);

    if (clean.length) await db.transaction(async (tx) => {
        const existing = await tx.select({ id: teacherStudentRatings.id, studentId: teacherStudentRatings.studentId })
            .from(teacherStudentRatings).where(and(eq(teacherStudentRatings.sessionId, sessionId), inArray(teacherStudentRatings.studentId, clean.map((c) => c.studentId))));
        const idOf = new Map(existing.map((e) => [e.studentId, e.id]));
        for (const c of clean) {
            const id = idOf.get(c.studentId);
            if (id) await tx.update(teacherStudentRatings).set({ stars: c.stars, comment: c.comment, teacherId }).where(eq(teacherStudentRatings.id, id));
            else await tx.insert(teacherStudentRatings).values({ id: randomUUID(), sessionId, studentId: c.studentId, teacherId, stars: c.stars, comment: c.comment });
        }
    });
    const left = s.students.filter((x) => todo(x) && !clean.some((c) => c.studentId === x.id)).length;
    return SuccessResponse(res, {
        message: left ? `Saved — ${left} student${left === 1 ? "" : "s"} still to rate in this session` : "Ratings saved",
        missing: left,
    });
};
