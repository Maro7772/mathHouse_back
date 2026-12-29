// Teacher → a student's score sheet: the same sheet admin sees (every lesson with attendance, the lesson's H.W quizzes
// with scores, exams and extra homework), read-only, for a student the teacher teaches.
import { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { NotFound, UnauthorizedError } from "../../Errors";
import { getLessonAttendance } from "../admin/lessonAttendance";
import { getStudentQuizReports, getStudentExamReports, getStudentDiagnosticExamReports } from "../user/reports";
import { getMyExtraHomework } from "../user/ExtraHomework";

/** True when the student is (directly or through a group) in one of the teacher's sessions that isn't cancelled. */
export async function teacherTeachesStudent(teacherId: string, studentId: string) {
    const [rows] = await db.execute(sql`
        SELECT 1 AS ok FROM sessions s
        WHERE s.teacher_id = ${teacherId} AND s.status <> 'cancelled'
          AND (EXISTS (SELECT 1 FROM session_users su WHERE su.session_id = s.id AND su.student_id = ${studentId})
               OR EXISTS (SELECT 1 FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id
                          WHERE sg.session_id = s.id AND gs.student_id = ${studentId}))
        LIMIT 1`) as any;
    return Array.isArray(rows) && rows.length > 0;
}

/** GET /api/teacher/students/:studentId/score-sheet */
export const getStudentScoreSheet = async (req: Request, res: Response) => {
    const teacherId = req.user?.id;
    if (!teacherId) throw new UnauthorizedError("Not authenticated");
    const { studentId } = req.params;
    if (!(await teacherTeachesStudent(teacherId, studentId))) throw new NotFound("This student isn't in any of your sessions");
    req.params.id = studentId;
    return getLessonAttendance(req, res);
};

type Handler = (req: Request, res: Response) => Promise<any> | any;

/** Runs the student's own report (the student "Subjects / EXAM / Diagnose" pages) for a student the teacher
 *  teaches, read-only, with the mistakes visible (like admin). */
const asMyStudent = (fn: Handler): Handler => async (req, res) => {
    const teacherId = req.user?.id;
    if (!teacherId) throw new UnauthorizedError("Not authenticated");
    const { studentId } = req.params;
    if (!(await teacherTeachesStudent(teacherId, studentId))) throw new NotFound("This student isn't in any of your sessions");
    const studentReq = Object.create(req, {
        user: { value: { ...(req as any).user, id: studentId, role: "student" } },
        adminView: { value: true },
        query: { value: { ...req.query } },
    });
    return fn(studentReq, res);
};

/** GET /api/teacher/students/:studentId/report/quizzes — the student's Subjects sheet (lessons, attendance, quizzes) */
export const getStudentQuizSheet = asMyStudent(getStudentQuizReports);
/** GET /api/teacher/students/:studentId/report/exams */
export const getStudentExamSheet = asMyStudent(getStudentExamReports);
/** GET /api/teacher/students/:studentId/report/diagnostic-exam */
export const getStudentDiagnosticSheet = asMyStudent(getStudentDiagnosticExamReports);
/** GET /api/teacher/students/:studentId/extra-homework — shown as Quiz 3–4 of each lesson */
export const getStudentExtraHomeworkSheet = asMyStudent(getMyExtraHomework);
