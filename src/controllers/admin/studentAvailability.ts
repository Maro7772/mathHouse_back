// A student's free times, set by an admin from the student's profile.
//
// The free times are the admin's own weekly time slots (Live → Time Slots) that the student can come in. They are kept
// the same way as when the student sends them himself: a study plan (student_availability_plans) with one row per slot
// (student_availability_slots), waiting for the admin to add sessions in those times (Planner / Study Plans).
//   GET /api/admin/student/:id/availability  → the admin's active slots (by day) + which ones the student has now
//   PUT /api/admin/student/:id/availability  { slotIds: string[] } → the student's free times become exactly these
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    adminAvailabilitySlots,
    studentAvailabilityPlans,
    studentAvailabilitySlots,
    DAYS_OF_WEEK,
} from "../../models/schema/admin/StudentAvailabilityPlan";
import { Student } from "../../models/schema/admin/Student";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";

/** the plan that holds the student's free times now: the newest one that isn't cancelled */
const currentPlan = async (studentId: string) => {
    const [plan] = await db.select().from(studentAvailabilityPlans)
        .where(and(eq(studentAvailabilityPlans.studentId, studentId), ne(studentAvailabilityPlans.status, "cancelled")))
        .orderBy(desc(studentAvailabilityPlans.createdAt))
        .limit(1);
    return plan ?? null;
};

const dayIndex = (d: string | null) => DAYS_OF_WEEK.indexOf(d as any);

export const getStudentAvailability = async (req: Request, res: Response) => {
    const { id } = req.params;
    const [student] = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, id)).limit(1);
    if (!student) throw new NotFound("Student not found");

    const slots = await db.select({
        id: adminAvailabilitySlots.id, dayOfWeek: adminAvailabilitySlots.dayOfWeek,
        timeFrom: adminAvailabilitySlots.timeFrom, timeTo: adminAvailabilitySlots.timeTo,
    }).from(adminAvailabilitySlots).where(eq(adminAvailabilitySlots.isActive, true))
        .orderBy(asc(adminAvailabilitySlots.timeFrom));
    slots.sort((a, b) => dayIndex(a.dayOfWeek) - dayIndex(b.dayOfWeek) || String(a.timeFrom).localeCompare(String(b.timeFrom)));

    const plan = await currentPlan(id);
    const chosen = plan
        ? await db.select({
            id: studentAvailabilitySlots.id, adminSlotId: studentAvailabilitySlots.adminSlotId,
            dayOfWeek: studentAvailabilitySlots.dayOfWeek, timeFrom: studentAvailabilitySlots.timeFrom, timeTo: studentAvailabilitySlots.timeTo,
        }).from(studentAvailabilitySlots).where(eq(studentAvailabilitySlots.planId, plan.id))
        : [];

    return SuccessResponse(res, {
        message: "Student free times",
        slots,
        plan: plan ? { id: plan.id, title: plan.title, status: plan.status, createdAt: plan.createdAt } : null,
        selectedSlotIds: chosen.map(s => s.adminSlotId).filter(Boolean),
        // times the student picked that aren't one of the active slots any more (a slot was removed or turned off)
        otherTimes: chosen.filter(s => !s.adminSlotId || !slots.some(x => x.id === s.adminSlotId)),
    });
};

export const setStudentAvailability = async (req: Request, res: Response) => {
    const { id } = req.params;
    const slotIds: string[] = Array.isArray(req.body?.slotIds) ? [...new Set<string>(req.body.slotIds.map(String))] : [];
    if (!Array.isArray(req.body?.slotIds)) throw new BadRequest("slotIds must be a list of time slot ids");

    const [student] = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, id)).limit(1);
    if (!student) throw new NotFound("Student not found");

    const found = slotIds.length
        ? await db.select().from(adminAvailabilitySlots)
            .where(and(inArray(adminAvailabilitySlots.id, slotIds), eq(adminAvailabilitySlots.isActive, true)))
        : [];
    if (found.length !== slotIds.length) throw new BadRequest("One or more of the chosen times aren't active time slots any more — reload and try again.");

    const plan = await currentPlan(id);

    // no times: the waiting plan is cancelled (an accepted one, with its sessions, is left as it is)
    if (!slotIds.length) {
        if (plan && plan.status !== "accepted") {
            await db.update(studentAvailabilityPlans).set({ status: "cancelled" }).where(eq(studentAvailabilityPlans.id, plan.id));
        }
        return SuccessResponse(res, { message: "The student's free times were cleared", planId: null });
    }

    await db.transaction(async (tx) => {
        let planId = plan?.id ?? null;
        // a plan already accepted (sessions agreed) stays as it was; the new times start a new plan
        if (!plan || plan.status === "accepted") {
            planId = randomUUID();
            await tx.insert(studentAvailabilityPlans).values({
                id: planId, studentId: id, title: "Free times (set by admin)", notes: null, status: "pending_admin_review",
            });
        } else {
            await tx.delete(studentAvailabilitySlots).where(eq(studentAvailabilitySlots.planId, planId!));
            // changed times: the plan waits for sessions again
            if (plan.status === "plan_proposed" || plan.status === "rejected") {
                await tx.update(studentAvailabilityPlans).set({ status: "pending_admin_review" }).where(eq(studentAvailabilityPlans.id, planId!));
            }
        }
        await tx.insert(studentAvailabilitySlots).values(found.map(s => ({
            id: randomUUID(), planId: planId!, adminSlotId: s.id, dayOfWeek: s.dayOfWeek, specificDate: null,
            timeFrom: s.timeFrom, timeTo: s.timeTo,
        })));
    });

    return SuccessResponse(res, { message: `Saved ${slotIds.length} free time${slotIds.length === 1 ? "" : "s"} for the student` });
};
