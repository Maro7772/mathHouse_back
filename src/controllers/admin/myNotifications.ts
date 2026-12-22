// Notes for the signed-in admin account (any admin; today only assistants get them).
//   GET   /api/admin/my-notifications        → { unread, notifications: [{ id, type, title, students, createdAt, read }] }
//   PATCH /api/admin/my-notifications/read   { ids?: string[] } → marks these (or all) read
// notifyStudentsAssigned() is called when an admin gives students to an assistant (new student / student edit).
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../models/connection";
import { adminNotifications, Student } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";

const ids = (v: string | null) => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

/** Tell an assistant that students were given to them. Nothing when the assistant did it themself.
 *  While their last "students_assigned" note is unread, the students are added to it (one note, newest time). */
export async function notifyStudentsAssigned(assistantId: string | null | undefined, studentIds: string[], byAdminId?: string | null) {
    if (!assistantId || !studentIds.length || assistantId === byAdminId) return;
    try {
        const [open] = await db.select({ id: adminNotifications.id, studentIds: adminNotifications.studentIds })
            .from(adminNotifications)
            .where(and(eq(adminNotifications.adminId, assistantId), eq(adminNotifications.type, "students_assigned"), isNull(adminNotifications.readAt)))
            .orderBy(desc(adminNotifications.createdAt)).limit(1);
        if (open) {
            const all = [...new Set([...ids(open.studentIds), ...studentIds])];
            await db.update(adminNotifications).set({ studentIds: JSON.stringify(all), byAdminId: byAdminId ?? null, createdAt: new Date() })
                .where(eq(adminNotifications.id, open.id));
        } else {
            await db.insert(adminNotifications).values({
                id: randomUUID(), adminId: assistantId, type: "students_assigned",
                studentIds: JSON.stringify([...new Set(studentIds)]), byAdminId: byAdminId ?? null,
            });
        }
    } catch (e) {
        // a note must never stop saving the student
        console.error("[admin notifications] could not notify the assistant:", (e as Error)?.message);
    }
}

/** GET /api/admin/my-notifications — the last 20 notes (only students still given to this assistant are listed). */
export const listMyNotifications = async (req: Request, res: Response) => {
    const me = String((req as any).user?.id ?? "");
    const rows = await db.select().from(adminNotifications).where(eq(adminNotifications.adminId, me))
        .orderBy(desc(adminNotifications.createdAt)).limit(20);
    const allIds = [...new Set(rows.flatMap((r) => ids(r.studentIds)))];
    const people = allIds.length
        ? await db.select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname, assistantId: Student.assistantId })
            .from(Student).where(inArray(Student.id, allIds))
        : [];
    const still = new Map(people.filter((p) => p.assistantId === me).map((p) => [p.id, `${p.firstname ?? ""} ${p.lastname ?? ""}`.trim()]));
    const list = rows.map((r) => {
        const students = ids(r.studentIds).filter((id) => still.has(id)).map((id) => ({ id, name: still.get(id)! }));
        const n = students.length;
        return {
            id: r.id, type: r.type, students, createdAt: r.createdAt, read: !!r.readAt,
            title: `${n === 1 ? "A new student was" : `${n} new students were`} added to you`,
        };
    }).filter((x) => x.students.length); // every student moved away again → nothing to say
    return SuccessResponse(res, { unread: list.filter((x) => !x.read).length, notifications: list });
};

/** PATCH /api/admin/my-notifications/read { ids? } — mark read (all when no ids) */
export const markMyNotificationsRead = async (req: Request, res: Response) => {
    const me = String((req as any).user?.id ?? "");
    const only: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
    await db.update(adminNotifications).set({ readAt: new Date() }).where(and(
        eq(adminNotifications.adminId, me), isNull(adminNotifications.readAt),
        ...(only.length ? [inArray(adminNotifications.id, only)] : []),
    ));
    return SuccessResponse(res, { message: "Marked as read" });
};
