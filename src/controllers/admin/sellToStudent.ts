// Admin → a student's profile → "Sell": a course, chapter or lesson at ANY price the admin types (0 allowed).
// It records a completed payment for that price (so it shows in Payments / Finance / Reports, marked "Sold by admin …")
// and opens the content for the plan's duration (+ optional extra days). Packages: purchasePackageForStudent takes
// the same optional { amount, note } (controllers/admin/student.ts).
//   GET  /api/admin/student/:id/sell-options?type=course|chapter|lesson&itemId=…  → { item, plans, paymentMethods, owned }
//   POST /api/admin/student/:id/sell  { type, itemId, priceId?, extraDays?, amount, paymentMethodId, note? }
import { Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { and, eq } from "drizzle-orm";
import { db } from "../../models/connection";
import { Student, courses, chapters, lessons, enrolledItems, prices, paymentMethod, payment, parents } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { NotFound } from "../../Errors/NotFound";
import { BadRequest } from "../../Errors/BadRequest";
import { samePhone } from "../../utils/phone";
import { currencyRates, convertAmount } from "../../utils/region";

/** EGP for 1 USD (Settings → Currencies); null when a rate is missing. */
export async function egpPerUsd() {
    const v = convertAmount(1, "USD", "EGP", await currencyRates());
    return v == null ? null : Math.round(v * 100) / 100;
}

/** A sale the admin types in EGP or USD. The payment's `amount` is always EGP (reports / finance are in EGP);
 *  a USD sale records currency "USD" + the dollars typed, and amount = their EGP value at today's rate. */
export async function saleMoney(amount: number, currencyRaw: unknown) {
    const currency = String(currencyRaw || "EGP").toUpperCase() === "USD" ? "USD" : "EGP";
    if (currency === "EGP") return { currency, currencyAmount: amount, egp: Math.round(amount), label: `${amount} EGP` };
    const rate = await egpPerUsd();
    if (!rate) throw new BadRequest("The USD → EGP rate is missing — set it in Settings → Currencies");
    const egp = Math.round(amount * rate);
    return { currency, currencyAmount: amount, egp, label: `$${amount} (≈ ${egp} EGP)` };
}

type Kind = "course" | "chapter" | "lesson";
const KINDS: Kind[] = ["course", "chapter", "lesson"];

/** The item and the course / chapter it sits in (to know when the student already has it through a bigger item). */
async function itemOf(type: Kind, itemId: string) {
    if (type === "course") {
        const [c] = await db.select({ id: courses.id, name: courses.name }).from(courses).where(eq(courses.id, itemId));
        return c ? { id: c.id, name: c.name, courseId: c.id, chapterId: null as string | null } : null;
    }
    if (type === "chapter") {
        const [c] = await db.select({ id: chapters.id, name: chapters.name, courseId: chapters.courseId }).from(chapters).where(eq(chapters.id, itemId));
        return c ? { id: c.id, name: c.name, courseId: c.courseId as string, chapterId: c.id } : null;
    }
    const [l] = await db.select({ id: lessons.id, name: lessons.name, courseId: lessons.courseId, chapterId: lessons.chapterId }).from(lessons).where(eq(lessons.id, itemId));
    return l ? { id: l.id, name: l.name, courseId: l.courseId as string, chapterId: l.chapterId as string } : null;
}

/** Does the student already have open access to it (directly, or through its course / chapter)? */
async function ownedBy(studentId: string, type: Kind, item: NonNullable<Awaited<ReturnType<typeof itemOf>>>) {
    const rows = await db.select().from(enrolledItems).where(and(eq(enrolledItems.studentId, studentId), eq(enrolledItems.status, "active")));
    const live = rows.filter((e) => !e.expiresAt || new Date(e.expiresAt) > new Date());
    const course = live.some((e) => e.courseId === item.courseId && !e.chapterId && !e.lessonId);
    const chapter = !!item.chapterId && live.some((e) => e.chapterId === item.chapterId && !e.lessonId);
    const lesson = type === "lesson" && live.some((e) => e.lessonId === item.id);
    return course ? "the whole course" : chapter && type !== "course" ? "this chapter" : lesson ? "this lesson" : null;
}

const readType = (v: unknown): Kind => {
    const t = String(v ?? "") as Kind;
    if (!KINDS.includes(t)) throw new BadRequest("Choose a course, chapter or lesson");
    return t;
};

/** GET …/sell-options — the item, its price plans (normal price + duration) and the payment methods to choose from. */
export const getSellOptions = async (req: Request, res: Response) => {
    const studentId = String(req.params.id);
    const type = readType(req.query.type);
    const item = await itemOf(type, String(req.query.itemId ?? ""));
    if (!item) throw new NotFound("Item not found");
    const [plans, methods, owned] = await Promise.all([
        db.select({ id: prices.id, label: prices.durationLabel, days: prices.durationDays, price: prices.totalPriceEgp, priceUsd: prices.totalPriceUsd, isDefault: prices.isDefault })
            .from(prices).where(and(eq(prices.targetType, type), eq(prices.targetId, item.id))),
        db.select({ id: paymentMethod.id, name: paymentMethod.name }).from(paymentMethod).where(eq(paymentMethod.isActive, true)),
        ownedBy(studentId, type, item),
    ]);
    const rate = await egpPerUsd();
    return SuccessResponse(res, {
        item: { type, id: item.id, name: item.name },
        plans: plans.map((p) => ({ ...p, price: Number(p.price ?? 0), priceUsd: Number(p.priceUsd ?? 0) })).sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.days - b.days),
        paymentMethods: methods,
        egpPerUsd: rate, // to show "≈ N EGP" under a USD price
        owned, // "the whole course" | "this chapter" | "this lesson" | null
    });
};

/** POST …/sell — sell it to the student at the admin's price, and open it. */
export const sellContent = async (req: Request, res: Response) => {
    const studentId = String(req.params.id);
    const type = readType(req.body?.type);
    const item = await itemOf(type, String(req.body?.itemId ?? ""));
    if (!item) throw new NotFound("Item not found");

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new BadRequest("Write the price (0 or more)");
    if (amount > 10_000_000) throw new BadRequest("That price is too high");
    const paymentMethodId = String(req.body?.paymentMethodId ?? "");
    if (!paymentMethodId) throw new BadRequest("Choose the payment method");
    const money = await saleMoney(amount, req.body?.currency);
    const extraDays = Math.max(0, Math.floor(Number(req.body?.extraDays) || 0));
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 150) : "";

    const [student] = await db.select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname, parentphone: Student.parentphone })
        .from(Student).where(eq(Student.id, studentId));
    if (!student) throw new NotFound("Student not found");
    const [method] = await db.select({ id: paymentMethod.id, name: paymentMethod.name }).from(paymentMethod)
        .where(and(eq(paymentMethod.id, paymentMethodId), eq(paymentMethod.isActive, true)));
    if (!method) throw new BadRequest("That payment method isn't active");

    const owned = await ownedBy(studentId, type, item);
    if (owned) throw new BadRequest(`${student.firstname} already has ${owned} open — nothing to sell`);

    // the plan sets the duration (the default one when none is chosen); no plan → open with no end (or the extra days)
    const priceId = req.body?.priceId ? String(req.body.priceId) : null;
    const [plan] = await db.select({ id: prices.id, days: prices.durationDays, label: prices.durationLabel, price: prices.totalPriceEgp, priceUsd: prices.totalPriceUsd }).from(prices)
        .where(priceId
            ? and(eq(prices.id, priceId), eq(prices.targetType, type), eq(prices.targetId, item.id))
            : and(eq(prices.targetType, type), eq(prices.targetId, item.id), eq(prices.isDefault, true)))
        .limit(1);
    if (priceId && !plan) throw new BadRequest("That plan isn't for this item");
    const days = (plan ? Math.floor(Number(plan.days) || 0) : 0) + extraDays;
    const expiresAt = days > 0 ? new Date(Date.now() + days * 86400000) : null;

    let parentId: string | null = null;
    if (student.parentphone) {
        const [p] = await db.select({ id: parents.id }).from(parents).where(samePhone(parents.phoneNumber, student.parentphone)).limit(1);
        parentId = p?.id ?? null;
    }

    const admin = String((req as any).user?.name || "admin");
    const usd = money.currency === "USD";
    const normal = plan ? Number((usd ? plan.priceUsd : plan.price) ?? 0) : null;
    const normalText = normal == null ? "" : usd ? `$${normal}` : `${normal} EGP`;
    const reason = `Sold by admin ${admin}: ${type} "${item.name}" for ${money.label}${normal != null && normal !== amount ? ` (normal ${normalText})` : ""}${note ? ` — ${note}` : ""}`.slice(0, 255);

    const paymentId = uuidv4();
    await db.transaction(async (tx) => {
        await tx.insert(payment).values({
            id: paymentId, studentId, parentId, purpose: "purchase", paymentMethodId, amount: money.egp,
            source: "student", status: "completed", currency: money.currency, currencyAmount: String(money.currencyAmount), reason,
        });
        // an old (expired) row for exactly this item is opened again; otherwise a new one
        const exact = type === "course" ? eq(enrolledItems.courseId, item.id)
            : type === "chapter" ? eq(enrolledItems.chapterId, item.id) : eq(enrolledItems.lessonId, item.id);
        const old = (await tx.select({ id: enrolledItems.id, chapterId: enrolledItems.chapterId, lessonId: enrolledItems.lessonId, courseId: enrolledItems.courseId })
            .from(enrolledItems).where(and(eq(enrolledItems.studentId, studentId), exact)))
            .find((e) => (type === "course" ? !e.chapterId && !e.lessonId : type === "chapter" ? !e.lessonId : true));
        const row = { paymentId, priceId: plan?.id ?? null, expiresAt, status: "active" as const };
        if (old) await tx.update(enrolledItems).set(row).where(eq(enrolledItems.id, old.id));
        else await tx.insert(enrolledItems).values({
            id: uuidv4(), studentId, ...row,
            courseId: type === "course" ? item.id : null,
            chapterId: type === "chapter" ? item.id : null,
            lessonId: type === "lesson" ? item.id : null,
        });
    });

    return SuccessResponse(res, {
        message: `${item.name} sold to ${student.firstname} for ${money.label}`,
        paymentId,
        expiresAt,
    });
};
