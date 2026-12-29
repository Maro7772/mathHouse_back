// Lessons a student attended: present in a (not cancelled) session on that lesson, or marked present by the admin
// on the lesson sheet. An attended lesson is the student's: it shows on the score sheet and its homework is theirs
// (Remaining H.W, the quizzes), even when the enrollment row is missing or ran out.
import { and, eq, inArray, ne, desc } from "drizzle-orm";
import { db } from "../models/connection";
import { sessions, sessionLessons, sessionAttendance, lessons } from "../models/schema";
import { studentLessonAttendance as lessonSheet } from "../models/schema/admin/lessonAttendance";
import { checkAccess } from "./accessControl";

/** lessonId → when the student last attended it (null when only the admin's sheet says so). */
export async function attendedLessonMap(
    studentId: string,
    opts: { lessonIds?: string[]; courseId?: string } = {},
): Promise<Map<string, Date | null>> {
    const out = new Map<string, Date | null>();
    if (opts.lessonIds && opts.lessonIds.length === 0) return out;
    const fromSessions = await db
        .select({ lessonId: sessionLessons.lessonId, attendedAt: sessionAttendance.attendedAt, date: sessions.sessionDate })
        .from(sessionAttendance)
        .innerJoin(sessions, eq(sessions.id, sessionAttendance.sessionId))
        .innerJoin(sessionLessons, eq(sessionLessons.sessionId, sessionAttendance.sessionId))
        .innerJoin(lessons, eq(lessons.id, sessionLessons.lessonId))
        .where(and(
            eq(sessionAttendance.studentId, studentId),
            eq(sessionAttendance.status, "present"),
            ne(sessions.status, "cancelled"),
            opts.lessonIds ? inArray(sessionLessons.lessonId, opts.lessonIds) : undefined,
            opts.courseId ? eq(lessons.courseId, opts.courseId) : undefined,
        ))
        .orderBy(desc(sessions.sessionDate));
    for (const r of fromSessions) {
        if (!r.lessonId || out.has(r.lessonId)) continue;
        const at = r.attendedAt || r.date;
        out.set(r.lessonId, at ? new Date(at as any) : null);
    }
    const fromSheet = await db
        .select({ lessonId: lessonSheet.lessonId })
        .from(lessonSheet)
        .innerJoin(lessons, eq(lessons.id, lessonSheet.lessonId))
        .where(and(
            eq(lessonSheet.studentId, studentId),
            eq(lessonSheet.status, "present"),
            opts.lessonIds ? inArray(lessonSheet.lessonId, opts.lessonIds) : undefined,
            opts.courseId ? eq(lessons.courseId, opts.courseId) : undefined,
        ));
    for (const r of fromSheet) if (r.lessonId && !out.has(r.lessonId)) out.set(r.lessonId, null);
    return out;
}

/** The homework (quizzes) of a lesson: open to a student who owns it or who attended it. */
export async function canDoHomework(
    studentId: string,
    ids: { courseId?: string; chapterId?: string; lessonId?: string; semesterId?: string },
): Promise<boolean> {
    if (await checkAccess(studentId, ids)) return true;
    if (!ids.lessonId) return false;
    return (await attendedLessonMap(studentId, { lessonIds: [ids.lessonId] })).size > 0;
}
