import { Request, Response } from "express";
import { resolveSolutionVideo } from "../../utils/mistakes";
import { SuccessResponse } from "../../utils/response";
import { db } from "../../models/connection";
import { courses, diagnosticExam, diagnosticExamQuestions, questions, questionOptions, diagnosticExamAttempt, studentDiagnosticAnswers, rawScore, questionAnswers, lessons, chapters } from "../../models/schema";
import { Student } from "../../models/schema/admin/Student";
import { category } from "../../models/schema/admin/category";
import { NotFound } from "../../Errors";
import { and, eq, inArray, sql, desc } from "drizzle-orm";
import { randomUUID } from "crypto";
import { BadRequest } from "../../Errors";
import { isEquivalentGridInAnswer } from "../../utils/checkGridInAnswer";
import { buildDiagnosticReport } from "./diagnosticReport";

/** A late submit (no auto-submit, slow connection) is still graded when it arrives within this many minutes. */
const LATE_GRACE_MIN = 10;
export const startDiagnosticExam = async (studentId: string, examId: string) => {
    const [exam] = await db
        .select({ duration: diagnosticExam.duration, isActive: diagnosticExam.isActive })
        .from(diagnosticExam)
        .where(eq(diagnosticExam.id, examId));
    if (!exam) {
        throw new NotFound("Diagnostic exam not found");
    }
    if (!exam.isActive) throw new BadRequest("This diagnostic test isn't open right now");

    const [existingAttempt] = await db
        .select()
        .from(diagnosticExamAttempt)
        .where(
            and(
                eq(diagnosticExamAttempt.studentId, studentId),
                eq(diagnosticExamAttempt.diagnosticExamId, examId)
            )
        );

    if (existingAttempt) {
        if (existingAttempt.isCompleted) {
            throw new BadRequest("This exam attempt has already been submitted");
        }
        return { message: "Exam already in progress", attemptId: existingAttempt.id, endTime: existingAttempt.endedAt };
    }

    const now = new Date();
    const endTime = new Date(now.getTime() + exam.duration * 60 * 1000);
    const attemptId = randomUUID();

    await db.insert(diagnosticExamAttempt).values({
        id: attemptId,
        studentId: studentId,
        diagnosticExamId: examId,
        startedAt: now,
        endedAt: endTime,
    });
    return { message: "Exam started", attemptId, endTime };
};
export const submitDiagnosticExam = async (studentId: string, attemptId: string, answers: { questionId: string; answerId?: string; textValue?: string }[]) => {
    const [attempt] = await db
        .select()
        .from(diagnosticExamAttempt)
        .where(
            and(
                eq(diagnosticExamAttempt.id, attemptId),
                eq(diagnosticExamAttempt.studentId, studentId) // Ensure it belongs to the authenticated user
            )
        );

    if (!attempt) {
        throw new Error("No active exam attempt found");
    }

    if (attempt.isCompleted) {
        throw new Error("This exam attempt has already been submitted");
    }

    // Time is up (the page has no auto-submit): the answers that arrive are still graded — a late submit used to
    // score 0 with no answers saved, so the report showed nothing. Far too late (past the grace) → nothing counts.
    const now = new Date();
    const plannedEnd = attempt.endedAt ? new Date(attempt.endedAt) : null;
    const tooLate = !!plannedEnd && now.getTime() > plannedEnd.getTime() + LATE_GRACE_MIN * 60000;
    if (tooLate) answers = [];

    const [exam] = await db
        .select({
            numberOfQuestions: diagnosticExam.numberOfQuestions,
            rawScore: {
                score: rawScore.score,
                is_giftingScore: rawScore.is_giftingScore,
                giftingScore: rawScore.giftingScore,
            }
        })
        .from(diagnosticExam)
        .leftJoin(rawScore, eq(diagnosticExam.rawScoreId, rawScore.id))
        .where(eq(diagnosticExam.id, attempt.diagnosticExamId));

    if (!exam) {
        throw new Error("Diagnostic exam not found");
    }

    let finalScore = 0;

    // Fetch all questions for this exam to ensure unanswered ones are marked incorrect
    const examQuestions = await db
        .select({
            questionId: diagnosticExamQuestions.questionId,
            answerType: questions.answerType,
        })
        .from(diagnosticExamQuestions)
        .innerJoin(questions, eq(diagnosticExamQuestions.questionId, questions.id))
        .where(eq(diagnosticExamQuestions.diagnosticExamId, attempt.diagnosticExamId));

    // points per question: the raw score shared by the questions the exam really has (a test with fewer questions
    // than it was set up for could never reach full marks)
    let gradePerQuestion = 0;
    if (exam.rawScore) {
        const calculatedTotalScore = exam.rawScore.score - (exam.rawScore.is_giftingScore ? exam.rawScore.giftingScore : 0);
        const count = examQuestions.length || exam.numberOfQuestions;
        gradePerQuestion = count > 0 ? calculatedTotalScore / count : 0;
    }

    for (const examQuestion of examQuestions) {
        let isCorrect = false;
        let studentAnswerId = null;
        let studentGridInAnswer = null;

        // Find if the student submitted an answer for this question
        const submittedAnswer = answers.find(a => a.questionId === examQuestion.questionId);

        if (submittedAnswer) {
            if (examQuestion.answerType === "MCQ" && submittedAnswer.answerId) {
                studentAnswerId = submittedAnswer.answerId;
                // Check if the selected option is correct
                const [selectedOption] = await db
                    .select({ isCorrect: questionOptions.isCorrect })
                    .from(questionOptions)
                    .where(
                        and(
                            eq(questionOptions.id, studentAnswerId),
                            eq(questionOptions.questionId, examQuestion.questionId)
                        )
                    );

                if (selectedOption && selectedOption.isCorrect) {
                    isCorrect = true;
                }
            } else if (examQuestion.answerType === "Grid in" && String(submittedAnswer.textValue ?? submittedAnswer.answerId ?? "").trim()) {
                // the exam page sends the typed answer as textValue (older pages put it in answerId)
                studentGridInAnswer = String(submittedAnswer.textValue ?? submittedAnswer.answerId).trim().slice(0, 100);
                // Check grid in text value against correct options
                const correctOptions = await db
                    .select({ answer: questionOptions.answer })
                    .from(questionOptions)
                    .where(
                        and(
                            eq(questionOptions.questionId, examQuestion.questionId),
                            eq(questionOptions.isCorrect, true)
                        )
                    );
                //TODO: for now we will use exact match or mathematical approximation
                //const normalizedSubmit = studentGridInAnswer.trim().toLowerCase();
                //isCorrect = correctOptions.some(opt => opt.answer.trim().toLowerCase() === normalizedSubmit);

                // Allow if text matches any valid correct grid-in answer
                isCorrect = correctOptions.some(opt => opt.answer ? isEquivalentGridInAnswer(studentGridInAnswer!, opt.answer) : false);
            }
        }
        // If no submittedAnswer is found, isCorrect remains false 

        if (isCorrect) {
            finalScore += gradePerQuestion;
        }

        // Save student answer metadata (including blank/unanswered questions as incorrect)
        await db.insert(studentDiagnosticAnswers).values({
            id: randomUUID(),
            attemptId: attempt.id,
            questionId: examQuestion.questionId,
            studentAnswerId: studentAnswerId,
            studentGridInAnswer: studentGridInAnswer,
            isCorrect: isCorrect,
        });
    }

    // 4. Finalize the attempt
    await db.update(diagnosticExamAttempt)
        .set({
            // the raw score's free ("gift") points are part of the score, as in the SAT (200 of 800 for everyone):
            // full marks = the raw score
            score: Math.round(finalScore + (exam.rawScore?.is_giftingScore ? exam.rawScore.giftingScore : 0)),
            isCompleted: true,
            // the real finish time, never past the planned end (time spent can't be more than the test's time)
            endedAt: plannedEnd && now > plannedEnd ? plannedEnd : now,
        })
        .where(eq(diagnosticExamAttempt.id, attempt.id));
};
// ------------------------------
export const getDiagnosticExams = async (req: Request, res: Response) => {
    const studentId = req.user?.id;
    if (!studentId) throw new BadRequest("Not authenticated");

    // 1. Get student's category
    const [student] = await db
        .select({ categoryId: Student.category })
        .from(Student)
        .where(eq(Student.id, studentId));

    if (!student) throw new NotFound("Student not found");

    // 2. Build category hierarchy: current + all ancestors (upward)
    const categoryIds: string[] = [];
    let currentId: string | null = student.categoryId;
    while (currentId) {
        if (categoryIds.includes(currentId)) break; // category parent loop (A → B → A) — stop instead of looping forever
        categoryIds.push(currentId);
        const [cat]: any = await db
            .select({ parentCategoryId: category.parentCategoryId })
            .from(category)
            .where(eq(category.id, currentId));
        currentId = cat?.parentCategoryId ?? null;
    }

    // Also include direct children (sub-categories / grades)
    const children = await db
        .select({ id: category.id })
        .from(category)
        .where(eq(category.parentCategoryId, student.categoryId));

    children.forEach(child => {
        if (!categoryIds.includes(child.id)) categoryIds.push(child.id);
    });

    // 3. Fetch courses that belong to the student's category hierarchy
    const studentCourses = await db.select({
        id: courses.id,
        name: courses.name,
        description: courses.description,
        image: courses.image,
        preRequisition: courses.preRequisition,
        whatYouGain: courses.whatYouGain,
        isHaveSemester: courses.isHaveSemester,
        createdAt: courses.createdAt,
        updatedAt: courses.updatedAt,
    }).from(courses).where(inArray(courses.categoryId, categoryIds));

    if (studentCourses.length === 0) {
        return SuccessResponse(res, { message: "Diagnostic Exam retrieved successfully", data: [] });
    }

    // 4. Fetch all diagnostic exams for these courses
    const courseIds = studentCourses.map(c => c.id);
    const diagnosticExams = await db.select({
        id: diagnosticExam.id,
        name: diagnosticExam.title,
        description: diagnosticExam.description,
        duration: diagnosticExam.duration,
        totalScore: diagnosticExam.totalScore,
        passScore: diagnosticExam.passScore,
        rawScoreId: diagnosticExam.rawScoreId,
        numberOfQuestions: diagnosticExam.numberOfQuestions,
        isActive: diagnosticExam.isActive,
        courseId: diagnosticExam.courseId,
        calculators: diagnosticExam.calculators,
    }).from(diagnosticExam).where(and(inArray(diagnosticExam.courseId, courseIds), eq(diagnosticExam.isActive, true)));

    // my attempt on each (one per test): the page shows Start / Continue / Report
    const mine = diagnosticExams.length ? await db.select({
        id: diagnosticExamAttempt.id, examId: diagnosticExamAttempt.diagnosticExamId, isCompleted: diagnosticExamAttempt.isCompleted, score: diagnosticExamAttempt.score,
    }).from(diagnosticExamAttempt).where(and(eq(diagnosticExamAttempt.studentId, studentId), inArray(diagnosticExamAttempt.diagnosticExamId, diagnosticExams.map(e => e.id)))) : [];
    const myAttempt = new Map(mine.map(m => [m.examId, { id: m.id, isCompleted: !!m.isCompleted, score: m.score }]));

    // 5. Group diagnostic exams by courseId
    const examsByCourse = new Map<string, typeof diagnosticExams>();
    for (const exam of diagnosticExams) {
        if (exam.courseId) {
            const list = examsByCourse.get(exam.courseId) ?? [];
            list.push({ ...exam, myAttempt: myAttempt.get(exam.id) ?? null } as any);
            examsByCourse.set(exam.courseId, list);
        }
    }

    // 6. Nest diagnostic exams inside their corresponding courses
    const coursesWithExams = studentCourses.map(course => ({
        ...course,
        diagnosticExams: examsByCourse.get(course.id) ?? [],
    }));

    return SuccessResponse(res, { message: "Diagnostic Exam retrieved successfully", data: coursesWithExams });
};

export const getDiagnosticExamById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const ExistDiagnosticExam = await db.select({
        id: diagnosticExam.id,
        name: diagnosticExam.title,
        description: diagnosticExam.description,
        duration: diagnosticExam.duration,
        totalScore: diagnosticExam.totalScore,
        passScore: diagnosticExam.passScore,
        rawScoreId: diagnosticExam.rawScoreId,
        numberOfQuestions: diagnosticExam.numberOfQuestions,
        isActive: diagnosticExam.isActive,
        courseId: diagnosticExam.courseId,
        calculators: diagnosticExam.calculators,
        course: {
            Id: courses.id,
            name: courses.name,
            description: courses.description,
        },
    }).from(diagnosticExam)
        .leftJoin(courses, eq(diagnosticExam.courseId, courses.id))
        .where(eq(diagnosticExam.id, id));

    return SuccessResponse(res, { message: "Diagnostic Exam retrieved successfully", data: ExistDiagnosticExam });
};

export const getDiagnosticExamQuestions = async (req: Request, res: Response) => {
    const { id } = req.params;

    // Fetch the mapping and the basic question details without pagination
    const AllDiagnosticExamQuestions = await db.select({
        id: diagnosticExamQuestions.id,
        diagnosticExamId: diagnosticExamQuestions.diagnosticExamId,
        score: diagnosticExamQuestions.score,
        createdAt: diagnosticExamQuestions.createdAt,
        updatedAt: diagnosticExamQuestions.updatedAt,
        question: {
            id: questions.id,
            question: questions.question,
            image: questions.image,
            answerType: questions.answerType,
            difficulty: questions.difficulty,
            questionType: questions.questionType,
            year: questions.year,
            month: questions.month,
        }
    }).from(diagnosticExamQuestions)
        .innerJoin(questions, eq(diagnosticExamQuestions.questionId, questions.id))
        .where(eq(diagnosticExamQuestions.diagnosticExamId, id))
        // Order by creation time to ensure consistent ordering
        .orderBy(diagnosticExamQuestions.createdAt);

    const questionIds = AllDiagnosticExamQuestions.map((q) => q.question.id);

    let options: any[] = [];

    // Fetch the options for the related questions
    if (questionIds.length > 0) {
        options = await db.select({
            id: questionOptions.id,
            questionId: questionOptions.questionId,
            answer: questionOptions.answer,
            order: questionOptions.order,
        }).from(questionOptions)
            .where(inArray(questionOptions.questionId, questionIds));
    }

    // Attach options to each corresponding question and flatten the structure
    const formattedQuestions = AllDiagnosticExamQuestions.map((q) => {
        return {
            ...q.question,
            score: q.score, // Keeps the point value of the question if needed
            options: options
                .filter((opt) => opt.questionId === q.question.id)
                .map(({ questionId, ...rest }) => rest), // Omit questionId redundancy
        };
    });

    return SuccessResponse(res, {
        message: "Diagnostic Exam Options retrieved successfully",
        data: formattedQuestions,
    });
};

export const startDiagnosticExamReq = async (req: Request, res: Response) => {
    const studentId = req.user?.id;
    if (!studentId) throw new BadRequest("Not authenticated");
    const { examId } = req.params;

    const result = await startDiagnosticExam(studentId, examId);

    return SuccessResponse(res, result, 200);
};

export const submitDiagnosticExamReq = async (req: Request, res: Response) => {
    const studentId = req.user?.id;
    if (!studentId) throw new BadRequest("Not authenticated");
    const { attemptId } = req.params;
    const { answers } = req.body;

    if (!answers || !Array.isArray(answers)) {
        throw new BadRequest("Answers array is required");
    }

    try {
        await submitDiagnosticExam(studentId, attemptId, answers);
        return SuccessResponse(res, { message: "Diagnostic Exam Submitted successfully." }, 200);
    } catch (error: any) {
        throw new BadRequest(error.message);
    }
};

export const getStudentAttempts = async (req: Request, res: Response) => {
    const studentId = req.user?.id;
    if (!studentId) throw new BadRequest("Not authenticated");

    const examId = (req.query.examId as string | undefined) || (req.query.diagnosticExamId as string | undefined);

    const whereCondition = and(
        eq(diagnosticExamAttempt.studentId, studentId),
        examId ? eq(diagnosticExamAttempt.diagnosticExamId, examId) : undefined
    );

    const attempts = await db
        .select({
            id: diagnosticExamAttempt.id,
            diagnosticExamId: diagnosticExamAttempt.diagnosticExamId,
            score: diagnosticExamAttempt.score,
            isCompleted: diagnosticExamAttempt.isCompleted,
            startedAt: diagnosticExamAttempt.startedAt,
            endedAt: diagnosticExamAttempt.endedAt,
            diagnosticExam: {
                id: diagnosticExam.id,
                title: diagnosticExam.title,
                description: diagnosticExam.description,
                duration: diagnosticExam.duration,
                totalScore: diagnosticExam.totalScore,
                passScore: diagnosticExam.passScore,
                numberOfQuestions: diagnosticExam.numberOfQuestions,
                courseId: diagnosticExam.courseId,
                courseName: courses.name,
            }
        })
        .from(diagnosticExamAttempt)
        .leftJoin(diagnosticExam, eq(diagnosticExamAttempt.diagnosticExamId, diagnosticExam.id))
        .leftJoin(courses, eq(diagnosticExam.courseId, courses.id))
        .where(whereCondition)
        .orderBy(desc(diagnosticExamAttempt.startedAt));

    return SuccessResponse(res, {
        message: "Diagnostic exam attempts retrieved successfully",
        data: attempts
    }, 200);
};

/** The attempt must be the signed-in student's own (the parent site runs as the child). */
const ownAttempt = async (req: Request, attemptId: string) => {
    const studentId = req.user?.id;
    if (!studentId) throw new BadRequest("Not authenticated");
    const [row] = await db.select({ id: diagnosticExamAttempt.id }).from(diagnosticExamAttempt)
        .where(and(eq(diagnosticExamAttempt.id, attemptId), eq(diagnosticExamAttempt.studentId, studentId)));
    if (!row) throw new NotFound("Diagnostic attempt not found");
};

/** GET /api/user/diagnostic-exams/attempts/:attemptId/report — the full report of my finished test */
export const getDiagnosticReport = async (req: Request, res: Response) => {
    const studentId = req.user?.id;
    if (!studentId) throw new BadRequest("Not authenticated");
    const data = await buildDiagnosticReport(req.params.attemptId, { studentId });
    return SuccessResponse(res, { message: "Diagnostic report", data });
};

export const getDiagnosticAttemptReview = async (req: Request, res: Response) => {
    const { attemptId } = req.params;
    await ownAttempt(req, attemptId);

    const allAnswers = await db
        .select({
            questionId: studentDiagnosticAnswers.questionId,
            studentAnswerId: studentDiagnosticAnswers.studentAnswerId,
            studentGridInAnswer: studentDiagnosticAnswers.studentGridInAnswer,
            isCorrect: studentDiagnosticAnswers.isCorrect,
            questionText: questions.question,
            questionImage: questions.image,
            answerType: questions.answerType,
            correctOptionId: questionOptions.id,
            correctOptionAnswer: questionOptions.answer,
            lessonName: lessons.name,
            chapterName: chapters.name,
            courseName: courses.name,
        })
        .from(studentDiagnosticAnswers)
        .innerJoin(questions, eq(studentDiagnosticAnswers.questionId, questions.id))
        .where(
            eq(studentDiagnosticAnswers.attemptId, attemptId)
        )
        .leftJoin(
            questionOptions,
            and(
                eq(questionOptions.questionId, studentDiagnosticAnswers.questionId),
                eq(questionOptions.isCorrect, true)
            )
        )
        .leftJoin(lessons, eq(questions.lessonId, lessons.id))
        .leftJoin(chapters, eq(lessons.chapterId, chapters.id))
        .leftJoin(courses, eq(lessons.courseId, courses.id));

    // Fetch all answer objects for the returned questions as an array, grouped by questionId
    const questionIds = Array.from(new Set(allAnswers.map(a => a.questionId)));
    let allExplanations: any[] = [];
    if (questionIds.length > 0) {
        allExplanations = await db
            .select({
                questionId: questionAnswers.questionId,
                id: questionAnswers.id,
                answerPdf: questionAnswers.pdf,
                answerVideo: questionAnswers.video,
                answerImage: questionAnswers.image,
                answerText: questionAnswers.text,
            })
            .from(questionAnswers)
            .where(inArray(questionAnswers.questionId, questionIds));
    }
    const explanationsMap = new Map<string, any[]>();
    for (const e of allExplanations) {
        if (!explanationsMap.has(e.questionId)) explanationsMap.set(e.questionId, []);
        explanationsMap.get(e.questionId)!.push({
            id: e.id,
            answerPdf: e.answerPdf,
            answerVideo: e.answerVideo,
            video: resolveSolutionVideo(e.answerVideo),
            answerImage: e.answerImage,
            answerText: e.answerText,
        });
    }

    const uniqueAnswersMap = new Map();
    for (const ans of allAnswers) {
        if (!uniqueAnswersMap.has(ans.questionId)) {
            uniqueAnswersMap.set(ans.questionId, {
                questionId: ans.questionId,
                questionText: ans.questionText,
                questionImage: ans.questionImage,
                answerType: ans.answerType,
                isCorrect: ans.isCorrect,
                studentSubmittedMCQId: ans.studentAnswerId,
                studentSubmittedGridInText: ans.studentGridInAnswer,
                correctAnswers: [],
                answers: explanationsMap.get(ans.questionId) ?? [], // array of [{ id, answerPdf, answerVideo, answerImage, answerText }]
                recommendationToRecap: ans.isCorrect ? null : {
                    lessonName: ans.lessonName,
                    chapterName: ans.chapterName,
                    courseName: ans.courseName,
                }
            });
        }
        if (ans.correctOptionAnswer) {
            uniqueAnswersMap.get(ans.questionId).correctAnswers.push({
                optionId: ans.correctOptionId,
                answerText: ans.correctOptionAnswer
            });
        }
    }

    return SuccessResponse(res, {
        message: "Diagnostic Exam Review retrieved successfully",
        data: Array.from(uniqueAnswersMap.values())
    }, 200);
};

export const getDiagnosticAttemptRecommendations = async (req: Request, res: Response) => {
    const { attemptId } = req.params;
    await ownAttempt(req, attemptId);

    // Fetch wrong answers for this attempt and group by lessonId to see what to study
    const wrongAnswerLessons = await db
        .select({
            lessonId: lessons.id,
            lessonName: lessons.name,
            chapterId: chapters.id,
            chapterName: chapters.name,
            courseId: courses.id,
            courseName: courses.name,
        })
        .from(studentDiagnosticAnswers)
        .innerJoin(questions, eq(studentDiagnosticAnswers.questionId, questions.id))
        .innerJoin(lessons, eq(questions.lessonId, lessons.id))
        .innerJoin(chapters, eq(lessons.chapterId, chapters.id))
        .innerJoin(courses, eq(lessons.courseId, courses.id))
        .where(
            and(
                eq(studentDiagnosticAnswers.attemptId, attemptId),
                eq(studentDiagnosticAnswers.isCorrect, false)
            )
        );

    // Extract unique lesson details that student got wrong
    const uniqueLessonsMap = new Map();
    for (const item of wrongAnswerLessons) {
        if (!uniqueLessonsMap.has(item.lessonId)) {
            uniqueLessonsMap.set(item.lessonId, {
                lessonId: item.lessonId,
                lessonName: item.lessonName,
                chapter: {
                    id: item.chapterId,
                    name: item.chapterName
                },
                course: {
                    id: item.courseId,
                    name: item.courseName
                }
            });
        }
    }

    return SuccessResponse(res, {
        message: "Diagnostic Exam Recommendations generated successfully",
        data: {
            recommendedLessonsToStudy: Array.from(uniqueLessonsMap.values())
        }
    }, 200);
};