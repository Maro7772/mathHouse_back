// Admin → Reports → Student accounts: every student who uses live sessions, what they really paid and what the
// system still counts as free, so the admin can record the real payments and the reports show paid, not free.
//
// The reports (reportPages.ts → liveMoney / liveCharges, utils/studentLiveBalance.ts) count a session as PAID when the
// student has a completed live payment with an amount above 0 that covers it; everything else they used came from
// free balance (sessions admin gave, a 0 EGP package, or balance typed by hand). This page fills that gap:
//   GET    /api/admin/reports/accounts                          → rows + totals + courses + payment methods
//   POST   /api/admin/reports/accounts/:studentId/payments      → record a payment the student made (date, amount,
//          course, sessions) — optionally remove the free records, count "attended with 0 balance" as paid and set
//          the sessions left. It does NOT add sessions by itself: the admin types how many are left.
//   POST   /api/admin/reports/accounts/:studentId/free/convert  → one free grant / free package becomes a paid purchase
//   DELETE /api/admin/reports/accounts/:studentId/free          → remove that student's free records (balance unchanged)
//   DELETE /api/admin/reports/accounts/free                     → remove every student's free records (balance unchanged)
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { sql, SQL } from "drizzle-orm";
import { db } from "../../models/connection";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { saleMoney } from "./sellToStudent";
import { WALLET_METHOD_ID } from "../../utils/walletPay";
import { cairoNow } from "../../utils/cairoTime";
import { assistantScope } from "../../utils/assistants";
import { samePhone } from "../../utils/phone";
import { parents } from "../../models/schema";

type Row = Record<string, any>;
const rows = async (q: SQL, tx: any = db): Promise<Row[]> => {
    const res: any = await tx.execute(q);
    return (Array.isArray(res) ? res[0] : res?.rows) ?? [];
};
const num = (v: unknown) => (v == null ? 0 : Number(v));
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DEDUCTION_JOIN = sql.raw(`d.session_id COLLATE utf8mb4_general_ci = s.id COLLATE utf8mb4_general_ci`);
/** a completed live payment: a live package, or live sessions recorded by hand */
const LIVE_PAYMENT = sql.raw(`p.status = 'completed' AND p.isDeleted = 0 AND (p.live_sessions IS NOT NULL OR pk.type = 'live')`);

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/reports/accounts
// ─────────────────────────────────────────────────────────────────────────────
export const getStudentAccounts = async (req: Request, res: Response) => {
    const mine = await assistantScope(req);
    const [students, pays, grants, charges, present, courseRows, allCourses, methods] = await Promise.all([
        rows(sql`SELECT st.id, st.first_name AS firstName, st.last_name AS lastName, st.nickname, st.phone, st.email,
                        st.live_balance AS liveBalance
                 FROM student st ${mine ? sql`WHERE st.assistant_id = ${mine}` : sql``}`),
        rows(sql`SELECT p.id, p.studentId, p.createdAt AS date, p.amount, p.currency, p.currency_amount AS currencyAmount,
                        COALESCE(p.live_sessions, pk.number) AS sessions, p.live_sessions AS byHand, pk.name AS packageName,
                        COALESCE(c1.name, c2.name) AS course, pm.name AS method, p.reason
                 FROM payment p
                 LEFT JOIN packages pk ON pk.id = p.packageId
                 LEFT JOIN courses c1 ON c1.id = p.course_id
                 LEFT JOIN courses c2 ON c2.id = pk.course_id
                 LEFT JOIN paymentMethod pm ON pm.id = p.paymentMethodId
                 WHERE ${LIVE_PAYMENT} AND p.studentId IS NOT NULL
                 ORDER BY p.createdAt`),
        rows(sql`SELECT f.id, f.student_id AS studentId, f.sessions, f.reason, f.created_at AS date, a.name AS givenBy
                 FROM student_free_sessions f LEFT JOIN admins a ON a.id = f.given_by ORDER BY f.created_at`),
        rows(sql`SELECT d.student_id AS studentId, SUM(d.charge_status = 'paid') AS paid,
                        SUM(d.charge_status = 'unpaid' AND s.status <> 'cancelled') AS unpaid
                 FROM session_package_deductions d JOIN sessions s ON ${DEDUCTION_JOIN} GROUP BY d.student_id`),
        rows(sql`SELECT a.student_id AS studentId, COUNT(*) AS n, MAX(a.attended_at) AS last
                 FROM session_attendance a JOIN sessions s ON s.id = a.session_id
                 WHERE a.status = 'present' AND s.status <> 'cancelled' GROUP BY a.student_id`),
        rows(sql`SELECT DISTINCT e.studentId, co.id, co.name FROM enrolledItems e JOIN courses co ON co.id = e.courseId
                 WHERE e.status IN ('active', 'expired')`),
        rows(sql`SELECT id, name FROM courses ORDER BY name`),
        rows(sql`SELECT id, name, isActive FROM paymentMethod WHERE id <> ${WALLET_METHOD_ID} ORDER BY isActive DESC, name`),
    ]);

    const group = <T extends Row>(list: T[]) => {
        const m = new Map<string, T[]>();
        list.forEach((x) => m.set(x.studentId, [...(m.get(x.studentId) || []), x]));
        return m;
    };
    const payOf = group(pays), grantOf = group(grants), courseOf = group(courseRows);
    const chargeOf = new Map(charges.map((c) => [c.studentId, c]));
    const presentOf = new Map(present.map((p) => [p.studentId, p]));

    const list = students.map((s) => {
        const ps = payOf.get(s.id) || [], gs = grantOf.get(s.id) || [];
        const paidPays = ps.filter((p) => num(p.amount) > 0), freePays = ps.filter((p) => num(p.amount) <= 0);
        const ch = chargeOf.get(s.id);
        const balance = num(s.liveBalance), used = num(ch?.paid), unpaid = num(ch?.unpaid);
        const bought = paidPays.reduce((n, p) => n + num(p.sessions), 0);
        // what the student used or still has, minus what payments cover = what the reports count as free
        const notPaid = Math.max(0, used + balance - bought);
        const freeGiven = gs.reduce((n, g) => n + num(g.sessions), 0) + freePays.reduce((n, p) => n + num(p.sessions), 0);
        const last = paidPays[paidPays.length - 1];
        const status = notPaid === 0 && unpaid === 0 ? (freeGiven ? "Paid — free records left" : "Paid") : bought ? "Partly paid" : "Not paid";
        return {
            id: s.id,
            name: `${s.firstName ?? ""} ${s.lastName ?? ""}`.trim(),
            nickname: s.nickname, phone: s.phone, email: s.email,
            courses: (courseOf.get(s.id) || []).map((c) => ({ id: c.id, name: c.name })),
            liveBalance: balance,
            used,                       // sessions charged from the balance
            unpaid,                     // attended with 0 balance (nothing charged)
            attended: num(presentOf.get(s.id)?.n),
            lastAttended: presentOf.get(s.id)?.last ?? null,
            bought,                     // sessions covered by real payments
            paidTotal: paidPays.reduce((n, p) => n + num(p.amount), 0),
            lastPayment: last ? { date: last.date, amount: num(last.amount), course: last.course } : null,
            notPaid,
            freeGiven,
            status,
            payments: paidPays.reverse().map((p) => ({
                id: p.id, date: p.date, amount: num(p.amount), currency: p.currency, currencyAmount: p.currencyAmount == null ? null : Number(p.currencyAmount),
                sessions: num(p.sessions), name: p.byHand != null ? "Recorded by admin" : p.packageName, course: p.course, method: p.method, reason: p.reason,
            })),
            free: [
                ...gs.map((g) => ({ kind: "grant", id: g.id, sessions: num(g.sessions), date: g.date, name: "Free sessions from admin", reason: g.reason, by: g.givenBy, course: null })),
                ...freePays.map((p) => ({ kind: "package", id: p.id, sessions: num(p.sessions), date: p.date, name: p.packageName || "Free package", reason: p.reason, by: null, course: p.course })),
            ].sort((a, b) => new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime()),
        };
    })
        // only students who use live sessions
        .filter((s) => s.liveBalance > 0 || s.used > 0 || s.unpaid > 0 || s.attended > 0 || s.payments.length || s.free.length)
        .sort((a, b) => b.notPaid + b.unpaid - (a.notPaid + a.unpaid) || a.name.localeCompare(b.name));

    const totals = {
        students: list.length,
        paid: list.filter((s) => s.status.startsWith("Paid")).length,
        needPayment: list.filter((s) => !s.status.startsWith("Paid")).length,
        notPaidSessions: list.reduce((n, s) => n + s.notPaid + s.unpaid, 0),
        freeRecords: list.reduce((n, s) => n + s.free.length, 0),
        freeRecordStudents: list.filter((s) => s.free.length).length,
        recorded: list.reduce((n, s) => n + s.paidTotal, 0),
    };
    return SuccessResponse(res, {
        totals, students: list, today: cairoNow().today,
        courses: allCourses.map((c) => ({ id: c.id, name: c.name })),
        paymentMethods: methods.map((m) => ({ id: m.id, name: m.name, isActive: Boolean(num(m.isActive)) })),
    });
};

// ─────────────────────────────────────────────────────────────────────────────
// shared checks
// ─────────────────────────────────────────────────────────────────────────────
async function studentOf(id: string) {
    const [st] = await rows(sql`SELECT id, first_name AS firstName, last_name AS lastName, parent_phone AS parentPhone, live_balance AS liveBalance FROM student WHERE id = ${id}`);
    if (!st) throw new NotFound("Student not found");
    return st;
}
function dateOf(v: unknown) {
    const d = String(v ?? "").trim();
    if (!ISO.test(d) || Number.isNaN(new Date(`${d}T12:00:00`).getTime())) throw new BadRequest("Choose the payment date");
    if (d > cairoNow().today) throw new BadRequest("The payment date can't be in the future");
    if (d < "2015-01-01") throw new BadRequest("Check the payment date");
    return `${d} 12:00:00`; // midday, so the day never moves with time zones
}
async function moneyOf(body: any) {
    const amount = Number(body?.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) throw new BadRequest("Write the amount the student paid (more than 0)");
    return saleMoney(amount, body?.currency);
}
async function methodOf(id: unknown) {
    const [m] = await rows(sql`SELECT id, name FROM paymentMethod WHERE id = ${String(id ?? "")} AND id <> ${WALLET_METHOD_ID}`);
    if (!m) throw new BadRequest("Choose how the student paid");
    return m;
}
async function courseOf(id: unknown) {
    const [c] = await rows(sql`SELECT id, name FROM courses WHERE id = ${String(id ?? "")}`);
    if (!c) throw new BadRequest("Choose the course");
    return c;
}
async function parentIdOf(parentPhone: string | null) {
    if (!parentPhone) return null;
    const [p] = await db.select({ id: parents.id }).from(parents).where(samePhone(parents.phoneNumber, parentPhone)).limit(1);
    return p?.id ?? null;
}
const adminName = (req: Request) => String((req as any).user?.name || "admin");

/** Remove a student's free records: admin grants are deleted, 0 EGP live packages are marked deleted. Balance unchanged. */
async function removeFree(tx: any, studentId: string | null) {
    const who = studentId ? sql`AND student_id = ${studentId}` : sql``;
    const whoP = studentId ? sql`AND p.studentId = ${studentId}` : sql``;
    const [g]: any = await tx.execute(sql`DELETE FROM student_free_sessions WHERE 1 = 1 ${who}`);
    const [p]: any = await tx.execute(sql`
        UPDATE payment p LEFT JOIN packages pk ON pk.id = p.packageId
        SET p.isDeleted = 1, p.deletedAt = NOW()
        WHERE ${LIVE_PAYMENT} AND p.amount <= 0 AND p.studentId IS NOT NULL ${whoP}`);
    return { grants: num(g?.affectedRows), packages: num(p?.affectedRows) };
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/reports/accounts/:studentId/payments
// { date, amount, currency?, courseId, sessions, paymentMethodId, note?, sessionsLeft?, removeFree?, chargeUnpaid? }
// ─────────────────────────────────────────────────────────────────────────────
export const recordStudentPayment = async (req: Request, res: Response) => {
    const st = await studentOf(String(req.params.studentId));
    const b = req.body || {};
    const sessions = Number(b.sessions);
    if (!Number.isInteger(sessions) || sessions < 1 || sessions > 500) throw new BadRequest("Sessions must be a whole number from 1 to 500");
    const at = dateOf(b.date);
    const money = await moneyOf(b);
    const method = await methodOf(b.paymentMethodId);
    const course = await courseOf(b.courseId);
    const hasLeft = b.sessionsLeft !== undefined && b.sessionsLeft !== null && b.sessionsLeft !== "";
    const left = hasLeft ? Number(b.sessionsLeft) : null;
    if (hasLeft && (!Number.isInteger(left) || left! < 0 || left! > 1000)) throw new BadRequest("Sessions left must be a whole number (0 or more)");
    const note = typeof b.note === "string" ? b.note.trim().slice(0, 80) : "";
    const reason = `Recorded by admin ${adminName(req)}: ${sessions} live sessions — ${course.name} — ${money.label}${note ? ` — ${note}` : ""}`.slice(0, 255);
    const parentId = await parentIdOf(st.parentPhone);
    const id = randomUUID();

    const done = await db.transaction(async (tx) => {
        await tx.execute(sql`
            INSERT INTO payment (id, amount, paymentMethodId, studentId, parentId, status, source, purpose, packageId,
                                 includedAnswers, currency, currency_amount, live_sessions, course_id, reason, isDeleted, createdAt)
            VALUES (${id}, ${money.egp}, ${method.id}, ${st.id}, ${parentId}, 'completed', 'student', 'purchase', NULL,
                    0, ${money.currency}, ${String(money.currencyAmount)}, ${sessions}, ${course.id}, ${reason}, 0, ${at})`);
        const removed = b.removeFree ? await removeFree(tx, st.id) : { grants: 0, packages: 0 };
        let charged = 0;
        if (b.chargeUnpaid) {
            const [r]: any = await tx.execute(sql`
                UPDATE session_package_deductions d JOIN sessions s ON ${DEDUCTION_JOIN}
                SET d.charge_status = 'paid'
                WHERE d.student_id = ${st.id} AND d.charge_status = 'unpaid' AND s.status <> 'cancelled'`);
            charged = num(r?.affectedRows);
        }
        if (hasLeft) await tx.execute(sql`UPDATE student SET live_balance = ${left} WHERE id = ${st.id}`);
        return { removed, charged };
    });

    const parts = [`Payment recorded: ${sessions} sessions, ${money.label}`];
    if (done.removed.grants + done.removed.packages) parts.push(`${done.removed.grants + done.removed.packages} free record(s) removed`);
    if (done.charged) parts.push(`${done.charged} session(s) attended with 0 balance now count as paid`);
    if (hasLeft && left !== num(st.liveBalance)) parts.push(`sessions left ${num(st.liveBalance)} → ${left}`);
    return SuccessResponse(res, { message: parts.join(" · "), paymentId: id, ...done }, 201);
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/reports/accounts/:studentId/free/convert
// { kind: "grant" | "package", id, date, amount, currency?, paymentMethodId, courseId (grant) }
// The free sessions become a purchase the student paid for. The balance doesn't change.
// ─────────────────────────────────────────────────────────────────────────────
export const convertFreeToPaid = async (req: Request, res: Response) => {
    const st = await studentOf(String(req.params.studentId));
    const b = req.body || {};
    const at = dateOf(b.date);
    const money = await moneyOf(b);
    const method = await methodOf(b.paymentMethodId);
    const who = adminName(req);

    if (b.kind === "package") {
        const [p] = await rows(sql`
            SELECT p.id, pk.name, COALESCE(p.live_sessions, pk.number) AS sessions FROM payment p LEFT JOIN packages pk ON pk.id = p.packageId
            WHERE p.id = ${String(b.id ?? "")} AND p.studentId = ${st.id} AND ${LIVE_PAYMENT} AND p.amount <= 0`);
        if (!p) throw new NotFound("This free package isn't on the student's account any more");
        const reason = `Recorded by admin ${who}: was a free package, paid ${money.label} — ${p.name ?? `${p.sessions} sessions`}`.slice(0, 255);
        await db.execute(sql`
            UPDATE payment SET amount = ${money.egp}, currency = ${money.currency}, currency_amount = ${String(money.currencyAmount)},
                   paymentMethodId = ${method.id}, reason = ${reason}, createdAt = ${at}
            WHERE id = ${p.id}`);
        return SuccessResponse(res, { message: `${p.name ?? "The package"} (${num(p.sessions)} sessions) is now paid: ${money.label}` });
    }
    if (b.kind === "grant") {
        const [g] = await rows(sql`SELECT id, sessions, reason FROM student_free_sessions WHERE id = ${String(b.id ?? "")} AND student_id = ${st.id}`);
        if (!g) throw new NotFound("These free sessions aren't on the student's account any more");
        const course = await courseOf(b.courseId);
        const sessions = num(g.sessions);
        const reason = `Recorded by admin ${who}: ${sessions} free sessions now paid — ${course.name} — ${money.label}`.slice(0, 255);
        const parentId = await parentIdOf(st.parentPhone);
        await db.transaction(async (tx) => {
            await tx.execute(sql`
                INSERT INTO payment (id, amount, paymentMethodId, studentId, parentId, status, source, purpose, packageId,
                                     includedAnswers, currency, currency_amount, live_sessions, course_id, reason, isDeleted, createdAt)
                VALUES (${randomUUID()}, ${money.egp}, ${method.id}, ${st.id}, ${parentId}, 'completed', 'student', 'purchase', NULL,
                        0, ${money.currency}, ${String(money.currencyAmount)}, ${sessions}, ${course.id}, ${reason}, 0, ${at})`);
            await tx.execute(sql`DELETE FROM student_free_sessions WHERE id = ${g.id}`);
        });
        return SuccessResponse(res, { message: `${sessions} free session${sessions === 1 ? "" : "s"} now paid: ${money.label}` });
    }
    throw new BadRequest("Choose which free item to turn into a payment");
};

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /admin/reports/accounts/:studentId/free   and   DELETE /admin/reports/accounts/free (everyone)
// ─────────────────────────────────────────────────────────────────────────────
export const removeStudentFree = async (req: Request, res: Response) => {
    const st = await studentOf(String(req.params.studentId));
    const r = await db.transaction((tx) => removeFree(tx, st.id));
    return SuccessResponse(res, { message: `${r.grants + r.packages} free record(s) removed — sessions left unchanged`, ...r });
};
export const removeAllFree = async (req: Request, res: Response) => {
    if (req.body?.confirm !== "REMOVE") throw new BadRequest("Confirm to remove every free record");
    const r = await db.transaction((tx) => removeFree(tx, null));
    return SuccessResponse(res, { message: `${r.grants + r.packages} free record(s) removed from every student — sessions left unchanged`, ...r });
};
