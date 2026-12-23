// Notes for the signed-in admin account.
//   GET   /api/admin/my-notifications        → { unread, notifications: [{ id, type, title, students, link, createdAt, read }] }
//   PATCH /api/admin/my-notifications/read   { ids?: string[] } → marks these (or all) read
// notifyStudentsAssigned() — an admin gives students to an assistant (new student / student edit) → that assistant.
// notifyParentAdded()      — someone adds a parent account → every other active admin.
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../models/connection";
import { adminNotifications, admins, parents, Student } from "../../models/schema";
import { ne } from "drizzle-orm";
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

/** Tell every active admin (not the one who did it) that a parent account was added, with the students it's for. */
export async function notifyParentAdded(parentId: string, studentIds: string[], byAdminId?: string | null) {
    try {
        const people = await db.select({ id: admins.id }).from(admins)
            .where(byAdminId ? and(eq(admins.status, "active"), ne(admins.id, byAdminId)) : eq(admins.status, "active"));
        if (!people.length) return;
        await db.insert(adminNotifications).values(people.map((a) => ({
            id: randomUUID(), adminId: a.id, type: "parent_added", refId: parentId,
            studentIds: JSON.stringify([...new Set(studentIds)]), byAdminId: byAdminId ?? null,
        })));
    } catch (e) {
        // a note must never stop saving the parent
        console.error("[admin notifications] could not tell the admins about the new parent:", (e as Error)?.message);
    }
}

/** GET /api/admin/my-notifications — the last 20 notes. "students_assigned" lists only students still given to this
 *  assistant; "parent_added" is left out once that parent account is deleted. */
export const listMyNotifications = async (req: Request, res: Response) => {
    const me = String((req as any).user?.id ?? "");
    const rows = await db.select().from(adminNotifications).where(eq(adminNotifications.adminId, me))
        .orderBy(desc(adminNotifications.createdAt)).limit(20);
    const allIds = [...new Set(rows.flatMap((r) => ids(r.studentIds)))];
    const people = allIds.length
        ? await db.select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname, assistantId: Student.assistantId })
            .from(Student).where(inArray(Student.id, allIds))
        : [];
    const nameOf = new Map(people.map((p) => [p.id, `${p.firstname ?? ""} ${p.lastname ?? ""}`.trim()]));
    const still = new Set(people.filter((p) => p.assistantId === me).map((p) => p.id));
    const parentIds = [...new Set(rows.filter((r) => r.type === "parent_added" && r.refId).map((r) => r.refId!))];
    const parentName = new Map((parentIds.length
        ? await db.select({ id: parents.id, name: parents.name }).from(parents).where(inArray(parents.id, parentIds))
        : []).map((p) => [p.id, p.name]));
    const list = rows.map((r) => {
        if (r.type === "parent_added") {
            const name = r.refId ? parentName.get(r.refId) : undefined;
            if (!name) return null; // the parent account was deleted
            const students = ids(r.studentIds).filter((id) => nameOf.has(id)).map((id) => ({ id, name: nameOf.get(id)! }));
            return {
                id: r.id, type: r.type, students, createdAt: r.createdAt, read: !!r.readAt, link: "/admin/users/parents", linkText: "Open parents",
                title: `New parent added: ${name}`,
            };
        }
        const students = ids(r.studentIds).filter((id) => still.has(id)).map((id) => ({ id, name: nameOf.get(id)! }));
        if (!students.length) return null; // every student moved away again → nothing to say
        const n = students.length;
        return {
            id: r.id, type: r.type, students, createdAt: r.createdAt, read: !!r.readAt, link: "/admin/my-students", linkText: "See my students",
            title: `${n === 1 ? "A new student was" : `${n} new students were`} added to you`,
        };
    }).filter(Boolean) as any[];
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
