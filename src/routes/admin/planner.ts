import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { requirePermission } from "../../middlewares/requirePermission";
import { validate } from "../../middlewares/validation";
import {
    getTimetable, getFreeAt, getPlannerOptions, getCourseLessons, createPlannerSession, buildPlan, approvePlanSession, dispatchSessions, getPlanBudget, getPlanGroupSessions, getWaitingStudents, setStudentPlannerActive, getStudentDay, getStudentsFreeAt } from "../../controllers/admin/planner";
import {
    plannerCreateSessionSchema, plannerBuildPlanSchema, plannerDispatchSchema,
} from "../../validation/admin/planner";

// Admin → Live → Planner. Mounted at /admin/planner.
const router = Router();

router.get("/waiting", requirePermission("availability_plans", "View"), catchAsync(getWaitingStudents));
router.put("/students/:id/active", requirePermission("availability_plans", "Edit"), catchAsync(setStudentPlannerActive));
router.get("/timetable", requirePermission("sessions", "View"), catchAsync(getTimetable));
router.get("/options", requirePermission("sessions", "View"), catchAsync(getPlannerOptions));
router.get("/courses/:courseId/lessons", requirePermission("sessions", "View"), catchAsync(getCourseLessons));
router.get("/free", requirePermission("sessions", "View"), catchAsync(getFreeAt));
router.get("/student-day", requirePermission("sessions", "View"), catchAsync(getStudentDay));
router.get("/students-free", requirePermission("sessions", "View"), catchAsync(getStudentsFreeAt));
router.post("/sessions", requirePermission("sessions", "Add"), validate(plannerCreateSessionSchema), catchAsync(createPlannerSession));
router.post("/sessions/:id/approve", requirePermission("sessions", "Edit"), catchAsync(approvePlanSession));
router.post("/dispatch", requirePermission("sessions", "Edit"), validate(plannerDispatchSchema), catchAsync(dispatchSessions));
router.get("/plans/:planId/budget", requirePermission("availability_plans", "View"), catchAsync(getPlanBudget));
router.get("/plans/:planId/group-sessions", requirePermission("availability_plans", "View"), catchAsync(getPlanGroupSessions));
router.post("/plans/:planId/build", requirePermission("availability_plans", "Edit"), validate(plannerBuildPlanSchema), catchAsync(buildPlan));

export default router;
