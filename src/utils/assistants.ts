// Assistants: admins with the "Assistant" role. Each follows a set of students (student.assistant_id).
// An assistant sees only their own students (student list, profiles, progress, risk zone). Admins who can manage
// assistants (the "assistants" module) — and super admins — see everyone.
//
// Risk zone: a student is "at risk" for
//   • "parents"     — added by hand (talkative / aggressive parents), priority chosen by the assistant (student_risks)
//   • "low_balance" — automatic: 3, 2, 1 or 0 live sessions left, for students who use live sessions (same rule as the
//                     finance report's 0-1-2-3 countdown). Priority from the balance: 0–1 high, 2 medium, 3 low.
//                     Worked out every time from the balance, so it leaves by itself when sessions are added.
import { Request } from "express";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../models/connection";
import { admins, roles, Student, studentRisks } from "../models/schema";
import { safeParsePermissions, mergePermissions } from "../middlewares/requirePermission";

export const ASSISTANT_ROLE_ID = "a5515a47-0000-4000-8000-00000000a551";
export const isAssistantRoleName = (name: string | null | undefined) => /^\s*assistants?\s*$/i.test(String(name ?? ""));

export type Priority = "high" | "medium" | "low";
export const PRIORITY_RANK: Record<Priority, number> = { high: 0, medium: 1, low: 2 };
export const LOW_BALANCE_LIMIT = 3;
export const lowBalancePriority = (left: number): Priority => (left <= 1 ? "high" : left === 2 ? "medium" : "low");

/** The Assistant role's id (the fixed one, or any role named "Assistant"). */
export async function assistantRoleIds(): Promise<string[]> {
    const rows = await db.select({ id: roles.id, name: roles.name }).from(roles);
    return rows.filter((r) => r.id === ASSISTANT_ROLE_ID || isAssistantRoleName(r.name)).map((r) => r.id);
}

/** Every assistant account (active or not). */
export async function listAssistantAdmins() {
    const roleIds = await assistantRoleIds();
    if (!roleIds.length) return [];
    return db.select({ id: admins.id, name: admins.name, email: admins.email, phoneNumber: admins.phoneNumber, status: admins.status })
        .from(admins).where(and(inArray(admins.roleId, roleIds), eq(admins.type, "admin")));
}

/** Is this admin id an assistant? */
export async function isAssistant(adminId: string | null | undefined): Promise<boolean> {
    if (!adminId) return false;
    const roleIds = await assistantRoleIds();
    if (!roleIds.length) return false;
    const [a] = await db.select({ id: admins.id }).from(admins)
        .where(and(eq(admins.id, adminId), inArray(admins.roleId, roleIds), eq(admins.type, "admin")));
    return !!a;
}

/**
 * The assistant the signed-in admin is limited to, or null when they see every student
 * (super admin, any admin who isn't an assistant, or an assistant who was also given the "assistants" module).
 * Cached on the request.
 */
export async function assistantScope(req: Request): Promise<string | null> {
    const r = req as any;
    if (r.__assistantScope !== undefined) return r.__assistantScope;
    let scope: string | null = null;
    const id = r.user?.id;
    if (id && r.user?.role !== "teacher") {
        const [row] = await db.select({ id: admins.id, type: admins.type, roleId: admins.roleId, perms: admins.permissions, roleName: roles.name, rolePerms: roles.permissions })
            .from(admins).leftJoin(roles, eq(roles.id, admins.roleId)).where(eq(admins.id, id));
        if (row && row.type !== "super_admin" && (row.roleId === ASSISTANT_ROLE_ID || isAssistantRoleName(row.roleName))) {
            const perms = mergePermissions(safeParsePermissions(row.rolePerms), safeParsePermissions(row.perms));
            const managesAssistants = perms.some((p) => p.module === "assistants" && (p.actions ?? []).includes("View"));
            if (!managesAssistants) scope = row.id;
        }
    }
    r.__assistantScope = scope;
    return scope;
}

/** May the signed-in admin see / act on this student? (true for everyone not limited to their own students) */
export async function canSeeStudent(req: Request, studentId: string): Promise<boolean> {
    const scope = await assistantScope(req);
    if (!scope) return true;
    const [s] = await db.select({ a: Student.assistantId }).from(Student).where(eq(Student.id, studentId));
    return !!s && s.a === scope;
}

export type RiskEntry = {
    id: string;               // the student_risks row id, or "low_balance:<studentId>"
    studentId: string;
    reason: "parents" | "low_balance";
    priority: Priority;
    note: string | null;
    automatic: boolean;
    addedBy: string | null;
    since: any;
    liveBalance: number;
};

/** Risk-zone entries of these students (both reasons), highest priority first. */
export async function riskEntries(studentIds: string[]): Promise<RiskEntry[]> {
    if (!studentIds.length) return [];
    const out: RiskEntry[] = [];
    for (let i = 0; i < studentIds.length; i += 1000) {
        const ids = studentIds.slice(i, i + 1000);
        const [manual, balances] = await Promise.all([
            db.select({ id: studentRisks.id, studentId: studentRisks.studentId, reason: studentRisks.reason, priority: studentRisks.priority,
                note: studentRisks.note, since: studentRisks.createdAt, addedBy: admins.name, live: Student.livebalance })
                .from(studentRisks).innerJoin(Student, eq(Student.id, studentRisks.studentId)).leftJoin(admins, eq(admins.id, studentRisks.addedBy))
                .where(inArray(studentRisks.studentId, ids)),
            // live sessions left 3, 2, 1, 0 — only students who use live sessions (charged, attended, or have some left)
            db.select({ studentId: Student.id, live: Student.livebalance }).from(Student)
                .where(and(inArray(Student.id, ids), sql`${Student.livebalance} <= ${LOW_BALANCE_LIMIT}`,
                    or(sql`${Student.livebalance} > 0`,
                        sql`EXISTS (SELECT 1 FROM session_package_deductions d WHERE d.student_id COLLATE utf8mb4_general_ci = ${Student.id} COLLATE utf8mb4_general_ci)`,
                        sql`EXISTS (SELECT 1 FROM session_attendance a WHERE a.student_id = ${Student.id})`))),
        ]);
        manual.forEach((m) => out.push({
            id: m.id, studentId: m.studentId, reason: "parents", priority: (m.priority as Priority) in PRIORITY_RANK ? m.priority as Priority : "high",
            note: m.note ?? null, automatic: false, addedBy: m.addedBy ?? null, since: m.since, liveBalance: Number(m.live ?? 0),
        }));
        balances.forEach((b) => {
            const left = Math.max(0, Number(b.live ?? 0));
            out.push({
                id: `low_balance:${b.studentId}`, studentId: b.studentId, reason: "low_balance", priority: lowBalancePriority(left),
                note: `${left} live session${left === 1 ? "" : "s"} left`, automatic: true, addedBy: null, since: null, liveBalance: left,
            });
        });
    }
    return out.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.liveBalance - b.liveBalance);
}
