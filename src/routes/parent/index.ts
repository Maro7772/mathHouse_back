// routes/parent/index.ts — the MathsHouse parent portal API (/api/parent)
//
//   POST  /auth/login                          { identifier: email or phone, password }
//   GET   /me                                  parent + children (summary each) + unread notifications
//   PUT   /profile                             { name }
//   PUT   /profile/password                    { currentPassword, newPassword }
//   GET   /notifications    PATCH /notifications/read
//   /children/:childId/…                       the child's own student endpoints, run AS the child (see ALLOWED):
//                                              read-only, plus buying a sessions package / topping up the wallet
//                                              with a transfer receipt (the admin approves it, as for the student)
//   GET   /children/:childId/teacher-feedback  what teachers wrote after each session
import { Router, Request, Response, NextFunction } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { authenticated } from "../../middlewares/authenticated";
import { authorizeRoles } from "../../middlewares/authorized";
import { NotFound } from "../../Errors";
import {
    parentLogin, getMe, getTeacherFeedback, listParentNotifications, markParentNotificationsRead,
    changeParentPassword, updateParentProfile, asOwnChild,
} from "../../controllers/parent/portal";
import dashboardRouter from "../user/dashboard";
import profileRouter from "../user/profile";
import walletRouter from "../user/wallet";
import paymentRouter from "../user/payment";
import attendsRouter from "../user/Attends";
import packagesRouter from "../user/packages";
import examsRouter from "../user/exams";
import diagnosticExamRouter from "../user/diagnosticExams";
import quizzesRouter from "../user/Quizzes";
import reportsRouter from "../user/reports";
import sessionRatingRouter from "../user/SessionRating";
import extraHomeworkRouter from "../user/ExtraHomework";
import availabilityPlanRouter from "../user/availabilityPlan";
import enrollmentRouter from "../user/enrollmant";
import currencyRouter from "../user/currency";

/** Only these requests reach a student router; anything else is "not found" (a parent never starts a quiz, joins…). */
const only = (...allowed: string[]) => {
    const rules = allowed.map((a) => {
        const [method, path] = a.split(" ");
        const re = new RegExp(`^${path.replace(/:[^/]+/g, "[^/]+").replace(/\/$/, "")}/?$`);
        return { method, re };
    });
    return (req: Request, _res: Response, next: NextFunction) => {
        const ok = rules.some((r) => r.method === req.method && r.re.test(req.path));
        ok ? next() : next(new NotFound("Not available in the parent portal"));
    };
};

const child = Router({ mergeParams: true });
child.get("/teacher-feedback", catchAsync(getTeacherFeedback));
child.use("/dashboard", only("GET /"), dashboardRouter);
child.use("/profile", only("GET /"), profileRouter);
child.use("/sessions", only("GET /upcoming", "GET /history", "GET /cancel-requests", "GET /:sessionId"), attendsRouter);
child.use("/session-ratings", only("GET /"), sessionRatingRouter);
child.use("/extra-homework", only("GET /"), extraHomeworkRouter);
child.use("/quizzes", only("GET /remaining-homework", "GET /attempts/:attemptId/result"), quizzesRouter);
child.use("/reports", only("GET /quizzes", "GET /exams", "GET /diagnostic-exam"), reportsRouter);
child.use("/exams", only("GET /attempts"), examsRouter);
child.use("/diagnostic-exams", only("GET /attempts", "GET /attempts/:attemptId/review", "GET /attempts/:attemptId/recommendations", "GET /attempts/:attemptId/report"), diagnosticExamRouter);
child.use("/availability-plans", only("GET /"), availabilityPlanRouter);
child.use("/enrollment", only("GET /my-purchases"), enrollmentRouter);
child.use("/packages", only("GET /"), packagesRouter);
child.use("/currencies", only("GET /"), currencyRouter);
// money: the same requests the child makes from the student site — a receipt the admin checks and approves
child.use("/wallet", only("GET /balance", "GET /transactions", "POST /recharge"), walletRouter);
child.use("/payment", only("GET /package-buy/history", "GET /payment-methods", "POST /package-buy"), paymentRouter);

const router = Router();
router.post("/auth/login", catchAsync(parentLogin));
router.use(authenticated, authorizeRoles("parent"));
router.get("/me", catchAsync(getMe));
router.put("/profile", catchAsync(updateParentProfile));
router.put("/profile/password", catchAsync(changeParentPassword));
router.get("/notifications", catchAsync(listParentNotifications));
router.patch("/notifications/read", catchAsync(markParentNotificationsRead));
router.use("/children/:childId", asOwnChild, child);

export default router;
