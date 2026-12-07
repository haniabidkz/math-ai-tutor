import { FieldValue } from "firebase-admin/firestore";
import { NextRequest, NextResponse } from "next/server";
import { addDays, isMastered, masteryPercentage, scoreDelta } from "@/lib/adaptive-engine";
import {
    getAssessmentConfig,
    getPublishedConcept,
    getPublishedQuestions,
    getRuntimeConcepts,
    selectQuizQuestions,
    toClientQuestion,
    questionExplains,
} from "@/lib/assessment-content";
import { currentQuizQuestion as activeQuestion, quizTotal, sessionXp, type StoredAnswer, type StoredQuizSession } from "@/lib/assessment-session";
import { getConcept } from "@/lib/curriculum";
import { recordAnswerStats } from "@/lib/analytics-server";
import { adminDb } from "@/lib/firebase-admin";
import {
    advanceFoundationRound, FOUNDATION_MAX_ROUNDS, FOUNDATION_ROUND_SIZE, foundationProgress, planFoundationRound, shouldOfferFoundation,
    type FoundationProgress,
} from "@/lib/foundation-fallback";
import {
    comboBonus, grantFromEvents, homeworkPoints, isLeaderboardClass, isTopicComplete, leaderboardWeekKey, pointEventId, scoringAttemptsExhausted,
    TOPIC_COMPLETION_POINTS, weekDateKeys, type LeaderboardEntry, type PointEvent,
} from "@/lib/leaderboard";
import { applyPointsGrant, entryRef, toEntry } from "@/lib/leaderboard-server";
import { selectQuizQuestionSet, takeNextQuestion, targetDifficulty } from "@/lib/question-selection";
import { sessionDurationSeconds } from "@/lib/learner-metrics";
import { cleanMathText } from "@/lib/text-clean";
import {
    activityDateKey,
    BADGE_BY_ID,
    isXpBlocked,
    newlyEarnedBadges,
    nextStreak,
    participationAwardId, XP_QUIZ_COMPLETED, xpAwardId,
    type StreakState,
} from "@/lib/gamification";
import {
    getOptionAnalysis,
    isPossibleMisconception,
    mistakeProfileId,
    MISCONCEPTIONS,
} from "@/lib/mistake-analysis";
import { authErrorResponse, requireUser } from "@/lib/server-auth";
import type { MistakePayload } from "@/types/assessment";
import type { LocalizedText, MicroConcept, MisconceptionTag, MistakeType, OptionAnalysis, QuestionBankItem } from "@/types/curriculum";

type EvaluationOutcome = {
    success: true;
    duplicate?: boolean;
    action: "hint" | "answer" | "remedialComplete";
    isCorrect?: boolean;
    hint?: LocalizedText;
    explanation?: LocalizedText;
    score: number;
    scoreDelta: number;
    status: StoredQuizSession["status"];
    completed: boolean;
    mastered?: boolean;
    percentage?: number;
    question?: ReturnType<typeof toClientQuestion>;
    questionNumber?: number;
    totalQuestions: number;
    remedial?: {
        microTag: string;
        title: LocalizedText;
        concept: LocalizedText;
        visualKind: string;
        imageUrl?: string;
    };
    /** Mistake analysis for the option the student just chose. */
    mistake?: MistakePayload;
    /** The option the student chose and the correct one, so a wrong answer can be shown side by side. */
    answer?: { selected: { id: string; text: string }; correct: { id: string; text: string } };
    /** Present once the same mistake pattern repeats often enough on one concept. */
    misconception?: { microTag: string; type: MistakeType; tag: MisconceptionTag; label: string; guidance: LocalizedText; practiceTotal: number };
    /** Progress through the targeted practice queue that follows a misconception. */
    practice?: { number: number; total: number; isRecheck: boolean };
    /** The previous-class round: offered on the remedial screen, then its progress while it runs. */
    foundation?: FoundationProgress;
    /** After a round ends: whether the student passed it before the quiz resumed. */
    foundationResult?: { outcome: "passed" | "not_passed"; title: LocalizedText; classLevel: number };
    xpEarned?: number;
    /** Extra points inside xpEarned: combo runs, finishing a whole chapter, homework accuracy. */
    bonuses?: { combo: number; topic: number; homework: number };
    totalXp?: number;
    streak?: number;
    newBadges?: Array<{ id: string; title: string; description: string; icon: string }>;
};

/** Everything the completion step needs to award points, read before the transaction writes. */
interface CompletionAward {
    awardRef: FirebaseFirestore.DocumentReference;
    alreadyAwardedToday: boolean;
    /** Taking part earns points once a day, whatever the number of quizzes. */
    participationRef: FirebaseFirestore.DocumentReference;
    participationAwardedToday: boolean;
    /** Days this week on which the topic already earned points, today excluded. */
    scoringDays: number;
    /** This week's leaderboard entry for the student, when their class has a board. */
    board: { weekKey: string; now: Date; entry: LeaderboardEntry | null; name: string; schoolId: string | null } | null;
    /** The chapter the lesson belongs to, with every lesson's mastery, for the completion bonus. */
    topic: { topicId: string; title: string; awarded: boolean; lessons: Array<{ microTag: string; mastered: boolean }> } | null;
    homework: { awarded: boolean } | null;
}

function currentResponse(session: StoredQuizSession, duplicate = false): EvaluationOutcome {
    const question = activeQuestion(session);
    return {
        success: true,
        duplicate,
        action: "answer",
        score: session.score,
        scoreDelta: 0,
        status: session.status,
        completed: session.status === "completed",
        question: question ? toClientQuestion(question, "english") : undefined,
        questionNumber: Math.min(session.currentQuestionIndex + 1, session.questions.length),
        totalQuestions: quizTotal(session),
        foundation: roundProgress(session),
    };
}

/** Progress through a previous-class round, while one is running. */
function roundProgress(session: StoredQuizSession): FoundationProgress | undefined {
    return session.status === "foundation_practice" && session.foundationSource && session.foundation
        ? foundationProgress(session.foundationSource, session.foundation)
        : undefined;
}

function practiceProgress(session: StoredQuizSession, index: number): EvaluationOutcome["practice"] {
    const total = session.practiceQueue?.length ?? 0;
    return { number: index + 1, total, isRecheck: index === total - 1 };
}

/** The chosen and the correct option, as the student reads them. */
function answerPayload(question: QuestionBankItem, optionId: string): EvaluationOutcome["answer"] {
    const option = (id: string) => {
        const found = question.options.find((item) => item.id === id);
        return { id, text: cleanMathText(found?.english ?? "") };
    };
    return { selected: option(optionId), correct: option(question.correctOptionId) };
}

/** Sub-topic and main-topic pool questions only mark: no worked solution and no mistake analysis. */
const explanationFor = (question: QuestionBankItem) => (questionExplains(question) ? question.explanation : undefined);
const analysisFor = (question: QuestionBankItem, optionId: Parameters<typeof getOptionAnalysis>[1]) => (questionExplains(question) ? getOptionAnalysis(question, optionId) : null);

function mistakePayload(analysis: OptionAnalysis): MistakePayload {
    return {
        type: analysis.mistakeType,
        tag: analysis.misconceptionTag,
        label: MISCONCEPTIONS[analysis.misconceptionTag].label.english,
        whyWrong: analysis.whyWrong,
    };
}

/** Two targeted practice questions plus a final re-check, drawn from the same concept. */
async function buildPracticeQueue(microTag: string, practiceCount: number, excludeIds: string[]) {
    const wanted = Math.max(1, practiceCount) + 1;
    const questions = await selectQuizQuestions(microTag, wanted, "easy", excludeIds, excludeIds);
    return questions.slice(0, wanted);
}

/**
 * Moves the quiz on from the question just dealt with, or completes it. An adaptive session
 * routes the next question by the last answer on the lesson's own questions (two easy to
 * open, then up after a correct answer and down after a wrong one); an older session walks
 * its fixed list.
 */
function advanceMain(session: StoredQuizSession, answers: StoredAnswer[]): { next: StoredQuizSession; update: Record<string, unknown> } {
    const completedAt = FieldValue.serverTimestamp();
    if (session.pool) {
        const answered = answers.filter((answer) => !answer.practice).length;
        const pick = answered >= quizTotal(session) ? null : takeNextQuestion(session.pool, targetDifficulty(answered, session.lastMainResult));
        const questions = pick ? [...session.questions, pick.question] : session.questions;
        const next: StoredQuizSession = {
            ...session,
            answers,
            questions,
            pool: pick ? pick.pool : session.pool,
            currentQuestionIndex: pick ? questions.length - 1 : session.currentQuestionIndex,
            status: pick ? "active" : "completed",
        };
        return { next, update: { answers, questions, pool: next.pool, currentQuestionIndex: next.currentQuestionIndex, status: next.status, ...(pick ? {} : { completedAt }) } };
    }
    const nextIndex = session.currentQuestionIndex + 1;
    const completed = nextIndex >= session.questions.length;
    const next: StoredQuizSession = { ...session, answers, currentQuestionIndex: completed ? session.currentQuestionIndex : nextIndex, status: completed ? "completed" : "active" };
    return { next, update: { answers, currentQuestionIndex: next.currentQuestionIndex, status: next.status, ...(completed ? { completedAt } : {}) } };
}

/** Up to two rounds of previous-class questions, easiest first, none the student met in this quiz. */
async function foundationPool(microTags: string[], excludeIds: string[]): Promise<QuestionBankItem[]> {
    const pools = await Promise.all(microTags.map((microTag) => getPublishedQuestions(microTag)));
    return selectQuizQuestionSet(pools.flat(), FOUNDATION_ROUND_SIZE * FOUNDATION_MAX_ROUNDS, "easy", excludeIds, excludeIds);
}

export async function POST(request: NextRequest) {
    try {
        const user = await requireUser(request, ["student"]);
        const body = await request.json();
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        const eventId = typeof body.eventId === "string" ? body.eventId : "";
        const action = body.action === "hint" || body.action === "remedialComplete" ? body.action : "answer";
        if (!sessionId || !eventId) return NextResponse.json({ success: false, error: "sessionId and eventId are required" }, { status: 400 });

        const studentRef = adminDb.collection("students").doc(user.uid);
        const sessionRef = studentRef.collection("assessmentSessions").doc(sessionId);
        const initialSnapshot = await sessionRef.get();
        if (!initialSnapshot.exists) return NextResponse.json({ success: false, error: "Session not found" }, { status: 404 });
        const initial = initialSnapshot.data() as StoredQuizSession;
        if (initial.kind !== "mastery" && initial.kind !== "weekly") {
            return NextResponse.json({ success: false, error: "This endpoint only evaluates mastery and weekly sessions" }, { status: 400 });
        }
        if (initial.eventIds?.includes(eventId)) return NextResponse.json(currentResponse(initial, true));
        // An answer replayed from the device for a question this quiz already marked changes nothing.
        if (action === "answer" && body.questionId !== activeQuestion(initial)?.id
            && (initial.answers ?? []).some((answer) => answer.questionId === body.questionId && !answer.practice)) {
            return NextResponse.json(currentResponse(initial, true));
        }

        const initialQuestion = activeQuestion(initial);
        // Offline, the student answers from the local copy of the pool, so any pool question is current enough.
        const fromPool = initial.status === "active" && body.questionId !== initialQuestion?.id
            ? initial.pool?.find((item) => item.id === body.questionId) ?? null
            : null;
        if (action !== "remedialComplete" && (!initialQuestion || (body.questionId !== initialQuestion.id && !fromPool))) {
            return NextResponse.json({ success: false, code: "stale_question", error: "Question is no longer current" }, { status: 409 });
        }
        const targetQuestion = fromPool ?? initialQuestion;
        if (action === "answer" && !["A", "B", "C", "D"].includes(body.optionId)) {
            return NextResponse.json({ success: false, error: "Select one answer option" }, { status: 400 });
        }

        const mainQuestion = initial.questions[initial.currentQuestionIndex];
        const remedialTag = mainQuestion?.prerequisiteTag ?? mainQuestion?.microTag ?? initial.remedialTag;
        // The review needs a lesson to show. A prerequisite that was unpublished or deleted used to
        // leave the response without one, and the screen stayed on the question with no way on.
        const remedialConcept = await publishedConceptWithFallback([remedialTag, mainQuestion?.microTag, initial.microTag]);
        const config = await getAssessmentConfig();

        // A wrong answer on a main question may open a practice queue, so prepare one up front:
        // Firestore transactions cannot run queries, and this keeps the write path deterministic.
        const wrongOnMain = action === "answer"
            && initial.status === "active"
            && targetQuestion
            && body.optionId !== targetQuestion.correctOptionId;
        const pendingAnalysis = wrongOnMain && targetQuestion
            ? analysisFor(targetQuestion, body.optionId)
            : null;
        // Exclude the main questions and anything already answered, so a repeated
        // misconception gets fresh practice rather than the same pair again.
        const practiceQueue = wrongOnMain && targetQuestion
            ? await buildPracticeQueue(
                targetQuestion.microTag,
                config.misconceptionPracticeCount,
                [
                    ...initial.questions.map((item) => item.id),
                    ...(initial.pool ?? []).map((item) => item.id),
                    ...(initial.answers ?? []).map((item) => item.questionId),
                ],
            )
            : [];

        // Struggling on the lesson's own questions opens a round of the same topic from the class
        // before, when the curriculum has one. Built here because transactions cannot run queries.
        const wrongMainSoFar = (initial.answers ?? []).filter((item) => !item.practice && !item.isCorrect).length;
        const offerFoundation = Boolean(wrongOnMain && initial.foundationSource) && shouldOfferFoundation({
            wrongMainAnswers: wrongMainSoFar + 1,
            struggledBefore: initial.struggledBefore === true,
            alreadyOffered: Boolean(initial.foundation),
        });
        const foundationRound = offerFoundation && initial.foundationSource
            ? planFoundationRound(
                await foundationPool(initial.foundationSource.microTags, [...initial.questions.map((item) => item.id), ...(initial.answers ?? []).map((item) => item.questionId)]),
                config.masteryThresholdPercent,
            )
            : null;

        // Points for one topic are awarded once per day, and never for a retry.
        const awardRef = studentRef.collection("xpAwards").doc(xpAwardId(initial.microTag, activityDateKey()));
        const participationRef = studentRef.collection("xpAwards").doc(participationAwardId(activityDateKey()));

        // Leaderboard points: this week's entry, the once-only chapter and homework bonuses, and the
        // weekly cap on scoring days. The heavier lookups run only when this answer can end the quiz.
        const now = new Date();
        const weekKey = leaderboardWeekKey(now);
        const boardEntryRef = isLeaderboardClass(initial.classLevel) ? entryRef(weekKey, initial.classLevel, user.uid, user.schoolId) : null;
        const lessonConcept = initial.kind === "weekly" ? undefined : await getPublishedConcept(initial.microTag);
        // Entry-test revision topics are not a chapter, so they never earn the chapter bonus.
        const chapterConcept = lessonConcept && !lessonConcept.foundationOnly ? lessonConcept : undefined;
        const topicAwardRef = chapterConcept ? studentRef.collection("pointEvents").doc(pointEventId("topic", chapterConcept.topicId)) : null;
        const homeworkAwardRef = initial.homeworkId ? studentRef.collection("pointEvents").doc(pointEventId("homework", initial.homeworkId)) : null;
        const mayComplete = initial.status !== "active" || initial.currentQuestionIndex + 1 >= quizTotal(initial);
        const chapterLessons = mayComplete && chapterConcept ? await chapterMastery(studentRef, chapterConcept, initial.microTag) : [];
        const todayKey = activityDateKey(now);
        const otherDayRefs = weekDateKeys(weekKey).filter((key) => key !== todayKey).map((key) => studentRef.collection("xpAwards").doc(xpAwardId(initial.microTag, key)));
        const scoringDays = mayComplete ? (await adminDb.getAll(...otherDayRefs)).filter((doc) => doc.exists).length : 0;

        let outcome: EvaluationOutcome = currentResponse(initial);

        await adminDb.runTransaction(async (transaction) => {
            // Firestore requires every read before the first write, so the session and the
            // reward state are both loaded up front even when only one of them is needed.
            const snapshot = await transaction.get(sessionRef);
            const student = (await transaction.get(studentRef)).data() ?? {};
            const alreadyAwardedToday = (await transaction.get(awardRef)).exists;
            const participationAwardedToday = (await transaction.get(participationRef)).exists;
            const boardEntry = boardEntryRef ? toEntry(await transaction.get(boardEntryRef)) : null;
            const topicAwarded = topicAwardRef ? (await transaction.get(topicAwardRef)).exists : true;
            const homeworkAwarded = homeworkAwardRef ? (await transaction.get(homeworkAwardRef)).exists : true;
            const award: CompletionAward = {
                awardRef,
                alreadyAwardedToday,
                participationRef,
                participationAwardedToday,
                scoringDays,
                board: boardEntryRef ? { weekKey, now, entry: boardEntry, name: String(student.name ?? "Student"), schoolId: user.schoolId } : null,
                topic: chapterConcept ? { topicId: chapterConcept.topicId, title: chapterConcept.topicTitle.english, awarded: topicAwarded, lessons: chapterLessons } : null,
                homework: homeworkAwardRef ? { awarded: homeworkAwarded } : null,
            };
            let session = snapshot.data() as StoredQuizSession | undefined;
            if (!session) throw new Error("SESSION_NOT_FOUND");
            // An answer to a pool question other than the routed one (answered offline) takes the
            // current slot, and the routed question goes back to the front of the pool.
            let swapUpdate: Partial<Pick<StoredQuizSession, "questions" | "pool">> = {};
            if (action === "answer" && session.status === "active" && session.pool?.length && body.questionId !== session.questions[session.currentQuestionIndex]?.id) {
                const current = session;
                const swapped = current.pool!.find((item) => item.id === body.questionId);
                if (swapped) {
                    const displaced = current.questions[current.currentQuestionIndex];
                    const questions = current.questions.map((item, position) => (position === current.currentQuestionIndex ? swapped : item));
                    const pool = [...(displaced ? [displaced] : []), ...current.pool!.filter((item) => item.id !== swapped.id)];
                    session = { ...current, questions, pool };
                    swapUpdate = { questions, pool };
                }
            }
            if (session.eventIds?.includes(eventId)) {
                outcome = currentResponse(session, true);
                return;
            }
            if (session.status === "completed") {
                outcome = currentResponse(session);
                return;
            }

            const question = activeQuestion(session);
            const eventIds = [...(session.eventIds ?? []), eventId];

            if (action === "hint") {
                if (session.status !== "active" && session.status !== "misconception_practice" && session.status !== "foundation_practice") throw new Error("REMEDIATION_REQUIRED");
                if (!question) throw new Error("STALE_QUESTION");
                if (!questionExplains(question)) throw new Error("NO_HINT");
                const alreadyUsed = session.hintedQuestionIds?.includes(question.id) ?? false;
                const delta = session.status === "active" ? scoreDelta("hint", alreadyUsed) : 0;
                const score = session.score + delta;
                transaction.update(sessionRef, {
                    eventIds,
                    score,
                    hintedQuestionIds: alreadyUsed ? session.hintedQuestionIds : [...(session.hintedQuestionIds ?? []), question.id],
                    updatedAt: FieldValue.serverTimestamp(),
                });
                outcome = {
                    success: true,
                    action,
                    hint: question.hint,
                    score,
                    scoreDelta: delta,
                    status: session.status,
                    completed: false,
                    question: toClientQuestion(question, "english"),
                    questionNumber: session.currentQuestionIndex + 1,
                    totalQuestions: quizTotal(session),
                    practice: session.status === "misconception_practice" ? practiceProgress(session, session.practiceIndex ?? 0) : undefined,
                    foundation: roundProgress(session),
                };
                return;
            }

            if (action === "remedialComplete") {
                if (session.status !== "remedial_required") throw new Error("NO_REMEDIATION_PENDING");

                // A previous-class round comes first; the quiz resumes once it is passed or used up.
                if (session.foundation && !session.foundation.outcome && session.foundationSource) {
                    transaction.update(sessionRef, {
                        eventIds,
                        status: "foundation_practice",
                        remedialTag: null,
                        updatedAt: FieldValue.serverTimestamp(),
                    });
                    outcome = {
                        success: true,
                        action,
                        score: session.score,
                        scoreDelta: 0,
                        status: "foundation_practice",
                        completed: false,
                        question: toClientQuestion(session.foundation.queue[session.foundation.index], "english"),
                        questionNumber: session.currentQuestionIndex + 1,
                        totalQuestions: quizTotal(session),
                        foundation: foundationProgress(session.foundationSource, session.foundation),
                    };
                    return;
                }

                // A detected misconception diverts into targeted practice before the quiz resumes.
                const queue = session.practiceQueue ?? [];
                if (session.misconception && queue.length) {
                    transaction.update(sessionRef, {
                        eventIds,
                        status: "misconception_practice",
                        practiceIndex: 0,
                        remedialTag: null,
                        updatedAt: FieldValue.serverTimestamp(),
                    });
                    outcome = {
                        success: true,
                        action,
                        score: session.score,
                        scoreDelta: 0,
                        status: "misconception_practice",
                        completed: false,
                        question: toClientQuestion(queue[0], "english"),
                        questionNumber: session.currentQuestionIndex + 1,
                        totalQuestions: quizTotal(session),
                        practice: practiceProgress({ ...session, practiceQueue: queue }, 0),
                    };
                    return;
                }

                const moved = advanceMain({ ...session, eventIds, remedialTag: null, misconception: null, practiceQueue: [], practiceIndex: 0 }, session.answers ?? []);
                transaction.update(sessionRef, { eventIds, ...moved.update, remedialTag: null, misconception: null, practiceQueue: [], practiceIndex: 0, updatedAt: FieldValue.serverTimestamp() });
                outcome = completeOrContinue(transaction, moved.next, user.uid, student, award, config, 0, action);
                return;
            }

            if (!question) throw new Error("STALE_QUESTION");
            if (question.id !== body.questionId) throw new Error("STALE_QUESTION");
            const correct = body.optionId === question.correctOptionId;
            const hintUsed = session.hintedQuestionIds?.includes(question.id) ?? false;

            // ---- Answer inside a previous-class foundation round --------------------------
            if (session.status === "foundation_practice") {
                const round = session.foundation;
                const source = session.foundationSource;
                if (!round || !source) throw new Error("STALE_QUESTION");
                const analysis = correct ? null : analysisFor(question, body.optionId);
                // Round answers never move the score: they are practice from the class before.
                const answers = [...(session.answers ?? []), {
                    eventId,
                    questionId: question.id,
                    microTag: question.microTag,
                    difficulty: question.difficulty,
                    optionId: body.optionId,
                    isCorrect: correct,
                    scoreDelta: 0,
                    answeredAt: new Date(),
                    hintUsed,
                    practice: true,
                    foundation: true,
                    mistakeType: analysis?.mistakeType ?? null,
                    misconceptionTag: analysis?.misconceptionTag ?? null,
                } satisfies StoredAnswer];
                const step = advanceFoundationRound(round, correct);

                if (!step.resume) {
                    transaction.update(sessionRef, { eventIds, answers, foundation: step.round, updatedAt: FieldValue.serverTimestamp() });
                    outcome = {
                        success: true,
                        action,
                        isCorrect: correct,
                        explanation: explanationFor(question),
                        score: session.score,
                        scoreDelta: 0,
                        status: "foundation_practice",
                        completed: false,
                        question: toClientQuestion(step.round.queue[step.round.index], "english"),
                        questionNumber: session.currentQuestionIndex + 1,
                        totalQuestions: quizTotal(session),
                        foundation: foundationProgress(source, step.round),
                        mistake: analysis ? mistakePayload(analysis) : undefined,
                        answer: answerPayload(question, body.optionId),
                    };
                    return;
                }

                // The round is over: back to the lesson's own questions, routed from the miss that opened it.
                const moved = advanceMain({ ...session, eventIds, foundation: step.round, misconception: null, practiceQueue: [], practiceIndex: 0 }, answers);
                transaction.update(sessionRef, { eventIds, ...moved.update, foundation: step.round, misconception: null, practiceQueue: [], practiceIndex: 0, updatedAt: FieldValue.serverTimestamp() });
                outcome = {
                    ...completeOrContinue(transaction, moved.next, user.uid, student, award, config, 0, action, correct, explanationFor(question)),
                    foundationResult: { outcome: step.round.outcome ?? "not_passed", title: source.title, classLevel: source.classLevel },
                    mistake: analysis ? mistakePayload(analysis) : undefined,
                    answer: answerPayload(question, body.optionId),
                };
                return;
            }

            // ---- Answer inside the misconception practice queue -------------------------
            if (session.status === "misconception_practice") {
                const queue = session.practiceQueue ?? [];
                const index = session.practiceIndex ?? 0;
                const isRecheck = index === queue.length - 1;
                const answers = [...(session.answers ?? []), {
                    eventId,
                    questionId: question.id,
                    microTag: question.microTag,
                    difficulty: question.difficulty,
                    optionId: body.optionId,
                    isCorrect: correct,
                    scoreDelta: 0,
                    answeredAt: new Date(),
                    hintUsed,
                    practice: true,
                    mistakeType: correct ? null : analysisFor(question, body.optionId)?.mistakeType ?? null,
                    misconceptionTag: correct ? null : analysisFor(question, body.optionId)?.misconceptionTag ?? null,
                } satisfies StoredAnswer];

                const analysis = correct ? null : analysisFor(question, body.optionId);
                const finished = index + 1 >= queue.length;

                if (!finished) {
                    transaction.update(sessionRef, {
                        eventIds,
                        answers,
                        practiceIndex: index + 1,
                        updatedAt: FieldValue.serverTimestamp(),
                    });
                    outcome = {
                        success: true,
                        action,
                        isCorrect: correct,
                        explanation: explanationFor(question),
                        score: session.score,
                        scoreDelta: 0,
                        status: "misconception_practice",
                        completed: false,
                        question: toClientQuestion(queue[index + 1], "english"),
                        questionNumber: session.currentQuestionIndex + 1,
                        totalQuestions: quizTotal(session),
                        practice: practiceProgress(session, index + 1),
                        mistake: analysis ? mistakePayload(analysis) : undefined,
                        answer: answerPayload(question, body.optionId),
                    };
                    return;
                }

                // Queue finished: clear the misconception and resume the main quiz.
                if (isRecheck && correct && session.misconception) {
                    transaction.set(
                        studentRef.collection("mistakeProfile").doc(mistakeProfileId(session.misconception.microTag, session.misconception.misconceptionTag)),
                        { possibleMisconception: false, resolvedAt: FieldValue.serverTimestamp(), count: 0 },
                        { merge: true },
                    );
                }
                const moved = advanceMain({ ...session, eventIds, practiceQueue: [], practiceIndex: 0, misconception: null }, answers);
                transaction.update(sessionRef, { eventIds, ...moved.update, practiceQueue: [], practiceIndex: 0, misconception: null, updatedAt: FieldValue.serverTimestamp() });
                outcome = completeOrContinue(transaction, moved.next, user.uid, student, award, config, 0, action, correct, explanationFor(question));
                return;
            }

            // ---- Answer on a main quiz question ----------------------------------------
            if (session.status !== "active") throw new Error("REMEDIATION_REQUIRED");
            const delta = scoreDelta(correct ? "correct" : "incorrect");
            const score = session.score + delta;
            const analysis = correct ? null : analysisFor(question, body.optionId);
            const answer: StoredAnswer = {
                eventId,
                questionId: question.id,
                microTag: question.microTag,
                difficulty: question.difficulty,
                optionId: body.optionId,
                isCorrect: correct,
                scoreDelta: delta,
                answeredAt: new Date(),
                hintUsed,
                practice: false,
                mistakeType: analysis?.mistakeType ?? null,
                misconceptionTag: analysis?.misconceptionTag ?? null,
            };
            const answers = [...(session.answers ?? []), answer];

            // Only a micro-topic question explains a miss; the other pools simply mark it and move on.
            if (!correct && questionExplains(question)) {
                const resolved = analysis ?? pendingAnalysis;
                const misconceptionTag: MisconceptionTag = resolved?.misconceptionTag ?? "arithmetic-slip";
                const mistakeType: MistakeType = resolved?.mistakeType ?? MISCONCEPTIONS[misconceptionTag].mistakeType;
                const profileRef = studentRef.collection("mistakeProfile").doc(mistakeProfileId(question.microTag, misconceptionTag));
                const priorCount = Number((await transaction.get(profileRef)).data()?.count ?? 0);
                const nextCount = priorCount + 1;
                const misconception = isPossibleMisconception(nextCount, config.misconceptionThreshold);

                transaction.set(studentRef.collection("mistakes").doc(`${session.id}_${eventId}`), {
                    sessionId: session.id,
                    questionId: question.id,
                    microTag: question.microTag,
                    mistakeType,
                    misconceptionTag,
                    optionId: body.optionId,
                    classLevel: session.classLevel,
                    createdAt: FieldValue.serverTimestamp(),
                }, { merge: true });
                transaction.set(profileRef, {
                    microTag: question.microTag,
                    mistakeType,
                    misconceptionTag,
                    count: nextCount,
                    possibleMisconception: misconception,
                    lastSeenAt: FieldValue.serverTimestamp(),
                }, { merge: true });

                // The previous-class round takes precedence over targeted practice this time; the
                // misconception stays on record and gets its practice on a later miss.
                const queue = misconception && !foundationRound ? practiceQueue : [];
                transaction.update(sessionRef, {
                    ...swapUpdate,
                    eventIds,
                    answers,
                    score,
                    status: "remedial_required",
                    remedialTag,
                    lastMainResult: { difficulty: question.difficulty, correct: false },
                    ...(foundationRound ? { foundation: foundationRound } : {}),
                    ...(queue.length
                        ? { misconception: { microTag: question.microTag, mistakeType, misconceptionTag }, practiceQueue: queue, practiceIndex: 0 }
                        : { misconception: null, practiceQueue: [], practiceIndex: 0 }),
                    updatedAt: FieldValue.serverTimestamp(),
                });

                outcome = {
                    success: true,
                    action,
                    isCorrect: false,
                    explanation: explanationFor(question),
                    score,
                    scoreDelta: delta,
                    status: "remedial_required",
                    completed: false,
                    totalQuestions: quizTotal(session),
                    questionNumber: session.currentQuestionIndex + 1,
                    remedial: remedialConcept ? {
                        microTag: remedialConcept.microTag,
                        title: remedialConcept.title,
                        concept: remedialConcept.concept,
                        visualKind: remedialConcept.visualKind,
                        imageUrl: remedialConcept.imageUrl,
                    } : undefined,
                    mistake: resolved ? mistakePayload(resolved) : undefined,
                    answer: answerPayload(question, body.optionId),
                    misconception: misconception && queue.length ? {
                        microTag: question.microTag,
                        type: mistakeType,
                        tag: misconceptionTag,
                        label: MISCONCEPTIONS[misconceptionTag].label.english,
                        guidance: MISCONCEPTIONS[misconceptionTag].guidance,
                        practiceTotal: queue.length,
                    } : undefined,
                    foundation: foundationRound && session.foundationSource ? foundationProgress(session.foundationSource, foundationRound) : undefined,
                };
                return;
            }

            const lastMainResult = { difficulty: question.difficulty, correct };
            const moved = advanceMain({ ...session, eventIds, score, lastMainResult }, answers);
            transaction.update(sessionRef, { ...swapUpdate, eventIds, ...moved.update, score, lastMainResult, updatedAt: FieldValue.serverTimestamp() });
            outcome = {
                ...completeOrContinue(transaction, moved.next, user.uid, student, award, config, delta, action, correct, explanationFor(question)),
                // A miss on a sub-topic or main-topic question shows the right answer and nothing more.
                ...(correct ? {} : { answer: answerPayload(question, body.optionId) }),
            };
        });

        // Platform-wide question and misconception counts, outside the transaction and never fatal.
        const answered = action === "answer" ? (fromPool ?? initialQuestion) : null;
        if (answered && typeof body.optionId === "string") {
            const correct = body.optionId === answered.correctOptionId;
            await recordAnswerStats({
                questionId: answered.id, microTag: answered.microTag, classLevel: answered.classLevel, isCorrect: correct,
                misconceptionTag: correct ? null : analysisFor(answered, body.optionId)?.misconceptionTag ?? null,
            });
        }

        return NextResponse.json(outcome);
    } catch (error) {
        console.error("Quiz evaluation error", error);
        const auth = authErrorResponse(error);
        const message = error instanceof Error ? error.message : "";
        const conflict = ["REMEDIATION_REQUIRED", "NO_REMEDIATION_PENDING", "STALE_QUESTION"].includes(message);
        // The device's answer queue keeps an answer that waits for a review, and drops one that can never apply.
        const conflictCode = message === "REMEDIATION_REQUIRED" ? "remediation_pending" : message === "STALE_QUESTION" ? "stale_question" : message === "NO_REMEDIATION_PENDING" ? "no_remediation" : undefined;
        if (message === "NO_HINT") return NextResponse.json({ success: false, error: "This question has no hint." }, { status: 400 });
        return auth
            ? NextResponse.json(auth.body, { status: auth.status })
            : NextResponse.json({ success: false, ...(conflictCode ? { code: conflictCode } : {}), error: conflict ? "Complete the current remediation step first" : "Failed to evaluate answer" }, { status: conflict ? 409 : 500 });
    }
}

/** The first of these lessons that is live, for screens that must always have one to show. */
async function publishedConceptWithFallback(tags: Array<string | null | undefined>) {
    for (const tag of [...new Set(tags.filter((value): value is string => typeof value === "string" && value.length > 0))]) {
        const concept = await getPublishedConcept(tag);
        if (concept) return concept;
    }
    return undefined;
}

/** Every lesson of the chapter with whether the student has mastered it, for the completion bonus. */
async function chapterMastery(studentRef: FirebaseFirestore.DocumentReference, concept: MicroConcept, current: string) {
    const lessons = (await getRuntimeConcepts()).filter((item) =>
        item.topicId === concept.topicId && item.classLevel === concept.classLevel && item.status === "published" && !item.foundationOnly);
    if (!lessons.some((item) => item.microTag === current)) lessons.push(concept);
    const others = lessons.filter((item) => item.microTag !== current);
    const progress = others.length ? await adminDb.getAll(...others.map((item) => studentRef.collection("conceptProgress").doc(item.microTag))) : [];
    const mastered = new Set(progress.filter((doc) => doc.data()?.mastered === true).map((doc) => doc.id));
    return lessons.map((item) => ({ microTag: item.microTag, mastered: mastered.has(item.microTag) }));
}

function completeOrContinue(
    transaction: FirebaseFirestore.Transaction,
    session: StoredQuizSession,
    uid: string,
    student: FirebaseFirestore.DocumentData,
    award: CompletionAward,
    config: Awaited<ReturnType<typeof getAssessmentConfig>>,
    delta: number,
    action: "answer" | "remedialComplete",
    isCorrect?: boolean,
    explanation?: LocalizedText,
): EvaluationOutcome {
    const studentRef = adminDb.collection("students").doc(uid);

    if (session.status !== "completed") {
        const question = activeQuestion(session);
        return {
            success: true,
            action,
            isCorrect,
            explanation,
            score: session.score,
            scoreDelta: delta,
            status: session.status,
            completed: false,
            question: question ? toClientQuestion(question, "english") : undefined,
            questionNumber: session.currentQuestionIndex + 1,
            totalQuestions: quizTotal(session),
        };
    }

    const percentage = Math.round(masteryPercentage(session.score, session.maxScore));
    const mastered = isMastered(session.score, session.maxScore, config.masteryThresholdPercent);
    const topicName = session.kind === "weekly" ? "Weekly Review" : session.topicTitle ?? getConcept(session.microTag)?.title.english ?? session.microTag;
    const timeSpentSeconds = sessionDurationSeconds(session.startedAt, Date.now());
    const understandingLevel = percentage >= 85 ? "EXCELLENT" : percentage >= 70 ? "GOOD" : percentage >= 50 ? "AVERAGE" : "WEAK";

    const xpBlocked = isXpBlocked({
        isRetry: Boolean(session.retryOf),
        alreadyAwardedToday: award.alreadyAwardedToday,
    }) || scoringAttemptsExhausted(award.scoringDays);
    const participates = !xpBlocked && !award.participationAwardedToday;
    const baseXp = xpBlocked ? 0 : sessionXp(session, { participation: participates });
    const combo = xpBlocked ? 0 : comboBonus(session.answers ?? []);
    const topicBonus = award.topic && !award.topic.awarded && mastered && isTopicComplete(award.topic.lessons, session.microTag) ? TOPIC_COMPLETION_POINTS : 0;
    const homeworkBonus = session.homeworkId && award.homework && !award.homework.awarded ? homeworkPoints(percentage) : 0;
    const xpEarned = baseXp + combo + topicBonus + homeworkBonus;
    const totalXp = Number(student.xp ?? 0) + xpEarned;
    const streak = nextStreak(student.streak as Partial<StreakState> | undefined, activityDateKey());
    const quizzesCompleted = Number(student.quizzesCompleted ?? 0) + 1;
    const questionsAnswered = Number(student.questionsAnswered ?? 0) + (session.answers?.length ?? 0);
    const lessonsCompleted = Number(student.lessonsCompleted ?? 0);
    const earnedBadgeIds: string[] = Array.isArray(student.badgeIds) ? student.badgeIds : [];
    const freshBadges = newlyEarnedBadges(
        { lessonsCompleted, quizzesCompleted, questionsAnswered, currentStreak: streak.current },
        earnedBadgeIds,
    );

    transaction.set(studentRef.collection("quizResults").doc(session.id), {
        sessionId: session.id,
        topicName,
        microTag: session.microTag,
        score: session.score,
        maxScore: session.maxScore,
        percentage,
        totalHintsUsed: session.hintedQuestionIds?.length ?? 0,
        totalTimeSeconds: timeSpentSeconds,
        xpEarned,
        understandingLevel,
        feedback: mastered ? "Mastery threshold reached." : "Review the prerequisite and try a fresh session.",
        completedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    for (const badgeId of freshBadges) {
        transaction.set(studentRef.collection("badges").doc(badgeId), {
            badgeId,
            earnedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }

    if (participates) {
        transaction.set(award.participationRef, { sessionId: session.id, microTag: session.microTag, points: XP_QUIZ_COMPLETED, awardedAt: FieldValue.serverTimestamp() });
    }
    if (baseXp > 0) {
        transaction.set(award.awardRef, {
            microTag: session.microTag,
            sessionId: session.id,
            xp: xpEarned,
            awardedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }

    // Every point also counts on this week's class leaderboard, with a history line per award.
    const unaidedCorrect = (session.answers ?? []).filter((answer) => answer.isCorrect && !answer.hintUsed && !answer.practice).length;
    const events: PointEvent[] = [];
    if (baseXp > 0) events.push({ id: pointEventId("quiz", session.id), kind: "quiz", points: baseXp, correctAnswers: unaidedCorrect, label: topicName, sessionId: session.id, microTag: session.microTag });
    if (combo > 0) events.push({ id: pointEventId("combo", session.id), kind: "combo", points: combo, correctAnswers: 0, label: topicName, sessionId: session.id, microTag: session.microTag });
    if (topicBonus > 0 && award.topic) events.push({ id: pointEventId("topic", award.topic.topicId), kind: "topic", points: topicBonus, correctAnswers: 0, label: award.topic.title, topicId: award.topic.topicId, microTag: session.microTag });
    if (homeworkBonus > 0 && session.homeworkId) events.push({ id: pointEventId("homework", session.homeworkId), kind: "homework", points: homeworkBonus, correctAnswers: 0, label: topicName, homeworkId: session.homeworkId, sessionId: session.id, microTag: session.microTag });
    if (award.board && events.length) {
        applyPointsGrant(transaction, {
            uid, name: award.board.name, classLevel: session.classLevel, weekKey: award.board.weekKey, now: award.board.now,
            existing: award.board.entry, grant: grantFromEvents(events), schoolId: award.board.schoolId,
        });
    }

    transaction.set(studentRef, {
        xp: totalXp,
        streak,
        quizzesCompleted,
        questionsAnswered,
        ...(freshBadges.length ? { badgeIds: FieldValue.arrayUnion(...freshBadges) } : {}),
        ...(session.kind === "weekly"
            ? {
                lastWeeklyAssessmentAt: FieldValue.serverTimestamp(),
                nextWeeklyAssessmentAt: addDays(new Date(), config.weeklyIntervalDays),
                weeklyScorePercent: percentage,
            }
            : {}),
        updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    if (session.homeworkId) {
        transaction.set(studentRef.collection("homeworkProgress").doc(session.homeworkId), {
            homeworkId: session.homeworkId,
            microTag: session.microTag,
            sessionId: session.id,
            percentage,
            completedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }

    if (session.kind !== "weekly") {
        transaction.set(studentRef.collection("conceptProgress").doc(session.microTag), {
            microTag: session.microTag,
            score: session.score,
            maxScore: session.maxScore,
            percentage,
            mastered,
            lastSessionId: session.id,
            completedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        transaction.set(studentRef.collection("topicProgress").doc(session.microTag), {
            topicId: session.microTag,
            topicName,
            classLevel: session.classLevel,
            understood: mastered,
            understandingLevel,
            completedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }

    return {
        success: true,
        action,
        isCorrect,
        explanation,
        score: session.score,
        scoreDelta: delta,
        status: "completed",
        completed: true,
        mastered,
        percentage,
        totalQuestions: quizTotal(session),
        xpEarned,
        bonuses: { combo, topic: topicBonus, homework: homeworkBonus },
        totalXp,
        streak: streak.current,
        newBadges: freshBadges.map((id) => {
            const badge = BADGE_BY_ID.get(id)!;
            return {
                id,
                title: badge.title.english,
                description: badge.description.english,
                icon: badge.icon,
            };
        }),
    };
}
