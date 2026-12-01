// Admin → Students → Content & attendance: the student's own Reports (Subjects | EXAM | Diagnose), exactly as
// the student dashboard shows them — same controllers, run for the student in the URL — with mistakes always
// visible to admin.
import { Request, Response } from "express";
import { getStudentQuizReports, getStudentExamReports, getStudentDiagnosticExamReports } from "../user/reports";

type Handler = (req: Request, res: Response) => Promise<any>;

/** Runs a student report controller as the student :id (admin view). */
const asStudent = (fn: Handler): Handler => (req, res) => {
    const studentReq = Object.create(req, {
        user: { value: { ...(req as any).user, id: req.params.id, role: "student" } },
        adminView: { value: true },
    });
    return fn(studentReq, res);
};

export const getStudentQuizReportAsAdmin = asStudent(getStudentQuizReports);
export const getStudentExamReportAsAdmin = asStudent(getStudentExamReports);
export const getStudentDiagnosticReportAsAdmin = asStudent(getStudentDiagnosticExamReports);
