import { Router } from "express";
import notificationsRouter from "./portal";
import { getCoach } from "../../controllers/user/coach";
import { catchAsync } from "../../utils/catchAsync";
import studentauthRoutr from "./studentauth";
import profileRouter from "./profile";
import walletRouter from "./wallet";
import paymentRouter from "./payment";
import attendsRouter from "./Attends";
import packagesRouter from "./packages";
import examsRouter from "./exams";
import dashboardRouter from "./dashboard";
import diagnosticExamRouter from "./diagnosticExams";
import quizzesRouters from "./Quizzes";
import coursesRouter from "./courses";
import categoryRouter from "./category";
import chaptersRouter from "./chapters";
import lessonsRouter from "./lessons";
import ideasRouter from "./ideas";
import enrollmentRouter from "./enrollmant";
import reportsRouter from "./reports";
import promoCodesRouter from "./promoCodes";
import sessionRatingRouter from "./SessionRating";
import extraHomeworkRouter from "./ExtraHomework";
import availabilityPlanRouter from "./availabilityPlan";
import notesRouter from "./notes";
import currencyRouter from "./currency";
import { authorizeRoles } from "../../middlewares/authorized";
import { authenticated } from "../../middlewares/authenticated";
const router = Router()
router.use("/auth", studentauthRoutr)
router.use(authenticated, authorizeRoles("student"))
router.use("/dashboard", dashboardRouter)
router.use("/profile", profileRouter)
router.use("/wallet", walletRouter)
router.use("/payment", paymentRouter)
router.use("/sessions", attendsRouter)
router.use("/session-ratings", sessionRatingRouter)
router.use("/extra-homework", extraHomeworkRouter)
router.use("/availability-plans", availabilityPlanRouter)
router.use("/packages", packagesRouter)
router.use("/exams", examsRouter)
router.use("/diagnostic-exams", diagnosticExamRouter)
router.use("/quizzes", quizzesRouters)
router.use("/category", categoryRouter)
router.use("/courses", coursesRouter)
router.use("/enrollment", enrollmentRouter)
router.use("/chapters", chaptersRouter)
router.use("/lessons", lessonsRouter)
router.use("/ideas", ideasRouter)
router.use("/reports", reportsRouter)
router.use("/promo-codes", promoCodesRouter)
router.use("/notes", notesRouter)
router.use("/currencies", currencyRouter)
router.use("/notifications", notificationsRouter)
// what the student should know or do now (toasts, "For you" on Home, the bell)
router.get("/coach", catchAsync(getCoach))
export default router

