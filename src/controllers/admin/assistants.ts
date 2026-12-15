// Users → Assistants (admins) and My students (the assistant). See utils/assistants.ts for the rules.
import { Request, Response } from "express";
import bcrypt from "bcrypt";
import { randomUUID } from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { admins, roles, Student, studentRisks, grade as gradeTable } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, ForbiddenError, NotFound } from "../../Errors";
import {
    ASSISTANT_ROLE_ID, assistantRoleIds, assistantScope, canSeeStudent, isAssistant, listAssistantAdmins,
    PRIORITY_RANK, riskEntries, type Priority,
} from "../../utils/assistants";

const num = (v: any) => Number(v ?? 0) || 0;
const PRIORITIES: Priority[] = ["high", "medium", "low"];

// ── list / options / create ─────────────────────────────────────────────
/** GET /api/admin/assistants → every assistant with how many students they follow and how many are at risk */
export const listAssistants = async (_req: Request, res: Response) => {
    const people = await listAssistantAdmins();
    const ids = people.map((p) => p.id);
    const students = ids.length ? await db.select({ id: Student.id, a: Student.assistantId }).from(Student).where(inArray(Student.assistantId, ids)) : [];
    const risks = await riskEntries(students.map((s) => s.id));
    const ownerOf = new Map(students.map((s) => [s.id, s.a!]));
    const [unassigned] = await db.select({ n: sql<number>`COUNT(*)` }).from(Student).where(sql`${Student.assistantId} IS NULL`);
    const list = people.map((p) => {
        const mine = students.filter((s) => s.a === p.id).length;
        const atRisk = new Map<string, Priority>(); // student → highest priority
        risks.filter((r) => ownerOf.get(r.studentId) === p.id).forEach((r) => {
            const cur = atRisk.get(r.studentId);
            if (!cur || PRIORITY_RANK[r.priority] < PRIORITY_RANK[cur]) atRisk.set(r.studentId, r.priority);
        });
        const by = (pr: Priority) => [...atRisk.values()].filter((x) => x === pr).length;
        return { ...p, students: mine, atRisk: atRisk.size, high: by("high"), medium: by("medium"), low: by("low") };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return SuccessResponse(res, { assistants: list, unassignedStudents: num(unassigned?.n) });
};

/** GET /api/admin/assistants/options → active assistants, for the student form */
export const assistantOptions = async (_req: Request, res: Response) => {
    const people = await listAssistantAdmins();
    return SuccessResponse(res, { assistants: people.filter((p) => p.status === "active").map((p) => ({ id: p.id, name: p.name })).sort((a, b) => a.name.localeCompare(b.name)) });
};

/** POST /api/admin/assistants { name, email, phoneNumber, password } → a new admin account with the Assistant role */
export const createAssistant = async (req: Request, res: Response) => {
    const name = String(req.body?.name ?? "").trim();
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const phoneNumber = String(req.body?.phoneNumber ?? "").trim();
    const password = String(req.body?.password ?? "");
    if (name.length < 2) throw new BadRequest("Write the assistant's name");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequest("Write a valid email");
    if (!phoneNumber) throw new BadRequest("Write the assistant's phone number");
    if (password.length < 8) throw new BadRequest("The password needs at least 8 characters");
    const [taken] = await db.select({ id: admins.id }).from(admins).where(eq(admins.email, email));
    if (taken) throw new BadRequest("An admin account with this email already exists");

    // the Assistant role (made by the 2026-12-03 SQL; created here if it's missing)
    let [roleId] = await assistantRoleIds();
    if (!roleId) {
        roleId = ASSISTANT_ROLE_ID;
        await db.insert(roles).values({
            id: roleId, name: "Assistant", status: "active",
            permissions: [
                { module: "my_students", actions: ["View", "Edit"] }, { module: "students", actions: ["View"] },
                { module: "parents", actions: ["View"] }, { module: "groups", actions: ["View"] }, { module: "sessions", actions: ["View"] },
                { module: "extra_homework", actions: ["View"] }, { module: "packages", actions: ["View"] },
            ] as any,
        });
    }
    const id = randomUUID();
    await db.insert(admins).values({ id, name, email, phoneNumber, password: await bcrypt.hash(password, 10), roleId, type: "admin", status: "active" });
    return SuccessResponse(res, { message: `${name} can now log in as an assistant`, id }, 201);
};

/** the admin account of an assistant (not a super admin, and with the Assistant role), or 404 */
async function assistantAccount(id: string) {
    const roleIds = await assistantRoleIds();
    const [a] = await db.select({ id: admins.id, name: admins.name, email: admins.email, roleId: admins.roleId, type: admins.type })
        .from(admins).where(eq(admins.id, id)).limit(1);
    if (!a || a.type === "super_admin" || !a.roleId || !roleIds.includes(a.roleId)) throw new NotFound("Assistant not found");
    return a;
}

/** PUT /api/admin/assistants/:id { name, email, phoneNumber, status: "active"|"inactive", password? } → edit an assistant
 *  (a new password, or "inactive", also ends their logins at once: utils/passwordStamp) */
export const updateAssistant = async (req: Request, res: Response) => {
    const a = await assistantAccount(String(req.params.id));
    if (a.id === req.user?.id) throw new BadRequest("You can't edit your own assistant account here");
    const name = String(req.body?.name ?? "").trim();
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const phoneNumber = String(req.body?.phoneNumber ?? "").trim();
    const status = req.body?.status;
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (name.length < 2) throw new BadRequest("Write the assistant's name");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequest("Write a valid email");
    if (!phoneNumber) throw new BadRequest("Write the assistant's phone number");
    if (status !== "active" && status !== "inactive") throw new BadRequest("Choose active or inactive");
    if (password && password.length < 8) throw new BadRequest("The new password needs at least 8 characters");
    if (email !== String(a.email).toLowerCase()) {
        const [taken] = await db.select({ id: admins.id }).from(admins).where(eq(admins.email, email));
        if (taken && taken.id !== a.id) throw new BadRequest("An admin account with this email already exists");
    }
    await db.update(admins).set({
        name, email, phoneNumber, status, updatedAt: new Date(),
        ...(password ? { password: await bcrypt.hash(password, 10) } : {}),
    }).where(eq(admins.id, a.id));
    return SuccessResponse(res, { message: `${name} was updated` });
};

/** DELETE /api/admin/assistants/:id → remove an assistant account; their students stay, without an assistant */
export const deleteAssistant = async (req: Request, res: Response) => {
    const a = await assistantAccount(String(req.params.id));
    if (a.id === req.user?.id) throw new BadRequest("You can't delete your own account");
    const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`COUNT(*)` }).from(Student).where(eq(Student.assistantId, a.id));
    await db.transaction(async (tx) => {
        await tx.update(Student).set({ assistantId: null }).where(eq(Student.assistantId, a.id));
        await tx.delete(admins).where(eq(admins.id, a.id));
    });
    const k = num(n);
    return SuccessResponse(res, { message: `${a.name} was deleted${k ? ` — ${k} student${k === 1 ? "" : "s"} now without an assistant` : ""}` });
};

// ── the board: one assistant's students, their progress and the risk zone ──
export type Range = { from: string; to: string } | null;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** ?from=YYYY-MM-DD&to=YYYY-MM-DD → a range, or null for all time */
export const readRange = (q: any): Range => {
    const from = String(q?.from ?? ""), to = String(q?.to ?? "");
    if (!from && !to) return null;
    if (!DAY.test(from) || !DAY.test(to) || from > to) throw new BadRequest("Choose a valid period (from ≤ to)");
    return { from, to };
};

/** One assistant's students with their progress (in the period, when given) and the risk zone (always now). */
export async function board(assistantId: string, range: Range = null) {
    const [who] = await db.select({ id: admins.id, name: admins.name, email: admins.email, phoneNumber: admins.phoneNumber, status: admins.status })
        .from(admins).where(eq(admins.id, assistantId));
    if (!who) throw new NotFound("Assistant not found");

    const people = await db.select({
        id: Student.id, firstname: Student.firstname, lastname: Student.lastname, nickname: Student.nickname, phone: Student.phone,
        parentphone: Student.parentphone, live: Student.livebalance, grade: gradeTable.name,
    }).from(Student).leftJoin(gradeTable, eq(gradeTable.id, Student.grade)).where(eq(Student.assistantId, assistantId));
    const ids = people.map((p) => p.id);
    const idList = sql.join(ids.map((i) => sql`${i}`), sql`, `);
    const inIds = (col: string) => sql`${sql.raw(col)} IN (${idList})`;

    const [attendance, attempts, homework, risks] = ids.length ? await Promise.all([
        // live sessions: attended / absent (cancelled sessions don't count) and the last one attended
        db.execute(sql`
            SELECT a.student_id AS studentId, SUM(a.status = 'present') AS present, SUM(a.status = 'absent') AS absent,
                   MAX(CASE WHEN a.status = 'present' THEN DATE_FORMAT(COALESCE(s.session_date, s.start_date), '%Y-%m-%d') END) AS lastAttended
            FROM session_attendance a JOIN sessions s ON s.id = a.session_id
            WHERE s.status <> 'cancelled' AND ${inIds("a.student_id")}
              ${range ? sql`AND COALESCE(s.session_date, s.start_date) BETWEEN ${range.from} AND ${range.to}` : sql``}
            GROUP BY a.student_id`),
        // quizzes: every finished attempt, oldest first (the first finished attempt of each quiz counts)
        db.execute(sql`
            SELECT qa.student_id AS studentId, qa.quiz_id AS quizId, qa.score, q.total_score AS total, q.pass_score AS pass
            FROM quiz_attempts qa JOIN quizzes q ON q.id = qa.quiz_id
            WHERE qa.status IN ('completed', 'timed_out') AND ${inIds("qa.student_id")}
              ${range ? sql`AND qa.started_at BETWEEN ${range.from + " 00:00:00"} AND ${range.to + " 23:59:59"}` : sql``}
            ORDER BY qa.started_at`),
        // extra homework: assigned, sent, graded (average score), missed (past due, not sent)
        db.execute(sql`
            SELECT hs.student_id AS studentId, COUNT(*) AS assigned, SUM(hs.status <> 'assigned') AS sent,
                   SUM(hs.score IS NOT NULL) AS graded, AVG(hs.score) AS avgScore,
                   SUM(hs.status = 'assigned' AND h.due_date IS NOT NULL AND h.due_date < NOW()) AS missed
            FROM extra_homework_students hs JOIN extra_homework h ON h.id = hs.homework_id
            WHERE ${inIds("hs.student_id")}
              -- in a period: homework due in it (or given in it, when it has no due date)
              ${range ? sql`AND COALESCE(h.due_date, hs.created_at) BETWEEN ${range.from + " 00:00:00"} AND ${range.to + " 23:59:59"}` : sql``}
            GROUP BY hs.student_id`),
        riskEntries(ids),
    ]) : [[[]], [[]], [[]], []] as any;
    const rowsOf = (r: any) => (Array.isArray(r?.[0]) ? r[0] : r) as any[];
    const att = new Map(rowsOf(attendance).map((r) => [r.studentId, r]));
    const hw = new Map(rowsOf(homework).map((r) => [r.studentId, r]));
    const firstTry = new Map<string, { pct: number; passed: boolean }[]>();
    const seen = new Set<string>();
    rowsOf(attempts).forEach((a) => {
        const k = `${a.studentId}|${a.quizId}`;
        if (seen.has(k)) return;
        seen.add(k);
        const total = num(a.total) || 100;
        const list = firstTry.get(a.studentId) || [];
        list.push({ pct: Math.round((num(a.score) / total) * 100), passed: num(a.score) >= num(a.pass ?? 50) });
        firstTry.set(a.studentId, list);
    });
    const riskOf = new Map<string, Priority>();
    (risks as Awaited<ReturnType<typeof riskEntries>>).forEach((r) => {
        const cur = riskOf.get(r.studentId);
        if (!cur || PRIORITY_RANK[r.priority] < PRIORITY_RANK[cur]) riskOf.set(r.studentId, r.priority);
    });

    const students = people.map((p) => {
        const a = att.get(p.id), h = hw.get(p.id), q = firstTry.get(p.id) || [];
        const present = num(a?.present), absent = num(a?.absent);
        return {
            id: p.id, name: `${p.firstname ?? ""} ${p.lastname ?? ""}`.trim(), nickname: p.nickname || null, grade: p.grade ?? null,
            phone: p.phone, parentPhone: p.parentphone ?? null, liveBalance: num(p.live),
            present, absent, attendanceRate: present + absent ? Math.round((present / (present + absent)) * 100) : null,
            lastAttended: a?.lastAttended ?? null,
            quizzesDone: q.length, quizzesPassed: q.filter((x) => x.passed).length,
            quizAverage: q.length ? Math.round(q.reduce((n, x) => n + x.pct, 0) / q.length) : null,
            homeworkAssigned: num(h?.assigned), homeworkSent: num(h?.sent), homeworkMissed: num(h?.missed),
            homeworkAverage: num(h?.graded) ? Math.round(num(h?.avgScore)) : null,
            risk: riskOf.get(p.id) ?? null,
        };
    }).sort((x, y) => (x.risk ? PRIORITY_RANK[x.risk] : 9) - (y.risk ? PRIORITY_RANK[y.risk] : 9) || x.name.localeCompare(y.name));

    const nameOf = new Map(students.map((s) => [s.id, s.name]));
    const withAtt = students.filter((s) => s.attendanceRate !== null);
    const withQuiz = students.filter((s) => s.quizAverage !== null);
    const atRisk = [...riskOf.values()];
    return {
        assistant: who,
        summary: {
            students: students.length,
            atRisk: atRisk.length,
            high: atRisk.filter((x) => x === "high").length,
            medium: atRisk.filter((x) => x === "medium").length,
            low: atRisk.filter((x) => x === "low").length,
            attendanceRate: withAtt.length ? Math.round(withAtt.reduce((n, s) => n + s.attendanceRate!, 0) / withAtt.length) : null,
            quizAverage: withQuiz.length ? Math.round(withQuiz.reduce((n, s) => n + s.quizAverage!, 0) / withQuiz.length) : null,
            homeworkMissed: students.reduce((n, s) => n + s.homeworkMissed, 0),
            lowBalance: (risks as any[]).filter((r) => r.reason === "low_balance").length,
        },
        students,
        risks: (risks as any[]).map((r) => ({ ...r, studentName: nameOf.get(r.studentId) ?? "" })),
    };
}

/** GET /api/admin/reports/assistants?from&to — Reports → Assistants: every assistant with each of their students'
 *  progress in the period (attendance, quizzes, homework) and the risk zone now. */
export const getAssistantsReport = async (req: Request, res: Response) => {
    const range = readRange(req.query);
    const people = await listAssistantAdmins();
    const boards = [];
    for (const p of people.sort((a, b) => a.name.localeCompare(b.name))) boards.push(await board(p.id, range));
    const [unassigned] = await db.select({ n: sql<number>`COUNT(*)` }).from(Student).where(sql`${Student.assistantId} IS NULL`);
    const all = boards.flatMap((b) => b.students);
    const withAtt = all.filter((x) => x.attendanceRate !== null), withQuiz = all.filter((x) => x.quizAverage !== null);
    return SuccessResponse(res, {
        range,
        totals: {
            assistants: boards.length,
            students: all.length,
            unassigned: num(unassigned?.n),
            atRisk: all.filter((x) => x.risk).length,
            high: all.filter((x) => x.risk === "high").length,
            attendanceRate: withAtt.length ? Math.round(withAtt.reduce((n, x) => n + x.attendanceRate!, 0) / withAtt.length) : null,
            quizAverage: withQuiz.length ? Math.round(withQuiz.reduce((n, x) => n + x.quizAverage!, 0) / withQuiz.length) : null,
            homeworkMissed: all.reduce((n, x) => n + x.homeworkMissed, 0),
        },
        assistants: boards.map((b) => ({ ...b.assistant, summary: b.summary, students: b.students, risks: b.risks })),
    });
};

/** GET /api/admin/assistants/:id/board — an admin looks at one assistant */
export const getAssistantBoard = async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!(await isAssistant(id))) throw new NotFound("This admin isn't an assistant");
    return SuccessResponse(res, await board(id));
};

/** GET /api/admin/my-students/board — the signed-in assistant's own students */
export const getMyBoard = async (req: Request, res: Response) => {
    const me = (req as any).user?.id;
    if (!(await isAssistant(me))) throw new ForbiddenError("This page is for assistants — your account doesn't have the Assistant role");
    return SuccessResponse(res, await board(me));
};

// ── risk zone (by hand: talkative / aggressive parents) ─────────────────
const readPriority = (v: any): Priority => {
    const p = String(v ?? "").toLowerCase();
    if (!PRIORITIES.includes(p as Priority)) throw new BadRequest("Choose the priority: high, medium or low");
    return p as Priority;
};
const readNote = (v: any) => {
    const n = typeof v === "string" ? v.trim() : "";
    if (n.length > 500) throw new BadRequest("The note can be up to 500 characters");
    return n || null;
};

/** POST …/risks { studentId, priority, note } — add a student to the risk zone (parents) */
export const addRisk = async (req: Request, res: Response) => {
    const studentId = String(req.body?.studentId ?? "");
    const priority = readPriority(req.body?.priority);
    const note = readNote(req.body?.note);
    const [st] = await db.select({ id: Student.id, a: Student.assistantId, name: Student.firstname }).from(Student).where(eq(Student.id, studentId));
    if (!st) throw new NotFound("Student not found");
    if (!(await canSeeStudent(req, studentId))) throw new ForbiddenError("This student isn't one of yours");
    const [existing] = await db.select({ id: studentRisks.id }).from(studentRisks)
        .where(and(eq(studentRisks.studentId, studentId), eq(studentRisks.reason, "parents")));
    if (existing) {
        await db.update(studentRisks).set({ priority, note }).where(eq(studentRisks.id, existing.id));
        return SuccessResponse(res, { message: "Already in the risk zone — priority and note updated", id: existing.id });
    }
    const id = randomUUID();
    await db.insert(studentRisks).values({ id, studentId, reason: "parents", priority, note, addedBy: (req as any).user?.id ?? null });
    return SuccessResponse(res, { message: "Added to the risk zone", id }, 201);
};

async function ownRisk(req: Request) {
    const id = String(req.params.riskId ?? "");
    if (id.startsWith("low_balance:")) throw new BadRequest("Low balance is set by the system — it leaves the risk zone when the student has more than 3 live sessions");
    const [r] = await db.select({ id: studentRisks.id, studentId: studentRisks.studentId }).from(studentRisks).where(eq(studentRisks.id, id));
    if (!r) throw new NotFound("Not in the risk zone anymore");
    if (!(await canSeeStudent(req, r.studentId))) throw new ForbiddenError("This student isn't one of yours");
    return r;
}

/** PUT …/risks/:riskId { priority, note } */
export const updateRisk = async (req: Request, res: Response) => {
    const r = await ownRisk(req);
    const set: any = {};
    if (req.body?.priority !== undefined) set.priority = readPriority(req.body.priority);
    if (req.body?.note !== undefined) set.note = readNote(req.body.note);
    if (!Object.keys(set).length) throw new BadRequest("Nothing to change");
    await db.update(studentRisks).set(set).where(eq(studentRisks.id, r.id));
    return SuccessResponse(res, { message: "Risk updated" });
};

/** DELETE …/risks/:riskId — take the student out of the risk zone (parents reason) */
export const removeRisk = async (req: Request, res: Response) => {
    const r = await ownRisk(req);
    await db.delete(studentRisks).where(eq(studentRisks.id, r.id));
    return SuccessResponse(res, { message: "Removed from the risk zone" });
};

/** The assistant scope, for other controllers (re-exported for the student routes). */
export { assistantScope };
