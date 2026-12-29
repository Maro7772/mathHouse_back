import { Request, Response } from "express";
import { SuccessResponse } from "../utils/response";
import { UnauthorizedError } from "../Errors";
import { addNote, buildTimeline, listNotes, readNote, requireTeacherOfStudent } from "../utils/studentNotes";

/* Student notes (append-only: add, never edit or delete) and the student's timeline.
   Teachers: only students in their own sessions. Admins: any student. Students: the notes meant for them. */

const userId = (req: Request) => {
    if (!req.user?.id) throw new UnauthorizedError("Not authenticated");
    return req.user.id;
};
const studentParam = (req: Request) => String(req.params.studentId);
const added = (note: { forStudent: boolean }) => (note.forStudent ? "Note added — the student can see it" : "Note added");

// ── Teacher ──────────────────────────────────────────────────────────────────
export const teacherListNotes = async (req: Request, res: Response) => {
    await requireTeacherOfStudent(userId(req), studentParam(req));
    return SuccessResponse(res, { notes: await listNotes(studentParam(req)) });
};
export const teacherAddNote = async (req: Request, res: Response) => {
    const teacherId = userId(req);
    await requireTeacherOfStudent(teacherId, studentParam(req));
    const note = await addNote(studentParam(req), { role: "teacher", id: teacherId }, readNote(req.body));
    return SuccessResponse(res, { message: added(note), note }, 201);
};
export const teacherTimeline = async (req: Request, res: Response) => {
    await requireTeacherOfStudent(userId(req), studentParam(req));
    return SuccessResponse(res, await buildTimeline(studentParam(req), "teacher"));
};

// ── Admin ────────────────────────────────────────────────────────────────────
export const adminListNotes = async (req: Request, res: Response) =>
    SuccessResponse(res, { notes: await listNotes(studentParam(req)) });
export const adminAddNote = async (req: Request, res: Response) => {
    const note = await addNote(studentParam(req), { role: "admin", id: userId(req) }, readNote(req.body));
    return SuccessResponse(res, { message: added(note), note }, 201);
};
export const adminTimeline = async (req: Request, res: Response) =>
    SuccessResponse(res, await buildTimeline(studentParam(req), "admin"));

// ── Student ──────────────────────────────────────────────────────────────────
/** GET /api/user/notes/from-teachers — the notes teachers / admins wrote for this student (read only) */
export const studentListNotes = async (req: Request, res: Response) => {
    const rows = await listNotes(userId(req), { forStudent: true });
    return SuccessResponse(res, { notes: rows.map(({ id, body, authorRole, authorName, createdAt }) => ({ id, body, authorRole, authorName, createdAt })) });
};
