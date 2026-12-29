import { Router } from "express";
import {
    createDiagnosticExam,
    getAllDiagnosticExams,
    getDiagnosticExamById,
    updateDiagnosticExam,
    deleteDiagnosticExam,
    getSelection,
    getAllDiagnosticExamsbyCourseId
} from "../../controllers/admin/diagnosticExam";
import { catchAsync } from "../../utils/catchAsync";
import { generateDiagnosticExams, getDiagnosticResults, getDiagnosticAttemptReportAdmin, resetDiagnosticAttempt, previewDiagnosticBank } from "../../controllers/admin/diagnosticTools";
import { requirePermission } from "../../middlewares/requirePermission";

const router = Router();

router.post("/", requirePermission("diagnostic_exams", "Add"), catchAsync(createDiagnosticExam));
router.get("/", requirePermission("diagnostic_exams", "View"), catchAsync(getAllDiagnosticExams));
router.get("/selection", requirePermission("diagnostic_exams", "View"), catchAsync(getSelection));
// build tests from the question bank, results of a test, one student's full report, take a test again
router.get("/generate/preview", requirePermission("diagnostic_exams", "View"), catchAsync(previewDiagnosticBank));
router.post("/generate", requirePermission("diagnostic_exams", "Add"), catchAsync(generateDiagnosticExams));
router.get("/attempts/:attemptId/report", requirePermission("diagnostic_exams", "View"), catchAsync(getDiagnosticAttemptReportAdmin));
router.delete("/attempts/:attemptId", requirePermission("diagnostic_exams", "Edit"), catchAsync(resetDiagnosticAttempt));
router.get("/:id/results", requirePermission("diagnostic_exams", "View"), catchAsync(getDiagnosticResults));
router.get("/:id", requirePermission("diagnostic_exams", "View"), catchAsync(getDiagnosticExamById));
router.put("/:id", requirePermission("diagnostic_exams", "Edit"), catchAsync(updateDiagnosticExam));
router.delete("/:id", requirePermission("diagnostic_exams", "Delete"), catchAsync(deleteDiagnosticExam));
router.get("/course/:courseId", requirePermission("diagnostic_exams", "View"), catchAsync(getAllDiagnosticExamsbyCourseId));

export default router;
