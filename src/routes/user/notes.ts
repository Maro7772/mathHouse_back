import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { authorizeRoles } from "../../middlewares/authorized";
import { getStudentNotes } from "../../controllers/user/notes";
import { studentListNotes } from "../../controllers/studentNotes";

const router = Router();

router.use(authorizeRoles("student"));

// GET /user/notes
router.get("/", catchAsync(getStudentNotes));
// notes teachers / admins wrote for me (read only)
router.get("/from-teachers", catchAsync(studentListNotes));
export default router;
