import { Router } from "express";
import { getGroupsOverview } from "../../controllers/admin/store";
import {
    createGroup, deleteGroup,
    getAllGroups, getGroupById, updateGroup, searchStudents, selectOptions
} from "../../controllers/admin/Groups";
import { catchAsync } from "../../utils/catchAsync";
import { requirePermission, requireAnyPermission } from "../../middlewares/requirePermission";

const router = Router();

router.get("/select", requirePermission("groups", "View"), catchAsync(selectOptions));
// the student picker is shared: groups, sessions, and adding / editing a parent (pick their children) all use it
router.get("/search-students", requireAnyPermission([["groups", "View"], ["students", "View"], ["parents", "View"], ["sessions", "View"]]), catchAsync(searchStudents));
router.get("/overview", requirePermission("groups", "View"), catchAsync(getGroupsOverview));
router.get("/", requirePermission("groups", "View"), catchAsync(getAllGroups));
router.get("/:id", requirePermission("groups", "View"), catchAsync(getGroupById));
router.post("/", requirePermission("groups", "Add"), catchAsync(createGroup));
router.put("/:id", requirePermission("groups", "Edit"), catchAsync(updateGroup));
router.delete("/:id", requirePermission("groups", "Delete"), catchAsync(deleteGroup));

export default router;