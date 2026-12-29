import { Request, Response } from "express";
import { eq, and, inArray, asc, desc, or, isNull, gt, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { quizzes, questions, quizQuestions, questionOptions, questionAnswers, quizAttempts, studentQuizAnswers, lessons, Student, enrolledItems, chapters, courses } from "../../models/schema";
import { hasMistakesAccess, resolveSolutionVideo } from "../../utils/mistakes";
import { randomUUID } from "crypto";
import { isEquivalentGridInAnswer } from "../../utils/checkGridInAnswer";
import { SuccessResponse } from "../../utils/response";
import { NotFound, UnauthorizedError, BadRequest } from "../../Errors";
import { resolveAccessIds } from "../../utils/accessControl";
import { attendedLessonMap, canDoHomework } from "../../utils/attendedLessons";

// ── Quiz timing ─────────────────────────────────────────────────────────────
// started_at used to be filled by the database clock (NOW()), while the end time and every
// time check use this server's clock. When the two clocks are in different time zones
// (e.g. database in Cairo, server in UTC) the timer was off by hours. The start time is now
// always written by this server, and the remaining time is computed here, not in the browser.
const quizDurationMs = (q: { durationHours: number | null; durationMinutes: number | null }) =>
    ((q.durationHours || 0) * 60 + (q.durationMinutes || 0)) * 60 * 1000;
/** Seconds left of an in-progress attempt (null = no time limit). */
const secondsLeftOf = (startedAt: Date | string, durationMs: number) =>
    durationMs > 0
        // never more than the quiz length (an old start time written by the database clock can look like the future)
        ? Math.min(Math.round(durationMs / 1000), Math.max(0, Math.round((durationMs - (Date.now() - new Date(startedAt).getTime())) / 1000)))
        : null;

export const getQuizQuestions = async (req: Request, res: Response) => {
    const { quizId } = req.params;

    const [existingQuiz] = await db.select().from(quizzes).where(eq(quizzes.id, quizId));
    if (!existingQuiz) {
        throw new NotFound("Quiz not found");
    }

    const accessIds = await resolveAccessIds({
        courseId: existingQuiz.courseId || undefined,
        chapterId: existingQuiz.chapterId || undefined,
        lessonId: existingQuiz.lessonId || undefined,
    });
    const hasAccess = await canDoHomework(req.user.id, accessIds);

    if (!hasAccess) {
        throw new BadRequest("You do not have access to this quiz. Please purchase the corresponding course, chapter, or lesson.");
    }

    const AllQuizQuestions = await db.select({
        id: quizQuestions.quizId,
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
    }).from(quizQuestions)
        .innerJoin(questions, eq(quizQuestions.questionId, questions.id))
        .where(eq(quizQuestions.quizId, quizId))
        .orderBy(asc(quizQuestions.questionOrder), asc(questions.createdAt));

    const questionIds = AllQuizQuestions.map(q => q.question.id);

    let options: any[] = [];

    if (questionIds.length > 0) {
        options = await db.select({
            id: questionOptions.id,
            questionId: questionOptions.questionId,
            answer: questionOptions.answer,
            order: questionOptions.order,
        }).from(questionOptions)
            .where(inArray(questionOptions.questionId, questionIds));
    }

    const formattedQuestions = AllQuizQuestions.map((q) => {
        return {
            ...q.question,
            options: options.filter(o => o.questionId === q.question.id).map(({questionId, ...rest}) => rest),
        };
    });

    return SuccessResponse(res, {message: "Quiz questions retrieved successfully", data: formattedQuestions});
};

export const getQuizById = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const { quizId } = req.params;

    const [existingQuiz] = await db.select().from(quizzes).where(eq(quizzes.id, quizId));
    if (!existingQuiz) {
        throw new NotFound("Quiz not found");
    }

    const accessIds = await resolveAccessIds({
        courseId: existingQuiz.courseId || undefined,
        chapterId: existingQuiz.chapterId || undefined,
        lessonId: existingQuiz.lessonId || undefined,
    });
    const hasAccess = await canDoHomework(studentId, accessIds);

    if (!hasAccess) {
        throw new BadRequest("You do not have access to this quiz. Please purchase the corresponding course, chapter, or lesson.");
    }

    const [existingAttempt] = await db
        .select({
            id: quizAttempts.id,
            status: quizAttempts.status,
            startedAt: quizAttempts.startedAt,
            score: quizAttempts.score,
            isPassed: quizAttempts.isPassed,
        })
        .from(quizAttempts)
        .where(and(
            eq(quizAttempts.studentId, studentId),
            eq(quizAttempts.quizId, quizId),
        ))
        .orderBy(desc(quizAttempts.startedAt));

    const questionsCount = await db
        .select()
        .from(quizQuestions)
        .where(eq(quizQuestions.quizId, quizId));

    SuccessResponse(res, {
        quiz: {
            id: existingQuiz.id,
            title: existingQuiz.title,
            description: existingQuiz.description,
            durationHours: existingQuiz.durationHours,
            durationMinutes: existingQuiz.durationMinutes,
            totalScore: existingQuiz.totalScore,
            passScore: existingQuiz.passScore,
            questionsCount: questionsCount.length,
        },
        attempt: existingAttempt
            ? {
                ...existingAttempt,
                // the player counts down from this (null = no time limit)
                secondsLeft: existingAttempt.status === "in_progress" ? secondsLeftOf(existingAttempt.startedAt, quizDurationMs(existingQuiz)) : null,
            }
            : null,
    });
};

export const startQuiz = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const { quizId } = req.params;

    const [existingQuiz] = await db.select().from(quizzes).where(eq(quizzes.id, quizId));
    if (!existingQuiz) throw new NotFound("Quiz not found");
    if (!existingQuiz.isActive) throw new BadRequest("Quiz is not active");

    const accessIds = await resolveAccessIds({
        courseId: existingQuiz.courseId || undefined,
        chapterId: existingQuiz.chapterId || undefined,
        lessonId: existingQuiz.lessonId || undefined,
    });
    const hasAccess = await canDoHomework(studentId, accessIds);

    if (!hasAccess) {
        throw new BadRequest("You do not have access to this quiz.");
    }

    const [existingAttempt] = await db
        .select({ id: quizAttempts.id, startedAt: quizAttempts.startedAt })
        .from(quizAttempts)
        .where(and(
            eq(quizAttempts.studentId, studentId),
            eq(quizAttempts.quizId, quizId),
            eq(quizAttempts.status, "in_progress"),
        ));

    if (existingAttempt) {
        const durationMs = quizDurationMs(existingQuiz);
        const elapsed = Date.now() - new Date(existingAttempt.startedAt).getTime();
        const [{ n: answered }] = await db.select({ n: sql<number>`COUNT(*)` }).from(studentQuizAnswers).where(eq(studentQuizAnswers.attemptId, existingAttempt.id));
        if (elapsed < 0) {
            // written with the database clock "in the future": restart the clock now
            await db.update(quizAttempts).set({ startedAt: new Date() }).where(eq(quizAttempts.id, existingAttempt.id));
        } else if (durationMs > 0 && elapsed > durationMs + 60_000 && Number(answered) === 0) {
            // an old, abandoned attempt with no answers: drop it and start fresh below
            await db.delete(quizAttempts).where(eq(quizAttempts.id, existingAttempt.id));
        } else {
            return SuccessResponse(res, {
                message: "Quiz already in progress",
                attempt: { ...existingAttempt, secondsLeft: secondsLeftOf(existingAttempt.startedAt, durationMs) },
            });
        }
        if (elapsed < 0) {
            return SuccessResponse(res, {
                message: "Quiz already in progress",
                attempt: { id: existingAttempt.id, startedAt: new Date(), secondsLeft: secondsLeftOf(new Date(), durationMs) },
            });
        }
    }

    const [passedAttempt] = await db
        .select({ id: quizAttempts.id })
        .from(quizAttempts)
        .where(and(
            eq(quizAttempts.studentId, studentId),
            eq(quizAttempts.quizId, quizId),
            inArray(quizAttempts.status, ["completed", "timed_out"]),
            eq(quizAttempts.isPassed, true)
        ));

    if (passedAttempt) {
        throw new BadRequest("You have already passed this quiz. You cannot take it again.");
    }

    const attemptId = randomUUID();

    const startedAt = new Date();
    await db.insert(quizAttempts).values({
        id: attemptId,
        studentId,
        quizId,
        status: "in_progress",
        startedAt, // this server's clock (see "Quiz timing" above)
    });

    SuccessResponse(res, {
        message: "Quiz started successfully",
        attempt: { id: attemptId, quizId, startedAt, secondsLeft: secondsLeftOf(startedAt, quizDurationMs(existingQuiz)) },
    }, 201);
};

export const submitQuiz = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const { quizId } = req.params;
    const { answers } = req.body;

    if (!Array.isArray(answers)) {
        throw new BadRequest("Answers must be an array");
    }

    const [attempt] = await db
        .select({ id: quizAttempts.id, startedAt: quizAttempts.startedAt })
        .from(quizAttempts)
        .where(and(
            eq(quizAttempts.studentId, studentId),
            eq(quizAttempts.quizId, quizId),
            eq(quizAttempts.status, "in_progress"),
        ));

    if (!attempt) throw new NotFound("No in-progress quiz attempt found");

    const [quiz] = await db
        .select({ totalScore: quizzes.totalScore, passScore: quizzes.passScore, durationHours: quizzes.durationHours, durationMinutes: quizzes.durationMinutes })
        .from(quizzes)
        .where(eq(quizzes.id, quizId));

    if (!quiz) throw new NotFound("Quiz not found");

    const startedAt = new Date(attempt.startedAt).getTime();
    const now = Date.now();
    const durationMs = ((quiz.durationHours || 0) * 60 * 60 * 1000) + ((quiz.durationMinutes || 0) * 60 * 1000);
    const isTimedOut = durationMs > 0 && (now - startedAt) > durationMs + 30_000; // 30 s grace for the network

    const quizQs = await db
        .select({
            questionId: quizQuestions.questionId,
            answerType: questions.answerType,
        })
        .from(quizQuestions)
        .leftJoin(questions, eq(quizQuestions.questionId, questions.id))
        .where(eq(quizQuestions.quizId, quizId));

    const questionIds = quizQs.map(q => q.questionId);
    
    const totalQuestions = quizQs.length;
    const scorePerQuestion = totalQuestions > 0 ? (quiz.totalScore || 100) / totalQuestions : 0;

    const questionScoreMap = new Map(
        quizQs.map(q => [q.questionId, { score: scorePerQuestion, answerType: q.answerType }])
    );

    let correctOptionMap = new Map();
    if (questionIds.length > 0) {
        const correctOptions = await db
            .select({
                id: questionOptions.id,
                questionId: questionOptions.questionId,
                answer: questionOptions.answer,
            })
            .from(questionOptions)
            .where(and(
                inArray(questionOptions.questionId, questionIds),
                eq(questionOptions.isCorrect, true),
            ));

        // Use array to support multiple correct options
        const groupedOptions = new Map<string, any[]>();
        for (const opt of correctOptions) {
            if (!groupedOptions.has(opt.questionId)) {
                groupedOptions.set(opt.questionId, []);
            }
            groupedOptions.get(opt.questionId)!.push(opt);
        }
        correctOptionMap = groupedOptions;
    }

    let totalAchievedScore = 0;
    const answersToInsert: {
        id: string;
        attemptId: string;
        questionId: string;
        selectedOptionId: string | null;
        gridInAnswer: string | null;
        isCorrect: boolean;
        score: number;
    }[] = [];

    for (const answer of answers) {
        const { questionId, selectedOptionId, gridInAnswer } = answer;
        const questionInfo = questionScoreMap.get(questionId);

        if (!questionInfo) continue;

        let isCorrect = false;
        let achievedScore = 0;

        if (questionInfo.answerType === "MCQ" && selectedOptionId) {
            const correctOpts = correctOptionMap.get(questionId) || [];
            isCorrect = correctOpts.some((opt: any) => opt.id === selectedOptionId);
        } else if (questionInfo.answerType === "Grid in" && gridInAnswer) {
            const correctOpts = correctOptionMap.get(questionId) || [];
            isCorrect = correctOpts.some((opt: any) => isEquivalentGridInAnswer(gridInAnswer, opt.answer));
        }

        if (isCorrect) {
            achievedScore = questionInfo.score;
            totalAchievedScore += achievedScore;
        }

        answersToInsert.push({
            id: randomUUID(),
            attemptId: attempt.id,
            questionId,
            selectedOptionId: selectedOptionId ?? null,
            gridInAnswer: gridInAnswer ?? null,
            isCorrect,
            score: achievedScore,
        });
    }

    const isPassed = totalAchievedScore >= (quiz.passScore || 50);
    const finalStatus = isTimedOut ? "timed_out" : "completed";

    await db.transaction(async (tx) => {
        if (answersToInsert.length > 0) {
            await tx.insert(studentQuizAnswers).values(answersToInsert);
        }

        await tx
            .update(quizAttempts)
            .set({
                endedAt: new Date(),
                score: Math.round(totalAchievedScore),
                isPassed,
                status: finalStatus as any,
            })
            .where(eq(quizAttempts.id, attempt.id));
    });

    SuccessResponse(res, {
        message: isTimedOut ? "Quiz submitted (time exceeded)" : "Quiz submitted successfully",
        result: {
            attemptId: attempt.id,
            score: Math.round(totalAchievedScore),
            totalScore: quiz.totalScore,
            passScore: quiz.passScore,
            isPassed,
            status: finalStatus,
        },
    });
};

export const getQuizzesByLessonId = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const { lessonId } = req.params;

    // 1. Get lesson info to check access
    const [lessonData] = await db
        .select({ 
            id: lessons.id,
            chapterId: lessons.chapterId,
            courseId: lessons.courseId
        })
        .from(lessons)
        .where(eq(lessons.id, lessonId));

    if (!lessonData) {
        throw new NotFound("Lesson not found");
    }

    // 2. Check access
    const hasAccess = await canDoHomework(studentId, {
        lessonId: lessonId,
        chapterId: lessonData.chapterId,
        courseId: lessonData.courseId
    });

    if (!hasAccess) {
        throw new BadRequest("You do not have access to this lesson's quizzes. Please purchase the lesson, chapter, or course.");
    }

    // 3. Fetch quizzes for this lesson
    const lessonQuizzes = await db
        .select({
            id: quizzes.id,
            title: quizzes.title,
            description: quizzes.description,
            durationHours: quizzes.durationHours,
            durationMinutes: quizzes.durationMinutes,
            totalScore: quizzes.totalScore,
            passScore: quizzes.passScore,
            quizOrder: quizzes.quizOrder,
        })
        .from(quizzes)
        .where(and(eq(quizzes.lessonId, lessonId), eq(quizzes.isActive, true)))
        .orderBy(asc(quizzes.quizOrder));

    // latest finished attempt per quiz → the lesson page can show the score and open the result
    const attempts = lessonQuizzes.length
        ? await db
            .select({ id: quizAttempts.id, quizId: quizAttempts.quizId, score: quizAttempts.score, isPassed: quizAttempts.isPassed, endedAt: quizAttempts.endedAt })
            .from(quizAttempts)
            .where(and(
                eq(quizAttempts.studentId, studentId),
                inArray(quizAttempts.quizId, lessonQuizzes.map(q => q.id)),
                inArray(quizAttempts.status, ["completed", "timed_out"]),
            ))
            .orderBy(desc(quizAttempts.endedAt))
        : [];
    const latest = new Map<string, (typeof attempts)[number]>();
    for (const a of attempts) if (!latest.has(a.quizId)) latest.set(a.quizId, a);

    return SuccessResponse(res, {
        message: "Lesson quizzes fetched successfully",
        quizzes: lessonQuizzes.map(q => {
            const a = latest.get(q.id);
            return { ...q, lastAttempt: a ? { id: a.id, score: a.score, isPassed: !!a.isPassed, endedAt: a.endedAt } : null };
        }),
    }, 200);
};

export const getRemainingHomework = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const { lessonId } = req.query as { lessonId?: string };

    const [existingStudent] = await db.select().from(Student).where(eq(Student.id, studentId));
    if (!existingStudent) {
        throw new NotFound("Student not found");
    }

    let accessibleLessons: {
        id: string;
        name: string;
        order: number;
        chapterId: string;
        courseId: string;
    }[] = [];

    if (lessonId) {
        // 1. Specific lesson requested
        const [lessonData] = await db
            .select({
                id: lessons.id,
                name: lessons.name,
                order: lessons.order,
                chapterId: lessons.chapterId,
                courseId: lessons.courseId,
            })
            .from(lessons)
            .where(eq(lessons.id, lessonId));

        if (!lessonData) {
            throw new NotFound("Lesson not found");
        }

        const hasAccess = await canDoHomework(studentId, {
            lessonId,
            chapterId: lessonData.chapterId,
            courseId: lessonData.courseId,
        });

        if (!hasAccess) {
            throw new BadRequest("You do not have access to this lesson's homework. Please purchase the lesson, chapter, or course.");
        }

        accessibleLessons = [lessonData];
    } else {
        // 2. Fetch all active enrollments for the student
        const now = new Date();
        const activeEnrollments = await db
            .select({
                courseId: enrolledItems.courseId,
                semesterId: enrolledItems.semesterId,
                chapterId: enrolledItems.chapterId,
                lessonId: enrolledItems.lessonId,
            })
            .from(enrolledItems)
            .where(
                and(
                    eq(enrolledItems.studentId, studentId),
                    eq(enrolledItems.status, "active"),
                    or(
                        isNull(enrolledItems.expiresAt),
                        gt(enrolledItems.expiresAt, now)
                    )
                )
            );

        // lessons the student attended are theirs too (even when the enrollment row is missing or ran out)
        const attendedIds = [...(await attendedLessonMap(studentId)).keys()];

        const enrolledLessonIds = activeEnrollments.map(e => e.lessonId).filter((id): id is string => !!id);
        const enrolledChapterIds = activeEnrollments.map(e => e.chapterId).filter((id): id is string => !!id);
        const enrolledSemesterIds = activeEnrollments.map(e => e.semesterId).filter((id): id is string => !!id);
        const enrolledCourseIds = activeEnrollments.map(e => e.courseId).filter((id): id is string => !!id);

        const orConditions = [];
        if (attendedIds.length > 0) {
            orConditions.push(inArray(lessons.id, attendedIds));
        }
        if (enrolledLessonIds.length > 0) {
            orConditions.push(inArray(lessons.id, enrolledLessonIds));
        }
        if (enrolledChapterIds.length > 0) {
            orConditions.push(inArray(lessons.chapterId, enrolledChapterIds));
        }
        if (enrolledCourseIds.length > 0) {
            orConditions.push(inArray(lessons.courseId, enrolledCourseIds));
        }
        if (enrolledSemesterIds.length > 0) {
            const semesterChapters = await db
                .select({ id: chapters.id })
                .from(chapters)
                .where(inArray(chapters.semesterId, enrolledSemesterIds));
            const semesterChapterIds = semesterChapters.map(c => c.id);
            if (semesterChapterIds.length > 0) {
                orConditions.push(inArray(lessons.chapterId, semesterChapterIds));
            }
        }

        if (orConditions.length === 0) {
            return SuccessResponse(res, {
                message: "No remaining homework found",
                summary: {
                    total: 0,
                    solved: 0,
                    remaining: 0,
                },
                count: 0,
                quizzes: [],
            }, 200);
        }

        accessibleLessons = await db
            .select({
                id: lessons.id,
                name: lessons.name,
                order: lessons.order,
                chapterId: lessons.chapterId,
                courseId: lessons.courseId,
            })
            .from(lessons)
            .where(or(...orConditions));
    }

    if (accessibleLessons.length === 0) {
        return SuccessResponse(res, {
            message: "No remaining homework found",
            summary: {
                total: 0,
                solved: 0,
                remaining: 0,
            },
            count: 0,
            quizzes: [],
        }, 200);
    }

    const accessibleLessonIds = accessibleLessons.map(l => l.id);
    const attendedMap = await attendedLessonMap(studentId, { lessonIds: accessibleLessonIds });

    // 3. Every active quiz of these lessons — solved ones too, so the page can show To do / Done per lesson
    const homeworkQuizzes = await db
        .select({
            id: quizzes.id,
            title: quizzes.title,
            description: quizzes.description,
            durationHours: quizzes.durationHours,
            durationMinutes: quizzes.durationMinutes,
            totalScore: quizzes.totalScore,
            passScore: quizzes.passScore,
            quizOrder: quizzes.quizOrder,
            lessonId: quizzes.lessonId,
            chapterId: quizzes.chapterId,
            courseId: quizzes.courseId,
        })
        .from(quizzes)
        .where(and(eq(quizzes.isActive, true), inArray(quizzes.lessonId, accessibleLessonIds)))
        .orderBy(asc(quizzes.quizOrder));
    const quizIds = homeworkQuizzes.map(q => q.id);

    // 4. The student's attempts (newest first)
    const attempts = quizIds.length
        ? await db
            .select({
                id: quizAttempts.id, quizId: quizAttempts.quizId, status: quizAttempts.status, score: quizAttempts.score,
                isPassed: quizAttempts.isPassed, startedAt: quizAttempts.startedAt, endedAt: quizAttempts.endedAt,
            })
            .from(quizAttempts)
            .where(and(eq(quizAttempts.studentId, studentId), inArray(quizAttempts.quizId, quizIds)))
            .orderBy(desc(quizAttempts.startedAt))
        : [];
    const finished = (a: (typeof attempts)[number]) => a.status === "completed" || a.status === "timed_out";
    const solvedQuizIds = new Set(attempts.filter(a => finished(a) || a.isPassed === true).map(a => a.quizId));
    const inProgressAttemptsMap = new Map<string, (typeof attempts)[number]>();
    const lastFinishedMap = new Map<string, (typeof attempts)[number]>();
    attempts.forEach(a => {
        if (a.status === "in_progress" && !inProgressAttemptsMap.has(a.quizId)) inProgressAttemptsMap.set(a.quizId, a);
        if (finished(a) && !lastFinishedMap.has(a.quizId)) lastFinishedMap.set(a.quizId, a);
    });

    const remainingQuizzes = homeworkQuizzes.filter(q => !solvedQuizIds.has(q.id));
    const summary = {
        total: homeworkQuizzes.length,
        solved: homeworkQuizzes.length - remainingQuizzes.length,
        remaining: remainingQuizzes.length,
    };

    // 5. Question counts
    const questionsCountMap = new Map<string, number>();
    if (quizIds.length) {
        const rows = await db
            .select({ quizId: quizQuestions.quizId, count: sql<number>`count(${quizQuestions.id})` })
            .from(quizQuestions)
            .where(inArray(quizQuestions.quizId, quizIds))
            .groupBy(quizQuestions.quizId);
        rows.forEach(r => questionsCountMap.set(r.quizId, Number(r.count)));
    }

    // 6. Chapter & course names (and their order)
    const chapterIds = [...new Set(accessibleLessons.map(l => l.chapterId).concat(homeworkQuizzes.map(q => q.chapterId as string)).filter(Boolean))];
    const courseIds = [...new Set(accessibleLessons.map(l => l.courseId).concat(homeworkQuizzes.map(q => q.courseId as string)).filter(Boolean))];
    const chaptersMap = new Map<string, { id: string; name: string; order: number }>();
    if (chapterIds.length) {
        (await db.select({ id: chapters.id, name: chapters.name, order: chapters.order }).from(chapters).where(inArray(chapters.id, chapterIds)))
            .forEach(c => chaptersMap.set(c.id, c));
    }
    const coursesMap = new Map<string, { id: string; name: string }>();
    if (courseIds.length) {
        (await db.select({ id: courses.id, name: courses.name }).from(courses).where(inArray(courses.id, courseIds)))
            .forEach(c => coursesMap.set(c.id, c));
    }
    const lessonsMap = new Map(accessibleLessons.map(l => [l.id, l]));

    const formatQuiz = (quiz: (typeof homeworkQuizzes)[number]) => {
        const lesson = quiz.lessonId ? lessonsMap.get(quiz.lessonId) : null;
        const chapterId = quiz.chapterId || lesson?.chapterId;
        const courseId = quiz.courseId || lesson?.courseId;
        const inProgress = inProgressAttemptsMap.get(quiz.id);
        const last = lastFinishedMap.get(quiz.id);
        return {
            id: quiz.id,
            title: quiz.title,
            description: quiz.description,
            durationHours: quiz.durationHours,
            durationMinutes: quiz.durationMinutes,
            totalScore: quiz.totalScore,
            passScore: quiz.passScore,
            quizOrder: quiz.quizOrder,
            questionsCount: questionsCountMap.get(quiz.id) || 0,
            // "todo" | "in_progress" | "done"
            status: solvedQuizIds.has(quiz.id) ? "done" : inProgress ? "in_progress" : "todo",
            attemptStatus: inProgress ? "in_progress" : "not_attempted",
            attempt: inProgress ? { id: inProgress.id, startedAt: inProgress.startedAt, status: inProgress.status } : null,
            lastResult: last ? { attemptId: last.id, score: last.score, isPassed: !!last.isPassed, endedAt: last.endedAt } : null,
            lesson: lesson ? { id: lesson.id, name: lesson.name, order: lesson.order } : null,
            chapter: chapterId ? chaptersMap.get(chapterId) ?? null : null,
            course: courseId ? coursesMap.get(courseId) ?? null : null,
        };
    };
    const allFormatted = homeworkQuizzes.map(formatQuiz);

    // 7. Course → chapter → lesson tree with every lesson the student owns, each with its quizzes
    const tree: any[] = [];
    const sortedLessons = [...accessibleLessons].sort((x, y) =>
        (coursesMap.get(x.courseId)?.name || "").localeCompare(coursesMap.get(y.courseId)?.name || "")
        || (chaptersMap.get(x.chapterId)?.order ?? 0) - (chaptersMap.get(y.chapterId)?.order ?? 0)
        || (x.order ?? 0) - (y.order ?? 0));
    for (const l of sortedLessons) {
        let c = tree.find(t => t.id === l.courseId);
        if (!c) tree.push(c = { id: l.courseId, name: coursesMap.get(l.courseId)?.name || "Course", chapters: [], total: 0, done: 0 });
        let ch = c.chapters.find((x: any) => x.id === l.chapterId);
        if (!ch) c.chapters.push(ch = { id: l.chapterId, name: chaptersMap.get(l.chapterId)?.name || "Chapter", order: chaptersMap.get(l.chapterId)?.order ?? 0, lessons: [] });
        const lessonQuizzes = allFormatted.filter(q => q.lesson?.id === l.id)
            .map(({ lesson, chapter, course, ...q }) => q);
        c.total += lessonQuizzes.length;
        c.done += lessonQuizzes.filter(q => q.status === "done").length;
        ch.lessons.push({ id: l.id, name: l.name, order: l.order, attended: attendedMap.has(l.id), attendedAt: attendedMap.get(l.id) ?? null, quizzes: lessonQuizzes });
    }

    return SuccessResponse(res, {
        message: remainingQuizzes.length ? "Remaining homework retrieved successfully" : "All homework quizzes have been solved!",
        summary,
        count: remainingQuizzes.length,
        quizzes: allFormatted.filter(q => q.status !== "done"), // unchanged meaning: still to solve
        courses: tree,
    }, 200);
};

// ===================== QUIZ RESULT (after submit) =====================
/**
 * GET /api/user/quizzes/attempts/:attemptId/result
 * → { attempt: { score, totalScore, passScore, isPassed, status, correct, wrong, unanswered, total, ... },
 *     quiz: { id, title, lessonId, lessonName }, mistakesUnlocked,
 *     questions: [{ questionId, question, image, answerType, isCorrect, answered }],          (always)
 *     mistakes: [{ ...question, options, selectedOptionId, gridInAnswer, correctAnswers, solutions }] }  (only if mistakes bought)
 */
export const getQuizAttemptResult = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const { attemptId } = req.params;

    const [attempt] = await db
        .select({
            id: quizAttempts.id, quizId: quizAttempts.quizId, status: quizAttempts.status, score: quizAttempts.score,
            isPassed: quizAttempts.isPassed, startedAt: quizAttempts.startedAt, endedAt: quizAttempts.endedAt,
        })
        .from(quizAttempts)
        .where(and(eq(quizAttempts.id, attemptId), eq(quizAttempts.studentId, studentId)))
        .limit(1);
    if (!attempt) throw new NotFound("Quiz attempt not found");
    if (attempt.status === "in_progress") throw new BadRequest("This quiz is not submitted yet");

    const [quiz] = await db
        .select({ id: quizzes.id, title: quizzes.title, totalScore: quizzes.totalScore, passScore: quizzes.passScore, lessonId: quizzes.lessonId, lessonName: lessons.name })
        .from(quizzes)
        .leftJoin(lessons, eq(lessons.id, quizzes.lessonId))
        .where(eq(quizzes.id, attempt.quizId));
    if (!quiz) throw new NotFound("Quiz not found");

    const qs = await db
        .select({ questionId: quizQuestions.questionId, order: quizQuestions.questionOrder, question: questions.question, image: questions.image, answerType: questions.answerType })
        .from(quizQuestions)
        .innerJoin(questions, eq(questions.id, quizQuestions.questionId))
        .where(eq(quizQuestions.quizId, quiz.id))
        .orderBy(asc(quizQuestions.questionOrder));
    const answers = await db
        .select({ questionId: studentQuizAnswers.questionId, selectedOptionId: studentQuizAnswers.selectedOptionId, gridInAnswer: studentQuizAnswers.gridInAnswer, isCorrect: studentQuizAnswers.isCorrect })
        .from(studentQuizAnswers)
        .where(eq(studentQuizAnswers.attemptId, attempt.id));
    const answerOf = new Map(answers.map(a => [a.questionId, a]));

    const perQuestion = qs.map((q, i) => {
        const a = answerOf.get(q.questionId);
        const answered = !!a && (!!a.selectedOptionId || !!(a.gridInAnswer && a.gridInAnswer.trim()));
        return { number: i + 1, questionId: q.questionId, question: q.question, image: q.image, answerType: q.answerType, answered, isCorrect: !!a?.isCorrect, selectedOptionId: a?.selectedOptionId ?? null, gridInAnswer: a?.gridInAnswer ?? null };
    });
    const correct = perQuestion.filter(q => q.isCorrect).length;
    const unanswered = perQuestion.filter(q => !q.answered).length;

    const mistakesUnlocked = await hasMistakesAccess(studentId);
    const wrong = perQuestion.filter(q => !q.isCorrect);
    let mistakes: any[] = [];
    if (mistakesUnlocked && wrong.length) {
        const ids = wrong.map(q => q.questionId);
        const [opts, sols] = await Promise.all([
            db.select({ id: questionOptions.id, questionId: questionOptions.questionId, answer: questionOptions.answer, isCorrect: questionOptions.isCorrect, order: questionOptions.order })
                .from(questionOptions).where(inArray(questionOptions.questionId, ids)),
            db.select({ id: questionAnswers.id, questionId: questionAnswers.questionId, pdf: questionAnswers.pdf, video: questionAnswers.video, image: questionAnswers.image, text: questionAnswers.text })
                .from(questionAnswers).where(inArray(questionAnswers.questionId, ids)),
        ]);
        mistakes = wrong.map(q => {
            const options = opts.filter(o => o.questionId === q.questionId).sort((a, b) => String(a.order).localeCompare(String(b.order)));
            return {
                ...q,
                options: options.map(o => ({ id: o.id, answer: o.answer, order: o.order, isCorrect: o.isCorrect })),
                correctAnswers: options.filter(o => o.isCorrect).map(o => o.answer),
                solutions: sols.filter(s => s.questionId === q.questionId).map(s => ({
                    id: s.id, text: s.text, image: s.image, pdf: s.pdf, video: resolveSolutionVideo(s.video),
                })),
            };
        });
    }

    return SuccessResponse(res, {
        attempt: {
            id: attempt.id, status: attempt.status, score: attempt.score ?? 0, totalScore: quiz.totalScore, passScore: quiz.passScore,
            isPassed: !!attempt.isPassed, startedAt: attempt.startedAt, endedAt: attempt.endedAt,
            total: perQuestion.length, correct, wrong: perQuestion.length - correct - unanswered, unanswered,
        },
        quiz: { id: quiz.id, title: quiz.title, lessonId: quiz.lessonId, lessonName: quiz.lessonName },
        mistakesUnlocked,
        questions: perQuestion.map(({ selectedOptionId, gridInAnswer, ...q }) => q),
        mistakes,
    });
};
