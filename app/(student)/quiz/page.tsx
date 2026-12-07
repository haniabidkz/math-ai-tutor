"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { onAuthStateChanged, type User } from "firebase/auth";
import {
    ArrowLeft, ArrowRight, Award, BookOpen, CheckCircle2, CloudOff, Flame, HelpCircle, Layers, Lightbulb,
    LockOpen, RefreshCw, RotateCcw, Sparkles, Star, Target, XCircle,
} from "lucide-react";
import { BilingualText } from "@/components/bilingual-text";
import { ConceptGraphic } from "@/components/concept-graphic";
import { InsightBlock } from "@/components/insight-block";
import { PiMascot, PiSays, type PiMood } from "@/components/student/pi-mascot";
import { LanguagePrompt } from "@/components/student/language-prompt";
import { MistakeBox, type AnswerInfo } from "@/components/student/mistake-box";
import { NoCopy } from "@/components/student/no-copy";
import { ComboChip, DifficultyLadder, OptionTile, QuestionPath, QuizStats, ScoreChip, type PathResult } from "@/components/student/quiz-hud";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { diagnosticPracticeTags } from "@/lib/diagnostic-practice";
import { useAidLanguage } from "@/lib/aid-language";
import { MISTAKE_TYPE_LABELS } from "@/lib/mistake-analysis";
import { auth } from "@/lib/firebase";
import { XP_FIRST_ATTEMPT_CORRECT } from "@/lib/gamification";
import {
    clearSessionQueue,
    enqueueAnswer,
    pendingForSession,
    syncQueue,
    nextOfflineQuestion,
    replayVerdict,
} from "@/lib/offline-queue";
import type { ClientQuestion } from "@/lib/assessment-content";
import type { FoundationProgress } from "@/lib/foundation-fallback";
import type { MistakePayload } from "@/types/assessment";
import type { Difficulty, LocalizedText, MisconceptionTag, MistakeType } from "@/types/curriculum";

interface QuizState {
    id: string;
    kind: "mastery" | "weekly";
    microTag: string;
    /** The student's own class; a foundation round borrows questions from the class before. */
    classLevel?: number;
    question?: ClientQuestion;
    questions?: ClientQuestion[];
    questionNumber: number;
    totalQuestions: number;
    score: number;
}

interface RemedialState {
    microTag: string;
    title: LocalizedText;
    concept: LocalizedText;
    visualKind: string;
    imageUrl?: string;
}

interface MisconceptionState { microTag: string; type: MistakeType; tag: MisconceptionTag; label: string; guidance: LocalizedText; practiceTotal: number }
interface PracticeState { number: number; total: number; isRecheck: boolean }
interface FoundationResult { outcome: "passed" | "not_passed"; title: LocalizedText; classLevel: number }
/** Feedback on the answer just submitted, shown above the next question. */
interface LastAnswer { isCorrect: boolean; explanation?: LocalizedText; mistake?: MistakePayload; answer?: AnswerInfo; /** Earned a point: right, unaided, on the lesson's own list. */ xp?: boolean }
interface ResultState {
    percentage: number;
    mastered: boolean;
    xpEarned?: number;
    bonuses?: { combo: number; topic: number; homework: number };
    totalXp?: number;
    streak?: number;
    newBadges?: Array<{ id: string; title: string; description: string; icon: string }>;
}

/**
 * What the screen shows about the game: how each question went, the run of right answers,
 * and the last move on the difficulty ladder. The server keeps the real score; this only
 * makes it visible and fun.
 */
interface GameState {
    results: PathResult[];
    combo: number;
    bestCombo: number;
    trend: "up" | "down" | null;
    lastDifficulty: Difficulty | null;
    hints: number;
}

/** When no lesson could be attached to a review, the box still shows the answer and the working. */
const fallbackRemedial = (quiz: { microTag: string }): RemedialState => ({
    microTag: quiz.microTag, title: { english: "Learn from this one", romanUrdu: "Learn from this one" }, concept: { english: "", romanUrdu: "" }, visualKind: "pattern",
});

const FRESH_GAME: GameState = { results: [], combo: 0, bestCombo: 0, trend: null, lastDifficulty: null, hints: 0 };
const LEVELS: Difficulty[] = ["easy", "medium", "hard"];
const trendBetween = (from: Difficulty | null, to: Difficulty): "up" | "down" | null =>
    !from || from === to ? null : LEVELS.indexOf(to) > LEVELS.indexOf(from) ? "up" : "down";


function QuizContent() {
    const router = useRouter();
    const params = useSearchParams();
    const [language, chooseLanguage, languageLoaded] = useAidLanguage();
    const [user, setUser] = useState<User | null>(null);
    const [quiz, setQuiz] = useState<QuizState | null>(null);
    const [selected, setSelected] = useState("");
    const [hint, setHint] = useState<LocalizedText | null>(null);
    const [lastAnswer, setLastAnswer] = useState<LastAnswer | null>(null);
    const [remedial, setRemedial] = useState<RemedialState | null>(null);
    const [mistake, setMistake] = useState<MistakePayload | null>(null);
    const [answerInfo, setAnswerInfo] = useState<AnswerInfo | null>(null);
    const [showSolution, setShowSolution] = useState(false);
    const [explanation, setExplanation] = useState<LocalizedText | null>(null);
    const [misconception, setMisconception] = useState<MisconceptionState | null>(null);
    const [practice, setPractice] = useState<PracticeState | null>(null);
    const [foundation, setFoundation] = useState<FoundationProgress | null>(null);
    const [foundationResult, setFoundationResult] = useState<FoundationResult | null>(null);
    const [result, setResult] = useState<ResultState | null>(null);
    const [nextLesson, setNextLesson] = useState<{ microTag: string; title: string } | null>(null);
    const [game, setGame] = useState<GameState>(FRESH_GAME);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    /** A second tap while a request is out would reach the server after it moved on. */
    const inFlight = useRef(false);
    const [pendingCount, setPendingCount] = useState(0);
    const [offline, setOffline] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [offlineFinished, setOfflineFinished] = useState(false);
    /** Every main question shown in this quiz, so answering offline never repeats one. */
    const served = useRef<Set<string>>(new Set());
    /** A sync in progress; a ref, because the online and timer handlers outlive renders. */
    const syncingRef = useRef(false);

    useEffect(() => onAuthStateChanged(auth, async (currentUser) => {
        if (!currentUser) return router.replace("/login?role=student");
        setUser(currentUser);
        await startQuiz(currentUser);
    }), [router]);

    // A mastered lesson gets a small shower of confetti; a light touch, and off for reduced motion.
    useEffect(() => {
        if (!result?.mastered) return;
        let cancelled = false;
        import("canvas-confetti")
            .then((module) => { if (!cancelled) module.default({ particleCount: 90, spread: 70, origin: { y: 0.6 }, disableForReducedMotion: true }); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [result?.mastered]);

    // The result screen says what opened next, from the same source as the dashboard.
    useEffect(() => {
        if (!result || !user) return;
        let cancelled = false;
        (async () => {
            try {
                const response = await fetch("/api/progress", { headers: { Authorization: `Bearer ${await user.getIdToken()}` } });
                const data = await response.json();
                if (!cancelled && response.ok && data.nextLesson) setNextLesson({ microTag: data.nextLesson.microTag, title: data.nextLesson.title?.english ?? "" });
            } catch {
                // The result stands without it.
            }
        })();
        return () => { cancelled = true; };
    }, [result, user]);

    function resetQuestionState() {
        setSelected("");
        setHint(null);
        setMistake(null);
        setAnswerInfo(null);
        setExplanation(null);
        setShowSolution(false);
    }

    /** A quiz left midway: puts the screen back where the student was, review screen included. */
    function restoreSession(session: {
        status: string; question?: ClientQuestion; mainResults?: boolean[];
        practice?: PracticeState | null; misconception?: MisconceptionState | null; foundation?: FoundationProgress | null;
        review?: { remedial?: RemedialState; mistake?: MistakePayload; explanation?: LocalizedText; answer?: AnswerInfo; foundation?: FoundationProgress } | null;
    }) {
        const results: PathResult[] = session.mainResults ?? [];
        let combo = 0;
        let bestCombo = 0;
        for (const result of results) {
            combo = result ? combo + 1 : 0;
            bestCombo = Math.max(bestCombo, combo);
        }
        setGame({ ...FRESH_GAME, results, combo, bestCombo, lastDifficulty: session.question?.difficulty ?? null });
        setPractice(session.status === "misconception_practice" ? session.practice ?? null : null);
        setMisconception(session.misconception ?? null);
        setFoundation(session.status === "foundation_practice" ? session.foundation ?? null : session.review?.foundation ?? null);
        if (session.status === "remedial_required" && session.review) {
            setRemedial(session.review.remedial ?? fallbackRemedial(session as unknown as { microTag: string }));
            setMistake(session.review.mistake ?? null);
            setExplanation(session.review.explanation ?? null);
            setAnswerInfo(session.review.answer ?? null);
        }
    }

    /** Records how a question on the lesson's own list went, for the path and the combo. */
    function recordMainAnswer(correct: boolean | null) {
        setGame((current) => {
            const combo = correct ? current.combo + 1 : correct === null ? current.combo : 0;
            return { ...current, results: [...current.results, correct], combo, bestCombo: Math.max(current.bestCombo, combo) };
        });
    }

    /** A new question from the lesson's own list: note the move on the ladder. */
    function recordMainQuestion(question: ClientQuestion | undefined) {
        if (!question) return;
        setGame((current) => ({ ...current, trend: trendBetween(current.lastDifficulty, question.difficulty), lastDifficulty: question.difficulty }));
    }

    async function startQuiz(currentUser: User, retryOf?: string) {
        setLoading(true);
        setError("");
        setQuiz(null);
        setResult(null);
        setNextLesson(null);
        setRemedial(null);
        setMisconception(null);
        setPractice(null);
        setFoundation(null);
        setFoundationResult(null);
        setLastAnswer(null);
        setGame(FRESH_GAME);
        resetQuestionState();
        try {
            const response = await fetch("/api/quiz", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${await currentUser.getIdToken()}` },
                // The level is chosen by the system from the student's results.
                body: JSON.stringify({
                    kind: params.get("kind") === "weekly" ? "weekly" : "mastery",
                    microTag: params.get("microTag") ?? params.get("topicId"),
                    classLevel: Number(params.get("class") ?? 6),
                    homeworkId: params.get("homeworkId") ?? undefined,
                    retryOf,
                }),
            });
            const data = await response.json();
            if (!response.ok) {
                // A lesson without practice questions yet, or one still locked, explains itself instead of failing.
                if (data.code === "no_questions" || data.code === "locked" || data.code === "premium") {
                    setError(data.error);
                    return;
                }
                throw new Error(data.error);
            }
            // A fresh session invalidates anything still queued from an abandoned one; a resumed
            // one keeps its queue, which syncs as soon as the screen is back.
            if (!data.session.resumed) clearSessionQueue(data.session.id);
            // The questions already asked come first in the list, the current one included.
            served.current = new Set((data.session.questions ?? []).slice(0, data.session.questionNumber ?? 1).map((item: ClientQuestion) => item.id));
            if (data.session.question) served.current.add(data.session.question.id);
            setPendingCount(0);
            setOfflineFinished(false);
            setQuiz(data.session);
            if (data.session.resumed) restoreSession(data.session);
            else setGame({ ...FRESH_GAME, lastDifficulty: data.session.question?.difficulty ?? null });
        } catch {
            setError("The quiz could not start. Please try again.");
        } finally {
            setLoading(false);
        }
    }

    async function evaluate(action: "hint" | "answer" | "remedialComplete") {
        if (!user || !quiz || loading || inFlight.current) return;
        inFlight.current = true;
        setLoading(true);
        setError("");
        // Practice and foundation answers never count on the path or the combo.
        const onMainQuestion = !practice && !foundation;
        // The same id goes with a queued copy, so a request that did reach the server is never counted twice.
        const eventId = crypto.randomUUID();
        const canQueue = action === "answer" && Boolean(quiz.question) && onMainQuestion;
        if (canQueue && typeof navigator !== "undefined" && navigator.onLine === false) {
            answerOffline(quiz, selected, eventId);
            inFlight.current = false;
            setLoading(false);
            return;
        }
        // A connection that is up but carries nothing must not leave the student waiting.
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 15_000);
        try {
            const response = await fetch("/api/evaluate", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${await user.getIdToken()}` },
                body: JSON.stringify({
                    sessionId: quiz.id,
                    eventId,
                    action,
                    questionId: quiz.question?.id,
                    optionId: selected,
                }),
                signal: controller.signal,
            });
            const data = await response.json();
            if (!response.ok) {
                // 409 means the server is a step ahead of this screen (a double tap, a retried
                // request, another tab): pick the session up again where the server has it.
                if (response.status === 409) {
                    await resyncSession(user);
                    return;
                }
                throw new Error(data.error);
            }

            if (action === "hint") {
                setHint(data.hint ?? null);
                setGame((current) => ({ ...current, hints: current.hints + 1 }));
                setQuiz({ ...quiz, score: data.score });
                return;
            }
            if (action === "answer" && onMainQuestion && typeof data.isCorrect === "boolean") recordMainAnswer(data.isCorrect);
            if (data.completed) {
                // The last answer counts too, so the result shows the final score.
                setQuiz({ ...quiz, score: typeof data.score === "number" ? data.score : quiz.score });
                setResult({
                    percentage: data.percentage,
                    mastered: data.mastered,
                    xpEarned: data.xpEarned,
                    bonuses: data.bonuses,
                    totalXp: data.totalXp,
                    streak: data.streak,
                    newBadges: data.newBadges ?? [],
                });
                return;
            }
            if (data.status === "remedial_required") {
                // The review opens even when the server could not name a lesson for it.
                setRemedial(data.remedial ?? fallbackRemedial(quiz));
                setMistake(data.mistake ?? null);
                setAnswerInfo(data.answer ?? null);
                setExplanation(data.explanation ?? null);
                setMisconception(data.misconception ?? null);
                // A previous-class round, when offered, is announced on the review screen.
                setFoundation(data.foundation ?? null);
                setQuiz({ ...quiz, score: data.score });
                return;
            }

            // Next main question, the next practice item, or the next question of a foundation round.
            setLastAnswer(action === "answer" && typeof data.isCorrect === "boolean"
                ? { isCorrect: data.isCorrect, explanation: data.explanation?.english ? data.explanation : undefined, mistake: data.mistake, answer: data.answer, xp: data.isCorrect && !hint && onMainQuestion }
                : null);
            setPractice(data.status === "misconception_practice" ? data.practice ?? null : null);
            setFoundation(data.status === "foundation_practice" ? data.foundation ?? null : null);
            setFoundationResult(data.foundationResult ?? null);
            if (data.status === "active") recordMainQuestion(data.question);
            if (data.question?.id) served.current.add(data.question.id);
            // Answers still waiting on the device go up as soon as the server answers again.
            if (pendingForSession(quiz.id).length) void flushQueue(user, quiz.id);
            setQuiz({ ...quiz, question: data.question, questionNumber: data.questionNumber ?? quiz.questionNumber, score: data.score });
            setRemedial(null);
            resetQuestionState();
            if (data.status !== "misconception_practice") setMisconception(null);
        } catch (caught) {
            // A network failure or a request that never finished: the answer is kept on the device.
            // Practice and foundation questions are not in the local list, so they wait for the network.
            const network = caught instanceof TypeError || (caught instanceof DOMException && caught.name === "AbortError");
            if (network && canQueue) {
                answerOffline(quiz, selected, eventId);
                return;
            }
            setError(network
                ? "You are offline. This question needs the internet; reconnect and press Check answer again. Nothing is lost."
                : "The quiz could not continue. Please try again.");
        } finally {
            window.clearTimeout(timer);
            inFlight.current = false;
            setLoading(false);
        }
    }

    /** Reloads the session as the server has it; a quiz left midway continues from there. */
    async function resyncSession(currentUser: User) {
        inFlight.current = false;
        setLoading(false);
        await startQuiz(currentUser);
    }

    /** Stores the answer on the device and moves on using the locally held questions. */
    function answerOffline(currentQuiz: QuizState, optionId: string, eventId: string = crypto.randomUUID()) {
        enqueueAnswer({
            eventId,
            sessionId: currentQuiz.id,
            questionId: currentQuiz.question!.id,
            optionId,
            position: currentQuiz.questionNumber - 1,
            queuedAt: Date.now(),
        });
        setPendingCount(pendingForSession(currentQuiz.id).length);
        setOffline(true);
        setError("");
        setLastAnswer(null);
        recordMainAnswer(null);

        if (currentQuiz.question) served.current.add(currentQuiz.question.id);
        const next = nextOfflineQuestion(currentQuiz.questions, served.current, currentQuiz);
        if (next) {
            served.current.add(next.id);
            setQuiz({ ...currentQuiz, question: next, questionNumber: currentQuiz.questionNumber + 1 });
            resetQuestionState();
        } else {
            setOfflineFinished(true);
        }
    }

    async function refreshSession(currentUser: User, sessionId: string) {
        const response = await fetch("/api/quiz?sessionId=" + encodeURIComponent(sessionId), {
            headers: { Authorization: "Bearer " + (await currentUser.getIdToken()) },
        });
        const data = await response.json();
        if (!response.ok) return;
        const session = data.session;
        if (session.status === "completed") {
            setOfflineFinished(false);
            setResult({
                percentage: Math.round((session.score / Math.max(1, session.maxScore)) * 100),
                mastered: session.score / Math.max(1, session.maxScore) >= 0.7,
            });
            return;
        }
        // The screen takes the server's state as it is now: the next question, a review to read,
        // or a practice round, after every queued answer was applied.
        setOfflineFinished(false);
        setRemedial(null);
        setLastAnswer(null);
        resetQuestionState();
        setQuiz((current) => current ? {
            ...current,
            question: session.question,
            questions: session.questions ?? current.questions,
            questionNumber: session.questionNumber ?? current.questionNumber,
            score: session.score ?? current.score,
        } : current);
        for (const item of (session.questions ?? []).slice(0, session.questionNumber ?? 0)) served.current.add(item.id);
        if (session.question) served.current.add(session.question.id);
        restoreSession(session);
    }

    /** Replays queued answers oldest-first; the server de-duplicates by eventId. */
    async function flushQueue(currentUser: User, sessionId: string) {
        if (!pendingForSession(sessionId).length || syncingRef.current) return;
        syncingRef.current = true;
        setSyncing(true);
        try {
            const token = await currentUser.getIdToken();
            const outcome = await syncQueue(sessionId, async (item) => {
                const response = await fetch("/api/evaluate", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
                    body: JSON.stringify({
                        sessionId: item.sessionId,
                        eventId: item.eventId,
                        action: "answer",
                        questionId: item.questionId,
                        optionId: item.optionId,
                    }),
                });
                // Kept while the server is busy or a review comes first; dropped only if it can never apply.
                const data = await response.json().catch(() => ({}));
                return replayVerdict(response.status, typeof data.code === "string" ? data.code : null);
            });
            setPendingCount(pendingForSession(sessionId).length);
            if (outcome.synced > 0 || outcome.outcome !== "offline") {
                setOffline(false);
                await refreshSession(currentUser, sessionId);
            }
        } catch {
            setOffline(true);
        } finally {
            syncingRef.current = false;
            setSyncing(false);
        }
    }

    // While answers wait on the device, try again every 20 seconds: the "online" event is not
    // fired by every phone, and a first attempt can fail on a weak signal.
    useEffect(() => {
        if (!user || !quiz || pendingCount === 0) return;
        const timer = window.setInterval(() => {
            if (navigator.onLine !== false) void flushQueue(user, quiz.id);
        }, 20_000);
        return () => window.clearInterval(timer);
    }, [user, quiz?.id, pendingCount]);

    useEffect(() => {
        if (!user || !quiz) return;
        setPendingCount(pendingForSession(quiz.id).length);
        const goOnline = () => { setOffline(false); void flushQueue(user, quiz.id); };
        const goOffline = () => setOffline(true);
        window.addEventListener("online", goOnline);
        window.addEventListener("offline", goOffline);
        if (navigator.onLine) void flushQueue(user, quiz.id);
        else setOffline(true);
        return () => {
            window.removeEventListener("online", goOnline);
            window.removeEventListener("offline", goOffline);
        };
    }, [user, quiz?.id]);

    // Asked once, before the first question; afterwards every hint and explanation follows it.
    if (languageLoaded && !language) return <LanguagePrompt onChoose={chooseLanguage} />;

    if (offlineFinished && quiz) return (
        <main className="flex min-h-screen items-center justify-center bg-[#F4F6FB] p-4 font-body text-slate-900">
            <div className="w-full max-w-lg rounded-3xl border border-slate-200 bg-white p-6 text-center">
                <CloudOff className="mx-auto mb-3 h-12 w-12 text-amber-500" />
                <h1 className="font-display text-2xl font-semibold">All questions answered offline</h1>
                <p className="mt-1 text-slate-600">Reconnect to submit them and see your result.</p>
                <p className="mt-4 text-sm font-bold">{pendingCount} {pendingCount === 1 ? "answer" : "answers"} waiting to sync</p>
                <div className="mt-5 grid gap-3">
                    <Button size="lg" className="h-12 rounded-2xl text-base font-extrabold" onClick={() => user && flushQueue(user, quiz.id)} disabled={syncing}>
                        <RefreshCw className={"mr-2 h-4 w-4 " + (syncing ? "animate-spin" : "")} />{syncing ? "Syncing your answers..." : "Sync now"}
                    </Button>
                    <Button variant="outline" size="lg" className="h-12 rounded-2xl text-base font-bold" asChild><Link href="/dashboard">Dashboard</Link></Button>
                </div>
            </div>
        </main>
    );

    if (result && quiz) {
        const right = quiz.score;
        // Entry-test revision is optional practice outside the chapters: passing it unlocks nothing.
        const basics = (quiz.classLevel === 6 || quiz.classLevel === 7 || quiz.classLevel === 8) && diagnosticPracticeTags(quiz.classLevel).includes(quiz.microTag);
        const unlocked = !basics && result.mastered && nextLesson && nextLesson.microTag !== quiz.microTag ? nextLesson : null;
        return (
            <main className="flex min-h-screen items-center justify-center bg-[#F4F6FB] p-4 font-body text-slate-900">
                <div className="relative w-full max-w-lg overflow-hidden rounded-3xl border border-slate-200 bg-white p-6 text-center md:p-8">
                    <PiMascot mood={result.mastered ? "cheer" : "happy"} size={96} className="mx-auto" />
                    <h1 className="mt-3 font-display text-3xl font-bold">{result.mastered ? "Well done!" : "Good effort!"}</h1>
                    <p className="mt-1 text-base font-bold text-slate-600">
                        {result.mastered ? "Lesson mastered" : "Not mastered yet. One more try and you have it."}
                    </p>

                    <div className="mx-auto my-6 flex h-40 w-40 items-center justify-center rounded-full" style={{ background: `conic-gradient(${result.mastered ? "#15803D" : "#4F46E5"} ${Math.max(0, Math.min(100, result.percentage)) * 3.6}deg, #E6E8F0 0)` }} role="img" aria-label={`${result.percentage} percent`}>
                        <div className="flex h-32 w-32 flex-col items-center justify-center rounded-full bg-white">
                            <span className={`font-display text-4xl font-bold ${result.mastered ? "text-emerald-700" : "text-indigo-700"}`}>{result.percentage}%</span>
                            <span className="text-xs font-bold text-slate-500">{right} of {quiz.totalQuestions} right</span>
                        </div>
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                        <div className="rounded-2xl bg-indigo-50 p-3">
                            <p className="font-display text-2xl font-bold text-indigo-900">+{result.xpEarned ?? 0}</p>
                            <p className="text-xs font-extrabold text-indigo-800">XP</p>
                            {typeof result.totalXp === "number" ? <p className="text-[11px] font-bold text-indigo-700">Total {result.totalXp}</p> : null}
                        </div>
                        <div className="rounded-2xl bg-orange-50 p-3">
                            <p className="flex items-center justify-center gap-1 font-display text-2xl font-bold text-orange-900"><Flame className="h-5 w-5" />{result.streak ?? 0}</p>
                            <p className="text-xs font-extrabold text-orange-800">day streak</p>
                        </div>
                        <div className="rounded-2xl bg-amber-50 p-3">
                            <p className="font-display text-2xl font-bold text-amber-900">x{Math.max(game.bestCombo, 0)}</p>
                            <p className="text-xs font-extrabold text-amber-800">best combo</p>
                        </div>
                    </div>
                    {result.xpEarned === 0 ? <p className="mt-2 text-xs font-bold text-slate-500">{"A retry or a repeat today earns no XP, but mastery still counts."}</p> : null}
                    {result.bonuses && (result.bonuses.combo || result.bonuses.topic || result.bonuses.homework) ? (
                        <p className="mt-2 text-xs font-bold text-indigo-700">
                            {"Bonus inside:"}
                            {result.bonuses.topic ? ` +${result.bonuses.topic} ${"chapter complete"}` : ""}
                            {result.bonuses.combo ? ` +${result.bonuses.combo} ${"combo"}` : ""}
                            {result.bonuses.homework ? ` +${result.bonuses.homework} ${"homework"}` : ""}
                        </p>
                    ) : null}

                    {result.newBadges?.length ? (
                        <div className="mt-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-left">
                            <p className="mb-2 flex items-center gap-2 text-sm font-extrabold text-emerald-800"><Sparkles className="h-4 w-4" />New badges</p>
                            <ul className="space-y-1">
                                {result.newBadges.map((badge) => (
                                    <li key={badge.id} className="flex items-center gap-2 text-sm text-emerald-900">
                                        <Award className="h-4 w-4 shrink-0" />
                                        <span className="font-bold">{badge.title}</span>
                                        <span className="text-emerald-700">· {badge.description}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : null}

                    {unlocked ? (
                        <div className="mt-4 flex items-center gap-3 rounded-2xl bg-teal-700 p-4 text-left text-white">
                            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20"><LockOpen className="h-5 w-5" /></span>
                            <div>
                                <p className="text-[11px] font-extrabold uppercase opacity-90">Unlocked</p>
                                <p className="font-bold">{unlocked.title}</p>
                            </div>
                        </div>
                    ) : null}

                    <div className="mt-6 grid gap-3">
                        {unlocked ? (
                            <Button size="lg" className="h-13 rounded-2xl text-base font-extrabold" asChild>
                                <Link href={`/learn?microTag=${encodeURIComponent(unlocked.microTag)}&class=${quiz.classLevel ?? ""}`}>{"Start the next lesson"}<ArrowRight className="ml-2 h-5 w-5" /></Link>
                            </Button>
                        ) : (
                            <Button size="lg" className="h-13 rounded-2xl text-base font-extrabold" asChild><Link href="/dashboard">Dashboard</Link></Button>
                        )}
                        <Button variant="outline" size="lg" className="h-12 rounded-2xl text-base font-bold" onClick={() => user && startQuiz(user, quiz.id)}>
                            <RotateCcw className="mr-2 h-4 w-4" />{!result.mastered ? "Try again" : result.percentage >= 100 ? "Play again" : "Play again for 100%"}
                        </Button>
                        {unlocked ? <Button variant="ghost" asChild><Link href="/dashboard">Dashboard</Link></Button> : null}
                    </div>
                </div>
            </main>
        );
    }

    if (loading && !quiz) return <div className="flex min-h-screen items-center justify-center bg-[#F4F6FB] font-body"><p className="font-bold text-slate-600">Preparing quiz...</p></div>;

    if (remedial && quiz) return (
        <NoCopy><main className="min-h-screen bg-white p-4 font-body text-slate-900 md:p-8">
            <div className="mx-auto max-w-3xl">
                <div className="mb-4 flex items-center justify-between gap-3">
                    <span className="text-sm font-extrabold text-slate-500">Question {quiz.questionNumber} of {quiz.totalQuestions}</span>
                </div>
                <PiSays mood="oops">
                    {"No problem. See where it slipped, then the next one."}
                </PiSays>
                <ConceptGraphic imageUrl={remedial.imageUrl} alt={remedial.title.english} className="mt-4 rounded-2xl border border-gray-200" />
                <div className="mt-5">
                    <span className="inline-flex items-center gap-1 rounded-xl bg-indigo-50 px-2.5 py-1 text-xs font-extrabold text-indigo-800"><HelpCircle className="h-3 w-3" />{"Learn from this one"}</span>
                    <h1 className="mt-2 font-display text-2xl font-semibold">{remedial.title.english}</h1>
                </div>
                <MistakeBox className="mt-4" language={language} mistake={mistake} answer={answerInfo} explanation={explanation} concept={remedial.concept}
                    misconception={misconception} foundation={foundation} classLevel={quiz.classLevel} />
                <div className="mt-6 flex justify-end">
                    <Button size="lg" className="h-13 w-full rounded-2xl text-base font-extrabold sm:w-auto sm:px-8" onClick={() => evaluate("remedialComplete")} disabled={loading}>
                        {foundation ? `Start the Class ${foundation.classLevel} round` : misconception ? "Start targeted practice" : "Got it, next"}<ArrowRight className="ml-2 h-5 w-5" />
                    </Button>
                </div>
            </div>
        </main></NoCopy>
    );

    const question = quiz?.question;
    const right = game.results.filter((item) => item === true).length;
    const wrong = game.results.filter((item) => item === false).length;
    const mood: PiMood = hint ? "think" : lastAnswer?.isCorrect ? "cheer" : lastAnswer && !lastAnswer.isCorrect ? "oops" : "happy";
    const piLine = hint
        ? "The hint is here. Read it, then choose."
        : foundation
            ? `Class ${foundation.classLevel} round. Take your time, this one is just practice.`
            : practice
                ? "Practice question. It does not count; it helps."
                : lastAnswer?.isCorrect && game.combo >= 2
                    ? `${game.combo} in a row! Keep the combo going.`
                    : lastAnswer?.isCorrect
                        ? "Correct! On to the next one."
                        : game.trend === "up"
                            ? "Right answers, so a bit harder now. You can do it."
                            : game.trend === "down"
                                ? "A little easier this time, then we climb again."
                                : "Read the question slowly. You have this.";

    return (
        <NoCopy className="min-h-screen bg-[#F4F6FB] font-body text-slate-900">
            <header className="border-b bg-white">
                <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
                    <div className="flex items-center gap-1">
                        <Button variant="ghost" className="px-2 font-bold sm:px-4" asChild>
                            <Link href="/dashboard" aria-label="Exit quiz"><ArrowLeft className="h-4 w-4 sm:mr-2" /><span className="hidden sm:inline">Exit quiz</span></Link>
                        </Button>
                        {quiz && quiz.kind === "mastery" && !params.get("homeworkId") ? (
                            // Reading the lesson again keeps the quiz where it is; coming back continues it.
                            <Button variant="ghost" className="px-2 font-bold sm:px-3" asChild>
                                <Link href={`/learn?microTag=${encodeURIComponent(quiz.microTag)}&class=${quiz.classLevel ?? params.get("class") ?? ""}&review=1`} aria-label="Read the lesson again"><BookOpen className="h-4 w-4 sm:mr-2" /><span className="hidden sm:inline">Lesson</span></Link>
                            </Button>
                        ) : null}
                    </div>
                    {quiz ? (
                        <div className="flex items-center gap-2">
                            <ComboChip combo={game.combo} />
                            <ScoreChip score={quiz.score} />
                        </div>
                    ) : null}
                </div>
            </header>
            <main className="mx-auto max-w-5xl px-4 py-6">
                {error ? <Alert variant="destructive" className="mb-5"><XCircle className="h-4 w-4" /><AlertDescription>{error}</AlertDescription></Alert> : null}
                {offline || pendingCount > 0 ? (
                    <Alert className="mb-5 border-slate-300 bg-slate-100">
                        <CloudOff className="h-4 w-4 text-slate-700" />
                        <AlertTitle className="text-slate-900">{offline ? "You are offline" : "Syncing your answers..."}</AlertTitle>
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-slate-700">
                            <span>
                                {offline ? "Keep going. Your answers are saved on this device and will sync automatically." : ""}
                                {pendingCount > 0 ? ` ${pendingCount} ${pendingCount === 1 ? "answer" : "answers"} waiting to sync.` : ""}
                            </span>
                            {pendingCount > 0 ? (
                                <Button size="sm" variant="outline" onClick={() => user && quiz && flushQueue(user, quiz.id)} disabled={syncing}>
                                    <RefreshCw className={"mr-2 h-3.5 w-3.5 " + (syncing ? "animate-spin" : "")} />Sync now
                                </Button>
                            ) : null}
                        </AlertDescription>
                    </Alert>
                ) : null}

                <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
                    <section className="min-w-0">
                        {foundation ? (
                            <InsightBlock tone="concept" className="mb-4" icon={<Layers className="h-4 w-4" />}
                                title={`Class ${foundation.classLevel} ${foundation.title.english} · question ${foundation.number} of ${foundation.total}${foundation.maxRounds > 1 ? ` · round ${foundation.round} of ${foundation.maxRounds}` : ""}`}>
                                Get {foundation.passMark} of {foundation.total} right to return to your Class {quiz?.classLevel ?? ""} questions. These do not count towards your score.
                            </InsightBlock>
                        ) : null}
                        {foundationResult ? (
                            <InsightBlock tone={foundationResult.outcome === "passed" ? "correct" : "concept"} className="mb-4" icon={<Layers className="h-4 w-4" />}
                                title={foundationResult.outcome === "passed" ? `Well done: Class ${foundationResult.classLevel} ${foundationResult.title.english} is solid.` : `The Class ${foundationResult.classLevel} round is over.`}>
                                {foundationResult.outcome === "passed"
                                    ? `Back to your Class ${quiz?.classLevel ?? ""} questions.`
                                    : `Keep going with your Class ${quiz?.classLevel ?? ""} questions. If ${foundationResult.title.english} still feels hard, ask your teacher for help.`}
                            </InsightBlock>
                        ) : null}
                        {practice ? (
                            <InsightBlock tone="repeat" className="mb-4" icon={<Target className="h-4 w-4" />}
                                title={practice.isRecheck ? "Re-check question" : `Targeted practice ${practice.number} / ${practice.total}`}>
                                {misconception ? `Extra practice for ${MISTAKE_TYPE_LABELS[misconception.type].english.toLowerCase()} mistakes on this topic.` : null}
                            </InsightBlock>
                        ) : null}
                        {lastAnswer ? (
                            lastAnswer.isCorrect ? (
                                <InsightBlock tone="correct" className="mb-4" icon={<CheckCircle2 className="h-4 w-4" />} title={<>{"Correct!"}{lastAnswer.xp ? <span className="rounded-full bg-white/80 px-2 py-0.5 text-xs font-semibold normal-case tracking-normal"><Star className="mr-1 inline h-3 w-3" />+{XP_FIRST_ATTEMPT_CORRECT} XP</span> : null}</>}>
                                    {lastAnswer.explanation ? (
                                        <>
                                            <button type="button" className="text-xs font-bold text-emerald-800 underline-offset-2 hover:underline" onClick={() => setShowSolution((open) => !open)} aria-expanded={showSolution}>
                                                {showSolution ? "Hide solution" : "Show solution"}
                                            </button>
                                            {showSolution ? <BilingualText text={lastAnswer.explanation} switcher={false} className="mt-2" /> : null}
                                        </>
                                    ) : null}
                                </InsightBlock>
                            ) : lastAnswer.mistake ? (
                                <MistakeBox language={language} mistake={lastAnswer.mistake} answer={lastAnswer.answer} explanation={lastAnswer.explanation} className="mb-4" />
                            ) : lastAnswer.answer ? (
                                // Sub-topic and main-topic questions only mark: the right answer, no reasons.
                                <InsightBlock tone="wrong" className="mb-4" icon={<XCircle className="h-4 w-4" />} title={"Not quite"}>
                                    <span className="block">{`Your answer: ${lastAnswer.answer.selected.id}. ${lastAnswer.answer.selected.text}`}</span>
                                    <span className="block font-bold">{`Correct answer: ${lastAnswer.answer.correct.id}. ${lastAnswer.answer.correct.text}`}</span>
                                </InsightBlock>
                            ) : null
                        ) : null}

                        {quiz && question ? (
                            <>
                                <div className="mb-4 rounded-2xl border border-slate-200 bg-white p-4">
                                    <QuestionPath total={quiz.totalQuestions} current={quiz.questionNumber} results={game.results} />
                                    {!practice && !foundation ? <DifficultyLadder current={question.difficulty} trend={game.trend} className="mt-4" /> : null}
                                </div>
                                <PiSays mood={mood} className="mb-4 lg:hidden">{piLine}</PiSays>
                                <div className="rounded-3xl border border-slate-200 bg-white p-5 md:p-7">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-sm font-extrabold text-slate-500">Question {quiz.questionNumber} of {quiz.totalQuestions}</span>
                                        <span className="rounded-xl bg-slate-100 px-2.5 py-1 text-xs font-extrabold capitalize text-slate-600">{question.difficulty}</span>
                                    </div>
                                    <h2 className="mt-3 break-words font-display text-2xl font-semibold leading-snug md:text-3xl md:leading-snug">{question.question}</h2>
                                    <div className="mt-5 grid gap-3 md:grid-cols-2">
                                        {question.options.map((option) => (
                                            <OptionTile key={option.id} letter={option.id} text={option.text} selected={selected === option.id} disabled={loading} onClick={() => setSelected(option.id)} />
                                        ))}
                                    </div>
                                    {hint ? (
                                        <InsightBlock tone="hint" className="mt-4" icon={<Lightbulb className="h-4 w-4" />} title="Hint">
                                            <BilingualText text={hint} prompt="Read the hint in" switcher={false} />
                                        </InsightBlock>
                                    ) : null}
                                    <div className="mt-6 flex flex-wrap gap-3">
                                        {(question.level ?? "micro") === "micro" ? (
                                            <Button variant="outline" size="lg" className="h-14 rounded-2xl px-5 text-base font-extrabold" onClick={() => evaluate("hint")} disabled={loading || !!hint}>
                                                <Lightbulb className="mr-2 h-5 w-5" />Hint
                                            </Button>
                                        ) : null}
                                        <Button size="lg" className="h-14 flex-1 rounded-2xl text-base font-extrabold" onClick={() => evaluate("answer")} disabled={!selected || loading || syncing}>
                                            Check answer<CheckCircle2 className="ml-2 h-5 w-5" />
                                        </Button>
                                    </div>
                                </div>
                            </>
                        ) : <Button onClick={() => user && startQuiz(user)}>Try again</Button>}
                    </section>

                    {quiz && question ? (
                        <aside className="hidden space-y-4 lg:block">
                            <PiSays mood={mood}>{piLine}</PiSays>
                            <div className="rounded-2xl border border-slate-200 bg-white p-4">
                                <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-extrabold uppercase text-slate-500">Combo</span>
                                    <span className="font-display text-2xl font-bold text-indigo-700">x{game.combo}</span>
                                </div>
                                <div className="mt-2 grid grid-cols-5 gap-1.5">
                                    {Array.from({ length: 5 }, (_, index) => <span key={index} className={`h-3 rounded-full ${index < Math.min(game.combo, 5) ? "bg-indigo-600" : "bg-slate-200"}`} />)}
                                </div>
                                <p className="mt-2 text-xs font-bold text-slate-500">{"Right answers in a row. Best this quiz:"} x{game.bestCombo}</p>
                            </div>
                            <QuizStats right={right} wrong={wrong} hints={game.hints} />
                        </aside>
                    ) : null}
                </div>
            </main>
        </NoCopy>
    );
}

export default function QuizPage() {
    return <Suspense fallback={<div className="flex min-h-screen items-center justify-center">Loading...</div>}><QuizContent /></Suspense>;
}
