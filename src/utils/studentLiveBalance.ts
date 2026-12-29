// Where a student's live-session balance came from, and which source each session used.
//
// Same rule as the admin reports (controllers/admin/reportPages.ts → liveCharges): every session charged
// 'paid' took one session from the balance; they're used in date order, the sessions the student PAID for
// first. Anything beyond came from free balance — a 0 EGP package or sessions admin gave (with a reason) —
// matched oldest source first; past those, balance someone set by hand. 'free' charges are Re-Explanations of
// lessons already attended (nothing taken), 'unpaid' = marked present with an empty balance (nothing taken),
// and present without any charge row = never charged.
import { and, asc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { db } from "../models/connection";
import {
    Student, payment, packages, studentFreeSessions, admins, sessionPackageDeductions, sessions, sessionAttendance,
} from "../models/schema";
import { ymd } from "./teacherSchedule";

export type ChargeKind = "bought" | "gift" | "free" | "unpaid" | "uncharged";
export type SessionCharge = { kind: ChargeKind; why: string; sourceId: string | null };
export type BalanceSource = {
    id: string; type: "purchase" | "gift_package" | "admin_gift"; date: any; sessions: number; used: number;
    name: string; amount: number | null; reason: string | null; givenBy: string | null;
};

export async function studentLiveBalance(studentId: string) {
    const [st] = await db.select({ live: Student.livebalance }).from(Student).where(eq(Student.id, studentId));

    const [buys, grants, charges, uncharged] = await Promise.all([
        // live packages, and live sessions the admin recorded by hand (no package: payment.live_sessions)
        db.select({ id: payment.id, date: payment.createdAt, amount: payment.amount,
            name: sql<string>`COALESCE(${packages.name}, CONCAT(${payment.liveSessions}, ' live sessions'))`,
            sessions: sql<number>`COALESCE(${payment.liveSessions}, ${packages.number})`, reason: payment.reason })
            .from(payment).leftJoin(packages, eq(packages.id, payment.packageId))
            .where(and(eq(payment.studentId, studentId), or(isNotNull(payment.liveSessions), eq(packages.type, "live")),
                eq(payment.status, "completed"), eq(payment.isDeleted, false)))
            .orderBy(asc(payment.createdAt)),
        db.select({ id: studentFreeSessions.id, date: studentFreeSessions.createdAt, sessions: studentFreeSessions.sessions,
            reason: studentFreeSessions.reason, givenBy: admins.name })
            .from(studentFreeSessions).leftJoin(admins, eq(admins.id, studentFreeSessions.givenBy))
            .where(eq(studentFreeSessions.studentId, studentId)).orderBy(asc(studentFreeSessions.createdAt)),
        db.select({ sessionId: sessionPackageDeductions.sessionId, status: sessionPackageDeductions.chargeStatus,
            deductedAt: sessionPackageDeductions.deductedAt, name: sessions.name, sessionStatus: sessions.status,
            day: sql<string>`DATE_FORMAT(COALESCE(${sessions.sessionDate}, ${sessions.startDate}), '%Y-%m-%d')`, timeFrom: sessions.timeFrom })
            .from(sessionPackageDeductions).innerJoin(sessions, eq(sessions.id, sessionPackageDeductions.sessionId))
            .where(eq(sessionPackageDeductions.studentId, studentId)),
        db.select({ sessionId: sessionAttendance.sessionId })
            .from(sessionAttendance).innerJoin(sessions, eq(sessions.id, sessionAttendance.sessionId))
            .where(and(eq(sessionAttendance.studentId, studentId), eq(sessionAttendance.status, "present"), ne(sessions.status, "cancelled"))),
    ]);

    // where balance came from: what he paid for, then the free sources oldest first
    const paidFor: BalanceSource[] = buys.filter(b => Number(b.amount) > 0).map(b => ({
        id: b.id, type: "purchase", date: b.date, sessions: Number(b.sessions) || 0, used: 0,
        name: b.name, amount: Number(b.amount), reason: null, givenBy: null,
    }));
    const freeSources: BalanceSource[] = [
        ...buys.filter(b => Number(b.amount) <= 0).map(b => ({
            id: b.id, type: "gift_package" as const, date: b.date, sessions: Number(b.sessions) || 0, used: 0,
            name: b.name, amount: 0, reason: String(b.reason ?? "").trim() || "0 EGP package", givenBy: null,
        })),
        ...grants.map(g => ({
            id: g.id, type: "admin_gift" as const, date: g.date, sessions: Number(g.sessions) || 0, used: 0,
            name: "Free sessions from admin", amount: null, reason: g.reason, givenBy: g.givenBy ?? null,
        })),
    ].sort((a, b) => new Date(a.date ?? 0).getTime() - new Date(b.date ?? 0).getTime());

    // a free source can only cover a session charged after it was given (paid packages are used first, as in the reports)
    const take = (list: BalanceSource[], chargedAt?: any) => {
        const at = chargedAt ? new Date(chargedAt).getTime() : null;
        const s = list.find(x => x.used < x.sessions && (at == null || !x.date || new Date(x.date).getTime() <= at + 60_000));
        if (s) s.used++;
        return s ?? null;
    };

    // paid charges in the order they used the balance (same order as the reports)
    const paid = charges.filter(c => c.status === "paid").sort((a, b) =>
        (a.day || "").localeCompare(b.day || "") || String(a.timeFrom).localeCompare(String(b.timeFrom)) ||
        new Date(a.deductedAt ?? 0).getTime() - new Date(b.deductedAt ?? 0).getTime());
    const perSession = new Map<string, SessionCharge>();
    for (const c of paid) {
        const fromPaid = take(paidFor);
        if (fromPaid) {
            perSession.set(c.sessionId, { kind: "bought", sourceId: fromPaid.id, why: `From a paid package: ${fromPaid.name} (${fromPaid.amount} EGP)` });
            continue;
        }
        const free = take(freeSources, c.deductedAt);
        perSession.set(c.sessionId, free
            ? {
                kind: "gift", sourceId: free.id,
                why: free.type === "admin_gift"
                    ? `Free session from admin${free.givenBy ? ` (${free.givenBy})` : ""}: ${free.reason}`
                    : `Free package ${free.name}${free.reason && free.reason !== "0 EGP package" ? ` — ${free.reason}` : ""}`,
            }
            : { kind: "gift", sourceId: null, why: "Free — balance added by hand, no payment or reason recorded" });
    }
    for (const c of charges) {
        if (c.status === "free") perSession.set(c.sessionId, { kind: "free", sourceId: null, why: "Free Re-Explanation — lessons he already attended, nothing taken from the balance" });
        if (c.status === "unpaid") perSession.set(c.sessionId, { kind: "unpaid", sourceId: null, why: "Attended with 0 balance — nothing taken" });
    }
    for (const u of uncharged) {
        if (!perSession.has(u.sessionId)) perSession.set(u.sessionId, { kind: "uncharged", sourceId: null, why: "Present, but never charged" });
    }

    const count = (k: ChargeKind) => [...perSession.values()].filter(v => v.kind === k).length;
    const bought = paidFor.reduce((n, s) => n + s.sessions, 0);
    const usedBought = count("bought");
    const liveBalance = Number(st?.live ?? 0);
    const remainingPaid = Math.min(liveBalance, Math.max(0, bought - usedBought));
    const totals = {
        liveBalance,
        bought,                                                                     // sessions he paid for
        giftedByPackage: freeSources.filter(s => s.type === "gift_package").reduce((n, s) => n + s.sessions, 0),
        givenByAdmin: freeSources.filter(s => s.type === "admin_gift").reduce((n, s) => n + s.sessions, 0),
        usedPaid: usedBought,
        usedFree: count("gift"),                                                    // free balance used
        freeReExplanation: count("free"),
        unpaid: count("unpaid"),
        uncharged: count("uncharged"),
        remainingPaid,                                                              // of the balance now
        remainingFree: Math.max(0, liveBalance - remainingPaid),
    };
    const sources = [...paidFor, ...freeSources].sort((a, b) => new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime());
    return { totals, sources, perSession };
}

/** Session ids → names/dates, for listing what each source paid for. */
export async function sessionLabels(ids: string[]) {
    if (!ids.length) return new Map<string, { name: string; date: string }>();
    const r = await db.select({ id: sessions.id, name: sessions.name, d: sessions.sessionDate, s: sessions.startDate })
        .from(sessions).where(inArray(sessions.id, ids));
    return new Map(r.map(x => [x.id, { name: x.name, date: ymd(x.d ?? x.s) }]));
}
