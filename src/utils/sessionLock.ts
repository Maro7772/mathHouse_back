// Upcoming sessions a student can't pay for are LOCKED for them.
// An admin can book any student into a session, even with 0 live balance. The student still sees it in
// "Upcoming sessions" (date, time, teacher), but locked: no meeting link and no session files, until they
// have a live session for it.
//
// Which ones are open: a session already paid for (charged 24 h before, or marked present) is open. The rest,
// in date order, take one live session each from the balance; once the balance runs out, the later ones are locked.
// Cancelled sessions and ones whose cancel request was accepted never use the balance.
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../models/connection";
import { Student } from "../models/schema/admin/Student";
import { sessionPackageDeductions, sessionAttendance } from "../models/schema/admin/Session";
import { studentCancelRequests } from "../models/schema/admin/studentPortal";

type Item = { id: string; status?: string | null };

/** ids of the sessions (given in date order) that are locked for this student. */
export async function lockedSessionIds(studentId: string, ordered: Item[]): Promise<Set<string>> {
    const locked = new Set<string>();
    if (!ordered.length) return locked;
    const ids = ordered.map((s) => s.id);
    const [[st], charged, present, cancelled] = await Promise.all([
        db.select({ live: Student.livebalance }).from(Student).where(eq(Student.id, studentId)),
        db.select({ id: sessionPackageDeductions.sessionId, status: sessionPackageDeductions.chargeStatus }).from(sessionPackageDeductions)
            .where(and(eq(sessionPackageDeductions.studentId, studentId), inArray(sessionPackageDeductions.sessionId, ids))),
        db.select({ id: sessionAttendance.sessionId }).from(sessionAttendance)
            .where(and(eq(sessionAttendance.studentId, studentId), eq(sessionAttendance.status, "present"), inArray(sessionAttendance.sessionId, ids))),
        db.select({ id: studentCancelRequests.sessionId }).from(studentCancelRequests)
            .where(and(eq(studentCancelRequests.studentId, studentId), eq(studentCancelRequests.status, "accepted"), inArray(studentCancelRequests.sessionId, ids))),
    ]);
    const paid = new Set([...charged.filter((c) => c.status !== "unpaid").map((c) => c.id), ...present.map((p) => p.id)]);
    const off = new Set(cancelled.map((c) => c.id));
    let left = Math.max(0, Number(st?.live ?? 0));
    for (const s of ordered) {
        if (paid.has(s.id) || off.has(s.id) || s.status === "cancelled") continue;
        if (left > 0) { left--; continue; }
        locked.add(s.id);
    }
    return locked;
}
