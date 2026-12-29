import { Router } from "express";
import { adminAddNote, adminListNotes, adminTimeline } from "../../controllers/studentNotes";
import { catchAsync } from "../../utils/catchAsync";
import { requirePermission } from "../../middlewares/requirePermission";

/** Notes from teachers and admins on a student (append-only: no edit or delete) and the student's timeline. */
const router = Router();

router.get("/:studentId", requirePermission("students", "View"), catchAsync(adminListNotes));
router.post("/:studentId", requirePermission("students", "Edit"), catchAsync(adminAddNote));
router.get("/:studentId/timeline", requirePermission("students", "View"), catchAsync(adminTimeline));

export default router;
