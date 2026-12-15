import { Router } from "express";
import { getLessonById, getLessonsByChapterId, getPurchasedLessons, getMyLessonFiles } from "../../controllers/user/lessons";
import { catchAsync } from "../../utils/catchAsync";

const router = Router();

router.get("/purchased", catchAsync(getPurchasedLessons));
router.get("/files", catchAsync(getMyLessonFiles)); // Class materials: session + answers of the lessons the student has
router.get("/chapter/:chapterId", catchAsync(getLessonsByChapterId));
router.get("/:id", catchAsync(getLessonById));

export default router;
