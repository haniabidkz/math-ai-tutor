"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
    AlertTriangle, ArrowLeft, CheckCircle2, Circle, Loader2, Pause, Pencil, Play,
    Plus, RefreshCw, RotateCcw, Rocket, ShieldCheck, SkipForward, Trash2, XCircle,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, adminApi, jsonInit } from "@/lib/admin-api";
import { DIFFICULTIES, LEVEL_LABELS } from "@/lib/ai-studio/quotas";
import {
    NEW_MICRO_TAG, OPTION_LETTERS, REWRITE_REASON_KEYS, REWRITE_REASONS,
    type DraftConcept, type DraftQuestion, type GenerationDraft, type GenerationStep, type OptionLetter, type RewriteReason,
    withHelp,
} from "@/lib/ai-studio/types";
import { blockingIssues, normalizeText, validateDraft, type DraftIssue } from "@/lib/ai-studio/validate";
import { MISCONCEPTION_TAGS, MISCONCEPTIONS } from "@/lib/mistake-analysis";
import { LessonVisualView, WorkedExampleCard } from "@/components/lesson-visual";
import { parseVisualSpec } from "@/lib/lesson-visual";
import type { Difficulty, LessonVisual, LocalizedText, MisconceptionTag, WorkedExample } from "@/types/curriculum";

/** Failures worth retrying automatically; a bad key or missing credit stops at once. */
const RETRYABLE = new Set(["failed", "bad_output", "rejected", "refused"]);
const MAX_TRIES = 3;
/**
 * Free services are often busy or allow few requests a minute; waiting is expected, not a
 * failure. The limit counts waits in a row, so a long pool can wait many times in total.
 */
const WAIT_MS: Record<string, number> = { rate_limited: 60_000, busy: 15_000, network: 5_000, gateway: 5_000 };
const MAX_WAITS_IN_A_ROW = 20;
/** Steps that run at the same time. A hard batch takes about 90 seconds, so hard batches start first. */
const PARALLEL_STEPS = 3;
/** At most this many batches of one difficulty at once, so batches written together rarely overlap. */
const SAME_DIFFICULTY_AT_ONCE = 2;
const SLOWEST_FIRST: Record<Difficulty, number> = { hard: 0, medium: 1, easy: 2 };
/** Answers are checked while the pool is still being written, as soon as a full check batch waits. */
const CHECK_BATCH = 5;
/** Failures no retry can fix until the admin changes the account or the model: the run stops at once. */
const STOP_CODES = new Set(["not_configured", "invalid_key", "no_credit", "model_unavailable"]);
const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const needsCheck = (question: DraftQuestion) =>
    question.verification.status === "pending" && question.questionText.trim().length > 0 && question.options.every((option) => option.trim().length > 0);

/**
 * Replies of steps running together can arrive out of order. Everything they report only grows
 * (steps done, questions, answers checked, attempts), so the reply saved later has the larger tally.
 */
function savedLater(next: GenerationDraft, current: GenerationDraft): boolean {
    const tally = (draft: GenerationDraft) => [
        draft.steps.filter((step) => step.status === "done").length,
        draft.questions.length,
        draft.questions.filter((question) => question.verification.status !== "pending").length,
        draft.steps.reduce((sum, step) => sum + step.attempts, 0),
    ];
    const [after, before] = [tally(next), tally(current)];
    const differs = after.findIndex((value, index) => value !== before[index]);
    return differs < 0 || after[differs] > before[differs];
}
const capital = (value: string) => `${value[0].toUpperCase()}${value.slice(1)}`;
const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : "Something went wrong");

function describeFailure(caught: unknown): string {
    const problems = caught instanceof ApiError && Array.isArray(caught.body.problems) ? (caught.body.problems as string[]) : [];
    return problems.length ? `${errorText(caught)}: ${problems.slice(0, 3).join("; ")}` : errorText(caught);
}

function stepLabels(steps: GenerationStep[]): Map<string, string> {
    const reached: Partial<Record<Difficulty, number>> = {};
    const labels = new Map<string, string>();
    for (const step of steps) {
        if (step.kind === "concept" || !step.difficulty) {
            labels.set(step.id, "Concept explanation and local example");
            continue;
        }
        const start = (reached[step.difficulty] ?? 0) + 1;
        const end = start + (step.count ?? 0) - 1;
        reached[step.difficulty] = end;
        labels.set(step.id, `${capital(step.difficulty)} questions ${start}–${end}`);
    }
    return labels;
}

/** What the card shows after a Regenerate request. */
export type RewriteResult = { ok: true; passed: boolean } | { ok: false; message: string };

const isChecked = (question: DraftQuestion) => question.verification.status === "agrees" || question.verification.status === "confirmed";

export function AiDraftReview({ draftId, autoRun = false, onClose, onPublished }: {
    draftId: string;
    autoRun?: boolean;
    onClose: () => void;
    onPublished: () => void;
}) {
    const [draft, setDraft] = useState<GenerationDraft | null>(null);
    const [liveTexts, setLiveTexts] = useState<string[]>([]);
    const [phase, setPhase] = useState<"idle" | "generating" | "checking" | "approving">("idle");
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [waiting, setWaiting] = useState("");
    const [filter, setFilter] = useState<"all" | "problems" | Difficulty>("all");
    const [showDetails, setShowDetails] = useState(true);
    const [openEditors, setOpenEditors] = useState<Set<string>>(new Set());
    const [newKey, setNewKey] = useState<string | null>(null);
    const [replaceLesson, setReplaceLesson] = useState(true);
    /** Unset means the default: a micro-topic pool replaces the older questions, larger pools add to them. */
    const [replaceOldChoice, setReplaceOldChoice] = useState<boolean | null>(null);
    const [olderQuestionCount, setOlderQuestionCount] = useState(0);
    const stopRef = useRef(false);
    const startedRef = useRef(false);
    /** Set by "Reset this step": the next request for that step takes it over. */
    const forceRef = useRef<string | null>(null);
    /** Waits in progress; steps running together may each be waiting. */
    const wakersRef = useRef(new Set<() => void>());
    /** The steps requests are in flight for and when each started, so the screen shows them moving. */
    const [running, setRunning] = useState<Record<string, number>>({});
    const [stuck, setStuck] = useState<{ stepId: string; startedAt: number | null } | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const base = `/api/admin/ai-studio/drafts/${draftId}`;

    /** A wait the admin can cut short, for example by resetting a stuck step. */
    const pause = useCallback((ms: number) => new Promise<void>((resolve) => {
        const wake = () => {
            window.clearTimeout(timer);
            wakersRef.current.delete(wake);
            resolve();
        };
        const timer = window.setTimeout(wake, ms);
        wakersRef.current.add(wake);
    }), []);
    const wakeAll = () => {
        for (const wake of [...wakersRef.current]) wake();
    };

    const anyRunning = Object.keys(running).length > 0;
    useEffect(() => {
        if (!anyRunning) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1_000);
        return () => window.clearInterval(timer);
    }, [anyRunning]);
    const elapsed = (since: number) => {
        const seconds = Math.max(0, Math.round((now - since) / 1000));
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    };

    const load = useCallback(async () => {
        const data = await adminApi<{ draft: GenerationDraft; liveTexts: string[]; olderQuestionCount?: number }>(base);
        setDraft(data.draft);
        setLiveTexts(data.liveTexts);
        setOlderQuestionCount(data.olderQuestionCount ?? 0);
        return data.draft;
    }, [base]);

    const liveSet = useMemo(() => new Set(liveTexts.map(normalizeText)), [liveTexts]);
    const issues = useMemo(() => (draft ? validateDraft(draft, liveSet) : []), [draft, liveSet]);
    const blocking = blockingIssues(issues);
    const issuesByKey = useMemo(() => {
        const grouped = new Map<string, DraftIssue[]>();
        for (const issue of issues) grouped.set(issue.where, [...(grouped.get(issue.where) ?? []), issue]);
        return grouped;
    }, [issues]);

    /** Answers every unchecked question, a batch at a time, until none are left. */
    const check = useCallback(async () => {
        stopRef.current = false;
        setError("");
        setPhase("checking");
        let failures = 0;
        let waits = 0;
        try {
            while (!stopRef.current) {
                try {
                    const data = await adminApi<{ draft: GenerationDraft; checked: number; remaining: number }>(`${base}/verify`, { method: "POST" });
                    setWaiting("");
                    setDraft(data.draft);
                    if (!data.checked || !data.remaining) break;
                    failures = 0;
                    waits = 0;
                } catch (caught) {
                    const code = caught instanceof ApiError ? String(caught.body.code ?? "") : "";
                    if (WAIT_MS[code] && waits < MAX_WAITS_IN_A_ROW) {
                        waits += 1;
                        setWaiting(`${errorText(caught)} Waiting ${WAIT_MS[code] / 1000} seconds, then continuing...`);
                        await sleep(WAIT_MS[code]);
                        continue;
                    }
                    failures += 1;
                    if (!RETRYABLE.has(code) || failures >= MAX_TRIES) {
                        setError(describeFailure(caught));
                        break;
                    }
                    await sleep(1_500);
                }
            }
        } finally {
            setWaiting("");
            setPhase("idle");
        }
    }, [base]);

    /**
     * Runs the plan with up to three steps at a time: the lesson first, because every question is
     * written from its scope, then the question batches, slowest first. Answers are checked while
     * the rest is still being written. A rejected reply is retried with the reasons; a step that
     * keeps failing is set aside for the admin and the others carry on, so one bad batch never
     * freezes the queue. With `only`, just that step runs.
     */
    const generate = useCallback(async (start: GenerationDraft, only?: string) => {
        stopRef.current = false;
        forceRef.current = null;
        setError("");
        setPhase("generating");
        let current = start;
        const take = (next: GenerationDraft) => {
            if (!savedLater(next, current)) return;
            current = next;
            setDraft(next);
        };
        const tries = new Map<string, number>();
        const holds = new Map<string, number>();
        const givenUp = new Set<string>();
        const inFlight = new Map<string, GenerationStep>();
        let lastFailure = "";
        let halted = "";
        let checkFailure = "";
        let writing = true;

        const nextStep = (): GenerationStep | undefined => {
            const open = current.steps.filter((step) => step.status !== "done" && !givenUp.has(step.id) && !inFlight.has(step.id) && (!only || step.id === only));
            const lesson = current.steps.find((step) => step.kind === "concept");
            // Questions wait for the lesson, unless it was set aside after failing.
            if (!only && lesson && lesson.status !== "done" && !givenUp.has(lesson.id)) return open.find((step) => step.id === lesson.id);
            const sameDifficulty = (difficulty?: Difficulty) => [...inFlight.values()].filter((step) => step.difficulty === difficulty).length;
            return open
                .filter((step) => step.kind === "questions" && step.difficulty && sameDifficulty(step.difficulty) < SAME_DIFFICULTY_AT_ONCE)
                .sort((left, right) => SLOWEST_FIRST[left.difficulty!] - SLOWEST_FIRST[right.difficulty!])[0]
                ?? open.find((step) => step.kind === "concept");
        };

        const worker = async () => {
            let limitWaits = 0;
            while (!stopRef.current && !halted) {
                const step = nextStep();
                if (!step) {
                    if (!inFlight.size) return;
                    await sleep(300);
                    continue;
                }
                inFlight.set(step.id, step);
                setRunning((value) => ({ ...value, [step.id]: Date.now() }));
                try {
                    const force = forceRef.current === step.id;
                    if (force) forceRef.current = null;
                    const data = await adminApi<{ draft: GenerationDraft }>(`${base}/generate`, jsonInit("POST", { stepId: step.id, ...(force ? { force: true } : {}) }));
                    setWaiting("");
                    setStuck((value) => (value?.stepId === step.id ? null : value));
                    limitWaits = 0;
                    take(data.draft);
                } catch (caught) {
                    const body = caught instanceof ApiError ? caught.body : {};
                    if (body.draft) take(body.draft as GenerationDraft);
                    // An earlier request (another tab, or one cut off by a timeout) still holds this
                    // step. Wait for it to finish or go stale; the admin can reset it at any time.
                    const held = holds.get(step.id) ?? 0;
                    if (caught instanceof ApiError && caught.status === 409 && current.status === "generating" && held < 40) {
                        holds.set(step.id, held + 1);
                        const details = body.details as { startedAt?: number | null } | undefined;
                        setStuck({ stepId: step.id, startedAt: details?.startedAt ?? null });
                        await pause(10_000);
                        current = await load();
                        continue;
                    }
                    const code = String(body.code ?? "");
                    if (STOP_CODES.has(code)) {
                        halted = describeFailure(caught);
                        continue;
                    }
                    if (WAIT_MS[code] && limitWaits < MAX_WAITS_IN_A_ROW) {
                        limitWaits += 1;
                        setWaiting(`${errorText(caught)} Waiting ${WAIT_MS[code] / 1000} seconds, then continuing...`);
                        await pause(WAIT_MS[code]);
                        continue;
                    }
                    const count = (tries.get(step.id) ?? 0) + 1;
                    tries.set(step.id, count);
                    if (RETRYABLE.has(code) && count < MAX_TRIES) {
                        await pause(1_000);
                        continue;
                    }
                    givenUp.add(step.id);
                    lastFailure = describeFailure(caught);
                    setStuck((value) => (value?.stepId === step.id ? null : value));
                } finally {
                    inFlight.delete(step.id);
                    setRunning((value) => {
                        const next = { ...value };
                        delete next[step.id];
                        return next;
                    });
                }
            }
        };

        /** Questions a check is running for, and questions already sent once, so none is checked twice. */
        const claimed = new Set<string>();
        const sent = new Set<string>();
        /**
         * Checks answers in batches of five: one check at a time while questions are written,
         * then several at once for whatever is left, each with its own questions.
         */
        const checker = async (index: number) => {
            let failures = 0;
            let waits = 0;
            while (!stopRef.current && !halted) {
                const free = current.questions.filter((question) => needsCheck(question) && !claimed.has(question.key) && !sent.has(question.key));
                if (!free.length && !writing) return;
                if (!free.length || (writing && (index > 0 || free.length < CHECK_BATCH))) {
                    await sleep(500);
                    continue;
                }
                const keys = free.slice(0, CHECK_BATCH).map((question) => question.key);
                for (const key of keys) claimed.add(key);
                try {
                    const data = await adminApi<{ draft: GenerationDraft; checked: number; remaining: number }>(`${base}/verify`, jsonInit("POST", { keys }));
                    for (const key of keys) sent.add(key);
                    setWaiting("");
                    take(data.draft);
                    failures = 0;
                    waits = 0;
                } catch (caught) {
                    const code = caught instanceof ApiError ? String(caught.body.code ?? "") : "";
                    if (WAIT_MS[code] && waits < MAX_WAITS_IN_A_ROW) {
                        waits += 1;
                        setWaiting(`${errorText(caught)} Waiting ${WAIT_MS[code] / 1000} seconds, then continuing...`);
                        await sleep(WAIT_MS[code]);
                        continue;
                    }
                    failures += 1;
                    if (!RETRYABLE.has(code) || failures >= MAX_TRIES) {
                        checkFailure = describeFailure(caught);
                        return;
                    }
                    await sleep(1_500);
                } finally {
                    for (const key of keys) claimed.delete(key);
                }
            }
        };

        try {
            const checking = Promise.all(Array.from({ length: PARALLEL_STEPS }, (_, index) => checker(index)));
            await Promise.all(Array.from({ length: only ? 1 : PARALLEL_STEPS }, () => worker()));
            writing = false;
            if (!stopRef.current && !halted) setPhase("checking");
            await checking;
            setWaiting("");
            if (halted) setError(halted);
            else if (givenUp.size) {
                setError(givenUp.size === 1
                    ? `One step could not be finished: ${lastFailure} It has "Try again" and "Skip" below; the other steps carried on.`
                    : `${givenUp.size} steps could not be finished. The last problem: ${lastFailure} Each one has "Try again" and "Skip" below.`);
            } else if (checkFailure) setError(checkFailure);
        } finally {
            setRunning({});
            setStuck(null);
            setWaiting("");
            setPhase("idle");
        }
    }, [base, load, pause]);

    useEffect(() => {
        let cancelled = false;
        load()
            .then((loaded) => {
                if (cancelled || startedRef.current) return;
                if (autoRun && loaded.status === "generating") {
                    startedRef.current = true;
                    void generate(loaded);
                    return;
                }
                // A finished pool that was left before every answer was checked resumes checking,
                // so scope and answer problems show up without an extra click.
                const unchecked = loaded.status === "needs_review" && loaded.questions.some((question) => question.verification.status === "pending" && question.questionText.trim());
                if (unchecked) {
                    startedRef.current = true;
                    void check();
                }
            })
            .catch((caught) => setError(errorText(caught)));
        // Leaving the screen stops the loop after the request in flight.
        return () => {
            cancelled = true;
            stopRef.current = true;
        };
    }, [autoRun, check, generate, load]);

    async function edit(body: Record<string, unknown>): Promise<boolean> {
        try {
            const data = await adminApi<{ draft: GenerationDraft; addedKey: string | null }>(base, jsonInit("PATCH", body));
            setDraft(data.draft);
            if (data.addedKey) setNewKey(data.addedKey);
            setError("");
            return true;
        } catch (caught) {
            setError(errorText(caught));
            return false;
        }
    }

    /** Rewrites one question with the AI; the server checks the new version before it returns. */
    const regenerate = useCallback(async (key: string, reason: RewriteReason, note: string): Promise<RewriteResult> => {
        try {
            const data = await adminApi<{ draft: GenerationDraft; passed: boolean }>(
                `${base}/regenerate`, jsonInit("POST", { key, reason, ...(note.trim() ? { note: note.trim() } : {}) }),
            );
            setDraft(data.draft);
            return { ok: true, passed: data.passed };
        } catch (caught) {
            return { ok: false, message: describeFailure(caught) };
        }
    }, [base]);

    const setEditorOpen = useCallback((key: string, open: boolean) => {
        setOpenEditors((current) => {
            const next = new Set(current);
            if (open) next.add(key); else next.delete(key);
            return next;
        });
    }, []);

    /** Puts a skipped step back into the plan and writes its questions. */
    async function retryStep(stepId: string) {
        try {
            const data = await adminApi<{ draft: GenerationDraft }>(base, jsonInit("PATCH", { op: "retryStep", stepId }));
            setDraft(data.draft);
            await generate(data.draft, stepId);
        } catch (caught) {
            setError(errorText(caught));
        }
    }

    async function approve() {
        if (!draft) return;
        if (!window.confirm(draft.lessonOnly
            ? `Replace the lesson of "${draft.target.microTopic?.title ?? "this micro-topic"}" with this one? Its questions stay as they are.`
            : `Push ${draft.questions.length} questions to the live question bank? Students will start seeing them.`)) return;
        setPhase("approving");
        setError("");
        let data: { questionIds: string[]; microTag: string | null; removed?: number };
        try {
            data = await adminApi(`${base}/approve`, jsonInit("POST", draft.lessonOnly
                ? { replaceLesson: true, replaceOld: false }
                : { replaceLesson, replaceOld: olderQuestionCount > 0 && (replaceOldChoice ?? draft.level === "micro") }));
        } catch (caught) {
            setError(errorText(caught));
            setPhase("idle");
            return;
        }
        // The pool is live from here on; a failed reload must not read as a failed approval.
        const removed = data.removed ? ` ${data.removed} older question(s) were removed.` : "";
        setNotice(`Done. ${data.questionIds.length} questions are now live${data.microTag ? ` under the new micro-topic ${data.microTag}` : ""}.${removed}`);
        try {
            await load();
        } catch {
            setDraft((current) => (current ? { ...current, status: "approved" } : current));
        } finally {
            setPhase("idle");
        }
        onPublished();
    }

    async function discard() {
        if (!window.confirm("Discard this draft? Nothing in it has gone live, and it cannot be reopened.")) return;
        try {
            await adminApi(base, { method: "DELETE" });
            onClose();
        } catch (caught) {
            setError(errorText(caught));
        }
    }

    if (!draft) {
        return (
            <section className="space-y-3 bg-white p-4">
                <Button variant="outline" size="sm" onClick={onClose}><ArrowLeft className="mr-2 h-4 w-4" />Back to AI Studio</Button>
                {error ? (
                    <>
                        <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
                        <Button size="sm" onClick={() => { setError(""); load().catch((caught) => setError(errorText(caught))); }}><RotateCcw className="mr-2 h-4 w-4" />Load again</Button>
                    </>
                ) : <p className="text-sm text-muted-foreground">Loading draft...</p>}
            </section>
        );
    }

    const live = draft.status === "approved";
    const busy = phase !== "idle";
    const labels = stepLabels(draft.steps);
    const pendingSteps = draft.steps.filter((step) => step.status !== "done");
    const failedSteps = draft.steps.filter((step) => step.status === "failed");
    const skippedSteps = draft.steps.filter((step) => step.skipped);
    const checkable = draft.questions.filter((question) => question.verification.status === "pending" && question.questionText.trim() && question.options.every((option) => option.trim()));
    const checked = draft.questions.filter(isChecked).length;
    const disagreements = draft.questions.filter((question) => question.verification.status === "disagrees").length;
    const topicTitles = new Map(draft.target.microTopics.map((topic) => [topic.microTag, topic.microTag === NEW_MICRO_TAG ? `${topic.title} (new)` : topic.title]));
    const conceptIssues = issuesByKey.get("concept") ?? [];
    const draftIssues = issuesByKey.get("draft") ?? [];
    const canApprove = draft.status === "needs_review" && !blocking.length && !busy && !openEditors.size;
    const countFor = (difficulty: Difficulty) => draft.questions.filter((question) => question.difficulty === difficulty).length;

    const ordered = DIFFICULTIES.flatMap((difficulty) => draft.questions
        .filter((question) => question.difficulty === difficulty)
        .map((question, index) => ({ question, number: index + 1 })));
    const visible = ordered.filter(({ question }) =>
        filter === "all" ? true
            : filter === "problems" ? (issuesByKey.get(question.key) ?? []).some((issue) => issue.severity === "error")
                : question.difficulty === filter);
    const withProblems = ordered.filter(({ question }) => (issuesByKey.get(question.key) ?? []).length).length;

    return (
        <div className="space-y-4">
            <section className="space-y-3 bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <Button variant="outline" size="sm" onClick={onClose}><ArrowLeft className="mr-2 h-4 w-4" />Back to AI Studio</Button>
                    {!live ? <Button variant="ghost" size="sm" className="text-destructive" onClick={discard} disabled={busy}><Trash2 className="mr-2 h-4 w-4" />Discard draft</Button> : null}
                </div>
                <div>
                    <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-semibold">{draft.target.microTopic?.title ?? draft.target.subTopic ?? draft.target.chapter.title}</h2>
                        <Badge variant="outline">{LEVEL_LABELS[draft.level]}</Badge>
                        <Badge variant={live ? "default" : "secondary"}>{live ? "Live" : draft.status === "needs_review" ? "Ready for review" : "Generating"}</Badge>
                    </div>
                    <p className="text-sm text-muted-foreground">
                        {draft.curriculum} · Class {draft.target.classLevel} · {draft.target.chapter.title}
                        {draft.target.subTopic ? ` › ${draft.target.subTopic}` : ""}
                        {draft.target.microTopic && draft.level === "micro" ? ` › ${draft.target.microTopic.title}` : ""}
                    </p>
                    {draft.level !== "micro" ? (
                        <p className="mt-1 text-xs text-muted-foreground">Questions are filed under: {draft.target.microTopics.map((topic) => topic.title).join(", ")}</p>
                    ) : null}
                    {draft.target.diagnostic ? (
                        <p className="mt-1 text-xs text-amber-800">
                            Weak-topic practice for Class {draft.target.diagnostic.forClass} students: entry-test topic &ldquo;{draft.target.diagnostic.title}&rdquo;.
                            It covers only what the test&apos;s own questions check, and stays apart from the Class {draft.target.diagnostic.forClass} chapters.
                        </p>
                    ) : null}
                </div>
                {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
                {notice ? <Alert className="border-emerald-300 bg-emerald-50"><AlertDescription>{notice}</AlertDescription></Alert> : null}
                {waiting ? <Alert className="border-amber-300 bg-amber-50"><Loader2 className="h-4 w-4 animate-spin" /><AlertDescription>{waiting}</AlertDescription></Alert> : null}
                {stuck ? (
                    <Alert className="border-amber-300 bg-amber-50">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                                {labels.get(stuck.stepId)} is still marked as running from an earlier request{stuck.startedAt ? ` (started ${elapsed(stuck.startedAt)} ago)` : ""}.
                                {" "}Waiting for it to finish or time out. If that request is gone, reset the step.
                            </span>
                            <Button size="sm" variant="outline" onClick={() => { forceRef.current = stuck.stepId; wakeAll(); }}>
                                <RotateCcw className="mr-2 h-4 w-4" />Reset this step and continue
                            </Button>
                        </AlertDescription>
                    </Alert>
                ) : null}
                {live ? <Alert className="border-emerald-300 bg-emerald-50"><ShieldCheck className="h-4 w-4" /><AlertDescription>This pool is live in the question bank. It can no longer be edited here; use the Questions tab for changes.</AlertDescription></Alert> : null}
            </section>

            {!live && (pendingSteps.length || draft.status === "generating" || skippedSteps.length) ? (
                <section className="space-y-3 bg-white p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <h3 className="font-semibold">Generating</h3>
                            <p className="text-xs text-muted-foreground">
                                {draft.questions.length} of {draft.quota.easy + draft.quota.medium + draft.quota.hard} questions written. Each step is one AI request for a small batch of questions, and up to {PARALLEL_STEPS} run at the same time while finished answers are already being checked. When a reply has a question that breaks a rule, the good questions are kept and only the broken ones are written again. A step that keeps failing is set aside and the others carry on.
                            </p>
                        </div>
                        {phase === "generating"
                            ? <Button variant="outline" onClick={() => { stopRef.current = true; }}><Pause className="mr-2 h-4 w-4" />Pause after the running steps</Button>
                            : <Button onClick={() => generate(draft)} disabled={busy}><Play className="mr-2 h-4 w-4" />{draft.steps.some((step) => step.attempts) ? "Continue generating" : "Start generating"}</Button>}
                    </div>
                    <ol className="grid gap-1 text-sm md:grid-cols-2">
                        {draft.steps.map((step) => (
                            <li key={step.id} className="flex items-start gap-2">
                                {step.skipped ? <SkipForward className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                                    : step.status === "done" ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                                        : step.status === "running" || running[step.id] ? <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-sky-600" />
                                            : step.status === "failed" ? <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                                                : <Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />}
                                <span>
                                    {labels.get(step.id)}
                                    {step.attempts > 1 ? <span className="text-xs text-muted-foreground"> · {step.attempts} attempts</span> : null}
                                    {step.kept && step.status !== "done" ? <span className="text-xs text-emerald-700"> · {step.kept} of {step.count} kept</span> : null}
                                    {running[step.id] ? (
                                        <span className="text-xs text-sky-700"> · {elapsed(running[step.id])}{now - running[step.id] > 120_000 ? " · hard questions can take up to 3 minutes; nothing is stuck while this timer runs" : ""}</span>
                                    ) : null}
                                    {step.error && step.status !== "running" && !running[step.id] ? <span className="block text-xs text-muted-foreground">{step.error}</span> : null}
                                    {step.skipped && phase === "idle" ? (
                                        <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={() => retryStep(step.id)}>
                                            <RotateCcw className="mr-1 h-3 w-3" />Generate again
                                        </Button>
                                    ) : null}
                                </span>
                            </li>
                        ))}
                    </ol>
                    {phase === "idle" ? failedSteps.map((step) => (
                        <div key={step.id} className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
                            <p><strong>{labels.get(step.id)}</strong> did not pass the checks{step.error ? `: ${step.error}` : "."}</p>
                            {step.feedback?.length ? (
                                <ul className="list-disc pl-5 text-xs">{step.feedback.slice(0, 5).map((item) => <li key={item}>{item}</li>)}</ul>
                            ) : null}
                            <div className="flex flex-wrap gap-2">
                                <Button size="sm" onClick={() => generate(draft, step.id)}><RotateCcw className="mr-2 h-4 w-4" />Try this step again</Button>
                                <Button size="sm" variant="outline" onClick={() => edit({ op: "skipStep", stepId: step.id })}><SkipForward className="mr-2 h-4 w-4" />Skip and write these by hand</Button>
                            </div>
                        </div>
                    )) : null}
                </section>
            ) : null}

            <ConceptCard
                concept={draft.concept}
                level={draft.level}
                issues={conceptIssues}
                readOnly={live}
                onSave={(concept) => edit({ op: "concept", concept })}
                onOpenChange={(open) => setEditorOpen("concept", open)}
            />

            {draft.lessonOnly ? (
                <section className="bg-white p-4 text-sm text-muted-foreground">Lesson only: this draft rewrites the lesson (explanation, real-life example, worked example and visual). The micro-topic&apos;s questions stay as they are.</section>
            ) : (<>
            <section className="space-y-3 bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h3 className="font-semibold">Question pool</h3>
                        <p className="text-xs text-muted-foreground">
                            {DIFFICULTIES.map((difficulty) => `${capital(difficulty)} ${countFor(difficulty)}/${draft.quota[difficulty]}`).join(" · ")}
                            {" · "}Answers checked {checked}/{draft.questions.length}
                            {disagreements ? ` · ${disagreements} disagreement(s)` : ""}
                        </p>
                    </div>
                    {!live ? (
                        <Button variant="outline" onClick={check} disabled={busy || !checkable.length}>
                            {phase === "checking" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ShieldCheck className="mr-2 h-4 w-4" />}
                            {phase === "checking" ? "Checking answers..." : `Check answers${checkable.length ? ` (${checkable.length})` : ""}`}
                        </Button>
                    ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {(["all", "easy", "medium", "hard", "problems"] as const).map((value) => (
                        <Button key={value} size="sm" variant={filter === value ? "default" : "outline"} onClick={() => setFilter(value)}>
                            {value === "all" ? `All (${ordered.length})` : value === "problems" ? `With problems (${withProblems})` : `${capital(value)} (${countFor(value)})`}
                        </Button>
                    ))}
                    {withHelp(draft.level) ? (
                        <label className="ml-auto flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={showDetails} onChange={(event) => setShowDetails(event.target.checked)} />
                            Show hints, solutions and reasons
                        </label>
                    ) : <p className="ml-auto text-xs text-muted-foreground">No hints, solutions or reasons: this pool only marks right or wrong.</p>}
                </div>
                {!live ? (
                    <div className="flex flex-wrap gap-2">
                        {DIFFICULTIES.map((difficulty) => (
                            <Button key={difficulty} size="sm" variant="outline" disabled={busy} onClick={() => edit({ op: "add", difficulty })}>
                                <Plus className="mr-1 h-4 w-4" />Add {difficulty} question
                            </Button>
                        ))}
                    </div>
                ) : null}
            </section>

            <div className="space-y-3">
                {visible.map(({ question, number }) => (
                    <QuestionCard
                        key={question.key}
                        question={question}
                        number={number}
                        topicTitles={topicTitles}
                        issues={issuesByKey.get(question.key) ?? []}
                        readOnly={live}
                        busy={busy}
                        showDetails={showDetails && withHelp(draft.level)}
                        help={withHelp(draft.level)}
                        startEditing={question.key === newKey}
                        onEdit={edit}
                        onRegenerate={regenerate}
                        onOpenChange={setEditorOpen}
                    />
                ))}
                {!visible.length ? <p className="bg-white p-4 text-sm text-muted-foreground">No questions to show.</p> : null}
            </div>
            </>)}

            {!live ? (
                <section className="sticky bottom-0 z-20 rounded-lg border-2 border-emerald-500 bg-white p-4 shadow-lg">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="space-y-1 text-sm">
                            <p className="font-semibold">Final check before going live</p>
                            {draft.lessonOnly ? (
                                // A lesson-only draft has no questions to count or check; its worked example is what was checked.
                                <p className="flex items-center gap-1.5">
                                    {draft.concept?.workedExample?.check?.status === "agrees" ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <AlertTriangle className="h-4 w-4 text-amber-600" />}
                                    Worked example: {draft.concept?.workedExample?.check?.status === "agrees" ? "the AI check agrees" : draft.concept?.workedExample?.check?.status === "error" ? "the AI check could not run" : draft.concept?.workedExample ? "edited by you, read it once more" : "none yet"}
                                </p>
                            ) : (
                                <>
                                    <p className="flex items-center gap-1.5">
                                        {draftIssues.length ? <AlertTriangle className="h-4 w-4 text-amber-600" /> : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                                        Counts: {DIFFICULTIES.map((difficulty) => `${capital(difficulty)} ${countFor(difficulty)}/${draft.quota[difficulty]}`).join(" · ")}
                                    </p>
                                    <p className="flex items-center gap-1.5">
                                        {checked === draft.questions.length && draft.questions.length ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <AlertTriangle className="h-4 w-4 text-amber-600" />}
                                        Answers checked: {checked}/{draft.questions.length}
                                    </p>
                                </>
                            )}
                            <p className="flex items-center gap-1.5">
                                {blocking.length ? <AlertTriangle className="h-4 w-4 text-amber-600" /> : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                                {blocking.length ? `${blocking.length} problem(s) left to fix` : "No problems left"}
                            </p>
                            {draft.lessonOnly ? (
                                <p className="text-muted-foreground">Approving replaces the lesson of &ldquo;{draft.target.microTopic?.title}&rdquo; with this one. No question is added or removed.</p>
                            ) : null}
                            {draft.level === "micro" && draft.target.microTopic?.microTag && !draft.lessonOnly ? (
                                <label className="flex items-center gap-2">
                                    <input type="checkbox" checked={replaceLesson} onChange={(event) => setReplaceLesson(event.target.checked)} />
                                    Also use this explanation as the lesson for &ldquo;{draft.target.microTopic.title}&rdquo; (replaces its current lesson text)
                                </label>
                            ) : null}
                            {draft.level === "micro" && !draft.target.microTopic?.microTag ? (
                                <p className="text-muted-foreground">A new micro-topic &ldquo;{draft.target.microTopic?.title}&rdquo; will be created in &ldquo;{draft.target.chapter.title}&rdquo;, with this explanation as its lesson.</p>
                            ) : null}
                            {draft.level === "sub" ? (
                                <p className="text-muted-foreground">The chosen micro-topics will be grouped under the sub-topic &ldquo;{draft.target.subTopic}&rdquo;.</p>
                            ) : null}
                            {olderQuestionCount > 0 && !draft.lessonOnly ? (
                                <label className="flex items-center gap-2">
                                    <input type="checkbox" checked={replaceOldChoice ?? draft.level === "micro"} onChange={(event) => setReplaceOldChoice(event.target.checked)} />
                                    Replace the {olderQuestionCount} older practice question(s) of {draft.target.microTopics.length === 1 ? `“${draft.target.microTopics[0].title}”` : "these micro-topics"}, so students see only this new pool (diagnostic tests are never touched)
                                </label>
                            ) : null}
                            {draft.status === "generating" ? <p className="text-muted-foreground">Finish every generation step first.</p> : null}
                            {openEditors.size ? <p className="text-amber-700">Save or cancel the open edits first.</p> : null}
                        </div>
                        <Button size="lg" className="bg-emerald-600 text-white hover:bg-emerald-700" disabled={!canApprove} onClick={approve}>
                            {phase === "approving" ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : <Rocket className="mr-2 h-5 w-5" />}
                            Approve &amp; Push to Live Database
                        </Button>
                    </div>
                </section>
            ) : null}
        </div>
    );
}

const EMPTY_CONCEPT: DraftConcept = { title: "", example: { english: "", romanUrdu: "" }, explanation: { english: "", romanUrdu: "" } };
const EMPTY_TEXT: LocalizedText = { english: "", romanUrdu: "" };

/** The worked example as fields; an edited example is the admin's own and loses the automatic check. */
function WorkedExampleEditor({ value, onChange }: { value: WorkedExample | null; onChange: (value: WorkedExample | null) => void }) {
    if (!value) {
        return <Button type="button" size="sm" variant="outline" onClick={() => onChange({ problem: EMPTY_TEXT, steps: [{ text: EMPTY_TEXT, why: EMPTY_TEXT }, { text: EMPTY_TEXT, why: EMPTY_TEXT }], finalAnswer: EMPTY_TEXT })}><Plus className="mr-1 h-4 w-4" />Add a worked example</Button>;
    }
    const change = (next: Partial<WorkedExample>) => onChange({ ...value, ...next, check: undefined });
    const setStep = (index: number, step: WorkedExample["steps"][number]) => change({ steps: value.steps.map((item, position) => (position === index ? step : item)) });
    return (
        <div className="space-y-3 rounded-md border border-indigo-200 p-3">
            <p className="text-sm font-semibold">Worked example</p>
            <PairEditor label="Problem" value={value.problem} rows={2} onChange={(problem) => change({ problem })} />
            {value.steps.map((step, index) => (
                <div key={index} className="space-y-2 rounded-md bg-slate-50 p-2">
                    <PairEditor label={`Step ${index + 1}`} value={step.text} rows={2} onChange={(text) => setStep(index, { ...step, text })} />
                    <PairEditor label={`Why step ${index + 1}`} value={step.why} rows={2} onChange={(why) => setStep(index, { ...step, why })} />
                    {value.steps.length > 2 ? <Button type="button" size="sm" variant="ghost" onClick={() => change({ steps: value.steps.filter((_, position) => position !== index) })}><Trash2 className="mr-1 h-4 w-4" />Remove step {index + 1}</Button> : null}
                </div>
            ))}
            {value.steps.length < 6 ? <Button type="button" size="sm" variant="outline" onClick={() => change({ steps: [...value.steps, { text: EMPTY_TEXT, why: EMPTY_TEXT }] })}><Plus className="mr-1 h-4 w-4" />Add a step</Button> : null}
            <PairEditor label="Final answer" value={value.finalAnswer} rows={1} onChange={(finalAnswer) => change({ finalAnswer })} />
        </div>
    );
}

/** The lesson picture: on or off, its caption, and its drawing data, checked as it is typed. */
function VisualEditor({ value, onChange }: { value: LessonVisual | null; onChange: (value: LessonVisual | null) => void }) {
    const [raw, setRaw] = useState(() => (value?.spec ? JSON.stringify(value.spec, null, 2) : ""));
    const [problem, setProblem] = useState("");
    const on = Boolean(value?.required);
    function changeRaw(next: string) {
        setRaw(next);
        try {
            const { type, ...data } = JSON.parse(next) as { type?: string };
            const parsed = parseVisualSpec(String(type ?? ""), data);
            if ("error" in parsed) { setProblem(parsed.error); return; }
            setProblem("");
            onChange({ required: true, caption: value?.caption ?? EMPTY_TEXT, spec: parsed.spec });
        } catch {
            setProblem("this is not valid JSON yet");
        }
    }
    return (
        <div className="space-y-2 rounded-md border p-3">
            <label className="flex items-center gap-2 text-sm font-semibold">
                <input type="checkbox" checked={on} onChange={(event) => onChange(event.target.checked ? { required: true, caption: value?.caption ?? EMPTY_TEXT, spec: value?.spec ?? null } : { required: false, caption: EMPTY_TEXT, spec: null })} />
                Show a visual with this lesson
            </label>
            {on ? (
                <>
                    <PairEditor label="Caption" value={value?.caption ?? EMPTY_TEXT} rows={1} onChange={(caption) => onChange({ required: true, caption, spec: value?.spec ?? null })} />
                    <TextArea label="Drawing data (JSON, with its type)" value={raw} rows={6} onChange={changeRaw} />
                    {problem ? <p className="text-xs text-red-700">Not used until fixed: {problem}.</p> : null}
                    <LessonVisualView visual={value} language="english" />
                </>
            ) : <p className="text-xs text-muted-foreground">No picture: the lesson shows text only.</p>}
        </div>
    );
}

function ConceptCard({ concept, level, issues, readOnly, onSave, onOpenChange }: {
    concept: DraftConcept | null;
    level: GenerationDraft["level"];
    issues: DraftIssue[];
    readOnly: boolean;
    onSave: (concept: DraftConcept) => Promise<boolean>;
    onOpenChange: (open: boolean) => void;
}) {
    const [editing, setEditing] = useState(false);
    const [form, setForm] = useState<DraftConcept>(concept ?? EMPTY_CONCEPT);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!editing) setForm(concept ?? EMPTY_CONCEPT);
    }, [concept, editing]);

    const open = (value: boolean) => {
        setEditing(value);
        onOpenChange(value);
    };

    async function save() {
        setSaving(true);
        const saved = await onSave(form);
        setSaving(false);
        if (saved) open(false);
    }

    return (
        <section className="space-y-3 bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h3 className="font-semibold">{withHelp(level) ? "Concept explanation" : "Pool boundary"}</h3>
                    <p className="text-xs text-muted-foreground">
                        {withHelp(level) ? "Shown to students as the lesson for this micro-topic." : "Students get no lesson, hint or solution for this pool: its questions only mark right or wrong. The boundary keeps every question inside the topic."}
                    </p>
                </div>
                {!readOnly && !editing ? <Button size="sm" variant="outline" onClick={() => open(true)}><Pencil className="mr-2 h-4 w-4" />{concept ? "Edit" : "Write it"}</Button> : null}
            </div>
            {editing ? (
                <div className="space-y-3">
                    <TextField label="Title" value={form.title} onChange={(title) => setForm({ ...form, title })} />
                    {withHelp(level) ? (
                        <>
                            <PairEditor label="Explanation" value={form.explanation} rows={5} onChange={(explanation) => setForm({ ...form, explanation })} />
                            <PairEditor label="Real-life local example" value={form.example} rows={3} onChange={(example) => setForm({ ...form, example })} />
                            <WorkedExampleEditor value={form.workedExample ?? null} onChange={(workedExample) => setForm({ ...form, workedExample })} />
                            <VisualEditor value={form.visual ?? null} onChange={(visual) => setForm({ ...form, visual })} />
                        </>
                    ) : null}
                    <div className="flex gap-2">
                        <Button onClick={save} disabled={saving}>{saving ? "Saving..." : "Save explanation"}</Button>
                        <Button variant="outline" onClick={() => open(false)}>Cancel</Button>
                    </div>
                </div>
            ) : concept ? (
                <div className="space-y-3">
                    <p className="text-base font-semibold">{concept.title}</p>
                    {withHelp(level) ? (
                        <>
                            <PairView label="Explanation" text={concept.explanation} />
                            <PairView label="Local example" text={concept.example} />
                            {concept.workedExample ? (
                                <div className="space-y-2">
                                    <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                        Worked example
                                        {concept.workedExample.check?.status === "agrees" ? <Badge className="bg-emerald-600">AI check agrees</Badge> : concept.workedExample.check?.status === "error" ? <Badge className="bg-amber-500">Not checked</Badge> : <Badge variant="outline">Edited by you</Badge>}
                                    </p>
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <WorkedExampleCard example={concept.workedExample} language="english" />
                                        <WorkedExampleCard example={concept.workedExample} language="roman-urdu" />
                                    </div>
                                </div>
                            ) : null}
                            {concept.visual ? (concept.visual.required ? (
                                <div className="space-y-2">
                                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Visual · {concept.visual.spec?.type.replace(/_/g, " ")}</p>
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <LessonVisualView visual={concept.visual} language="english" />
                                        <LessonVisualView visual={concept.visual} language="roman-urdu" />
                                    </div>
                                </div>
                            ) : <p className="text-sm text-muted-foreground">Visual: none. The AI decided a picture would not help this micro-topic.</p>) : null}
                        </>
                    ) : null}
                    {concept.scope ? (
                        <div className="grid gap-3 rounded-md border bg-slate-50 p-3 text-sm md:grid-cols-2">
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">Questions may test only</p>
                                <ul className="list-disc pl-5">{concept.scope.covers.map((item) => <li key={item}>{item}</li>)}</ul>
                            </div>
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wide text-rose-700">Out of scope</p>
                                <ul className="list-disc pl-5">{concept.scope.excludes.map((item) => <li key={item}>{item}</li>)}</ul>
                            </div>
                        </div>
                    ) : null}
                </div>
            ) : <p className="text-sm text-muted-foreground">Not written yet.</p>}
            <IssueList issues={issues} />
        </section>
    );
}

function VerificationBadge({ question }: { question: DraftQuestion }) {
    const { status, aiAnswer } = question.verification;
    if (status === "agrees") return <Badge className="bg-emerald-600">AI check agrees</Badge>;
    if (status === "confirmed") return <Badge className="bg-sky-600">Checked by you</Badge>;
    if (status === "disagrees") return <Badge variant="destructive">{aiAnswer ? `AI check chose ${aiAnswer}` : "AI check: no option is right"}</Badge>;
    if (status === "error") return <Badge className="bg-amber-500">Check failed</Badge>;
    return <Badge variant="outline">Not checked yet</Badge>;
}

function QuestionCard({ question, number, topicTitles, issues, readOnly, busy, showDetails, help, startEditing, onEdit, onRegenerate, onOpenChange }: {
    question: DraftQuestion;
    number: number;
    topicTitles: Map<string, string>;
    issues: DraftIssue[];
    readOnly: boolean;
    /** Generation or checking is running for the whole draft. */
    busy: boolean;
    showDetails: boolean;
    /** Whether this pool's questions carry a hint, solution and reasons (micro-topic pools only). */
    help: boolean;
    startEditing: boolean;
    onEdit: (body: Record<string, unknown>) => Promise<boolean>;
    onRegenerate: (key: string, reason: RewriteReason, note: string) => Promise<RewriteResult>;
    onOpenChange: (key: string, open: boolean) => void;
}) {
    const [editing, setEditing] = useState(false);
    const [form, setForm] = useState<DraftQuestion>(question);
    const [saving, setSaving] = useState(false);
    const [rewriteOpen, setRewriteOpen] = useState(false);
    const [rewriteReason, setRewriteReason] = useState<RewriteReason>("flawed");
    const [rewriteNote, setRewriteNote] = useState("");
    const [rewriting, setRewriting] = useState(false);
    const [rewriteMessage, setRewriteMessage] = useState<{ good: boolean; text: string } | null>(null);
    const radioName = useId();

    const open = useCallback((value: boolean) => {
        setEditing(value);
        onOpenChange(question.key, value);
    }, [onOpenChange, question.key]);

    useEffect(() => {
        if (startEditing) open(true);
    }, [startEditing, open]);

    useEffect(() => {
        if (!editing) setForm(question);
    }, [question, editing]);

    async function run(body: Record<string, unknown>) {
        setSaving(true);
        const done = await onEdit(body);
        setSaving(false);
        return done;
    }

    async function save() {
        const wrongReasons: DraftQuestion["wrongReasons"] = {};
        for (const letter of OPTION_LETTERS) {
            if (letter === form.correctOption) continue;
            wrongReasons[letter] = form.wrongReasons[letter] ?? { english: "", romanUrdu: "", misconceptionTag: "arithmetic-slip" };
        }
        const { key, difficulty, microTag, questionText, options, correctOption, hint, solution } = form;
        if (await run({ op: "question", question: { key, difficulty, microTag, questionText, options, correctOption, hint, solution, wrongReasons } })) open(false);
    }

    async function regenerate(reason: RewriteReason) {
        setRewriting(true);
        setRewriteMessage(null);
        const result = await onRegenerate(question.key, reason, rewriteNote);
        setRewriting(false);
        if (!result.ok) {
            setRewriteMessage({ good: false, text: result.message });
            return;
        }
        setRewriteOpen(false);
        setRewriteNote("");
        setRewriteMessage(result.passed
            ? { good: true, text: "Regenerated. The AI check solved the new version and agrees with its answer." }
            : { good: false, text: "Regenerated, but the AI check still has doubts about the new version. Read it below, then regenerate again or fix it by hand." });
    }

    const setReason = (letter: OptionLetter, patch: Partial<{ english: string; romanUrdu: string; misconceptionTag: MisconceptionTag }>) =>
        setForm((current) => ({
            ...current,
            wrongReasons: {
                ...current.wrongReasons,
                [letter]: { english: "", romanUrdu: "", misconceptionTag: "arithmetic-slip" as MisconceptionTag, ...current.wrongReasons[letter], ...patch },
            },
        }));

    const errors = issues.filter((issue) => issue.severity === "error");
    const { verification } = question;

    return (
        <article className={`space-y-3 rounded-lg border bg-white p-4 ${errors.length ? "border-amber-300" : ""}`}>
            <header className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{capital(question.difficulty)} #{number}</span>
                    {topicTitles.size > 1 ? <Badge variant="outline">{topicTitles.get(question.microTag) ?? "No micro-topic"}</Badge> : null}
                    <VerificationBadge question={question} />
                    {question.skill ? <Badge variant="outline" className="font-normal">Tests: {question.skill}</Badge> : null}
                    {question.origin === "manual" ? <Badge variant="secondary">Written by hand</Badge> : null}
                </div>
                {!readOnly && !editing ? (
                    <div className="flex gap-1">
                        <Button size="sm" variant="ghost" disabled={busy || rewriting} onClick={() => { setRewriteOpen((value) => !value); setRewriteMessage(null); }}>
                            <RefreshCw className={`mr-1 h-4 w-4 ${rewriting ? "animate-spin" : ""}`} />Regenerate
                        </Button>
                        <Button size="sm" variant="ghost" disabled={rewriting} onClick={() => open(true)}><Pencil className="mr-1 h-4 w-4" />Edit</Button>
                        <Button size="sm" variant="ghost" className="text-destructive" disabled={saving}
                            onClick={() => window.confirm("Remove this question from the draft?") && run({ op: "remove", key: question.key })}>
                            <Trash2 className="mr-1 h-4 w-4" />Remove
                        </Button>
                    </div>
                ) : null}
            </header>

            {!readOnly && !editing && (rewriteOpen || rewriting) ? (
                <div className="space-y-3 rounded-md border border-sky-300 bg-sky-50 p-3 text-sm">
                    {rewriting ? (
                        <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />Writing a new version and checking its answer. This takes about 30 to 90 seconds.</p>
                    ) : (
                        <>
                            <p className="font-medium">What is wrong with this question? The AI writes a corrected one for the same micro-topic and difficulty.</p>
                            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Reason">
                                {REWRITE_REASON_KEYS.map((reason) => (
                                    <Button key={reason} size="sm" role="radio" aria-checked={rewriteReason === reason}
                                        variant={rewriteReason === reason ? "default" : "outline"} onClick={() => setRewriteReason(reason)}>
                                        {REWRITE_REASONS[reason].label}
                                    </Button>
                                ))}
                            </div>
                            <Input aria-label="Note for the AI" placeholder="Optional note for the AI, e.g. the answer should be 12" maxLength={300}
                                value={rewriteNote} onChange={(event) => setRewriteNote(event.target.value)} />
                            <div className="flex gap-2">
                                <Button size="sm" onClick={() => regenerate(rewriteReason)}><RefreshCw className="mr-1 h-4 w-4" />Regenerate now</Button>
                                <Button size="sm" variant="outline" onClick={() => setRewriteOpen(false)}>Cancel</Button>
                            </div>
                        </>
                    )}
                </div>
            ) : null}
            {rewriteMessage && !rewriting ? (
                <p className={`rounded-md border p-2 text-sm ${rewriteMessage.good ? "border-emerald-300 bg-emerald-50 text-emerald-800" : "border-amber-300 bg-amber-50 text-amber-900"}`}>
                    {rewriteMessage.text}
                </p>
            ) : null}

            {editing ? (
                <div className="space-y-4">
                    <TextArea label="Question" value={form.questionText} rows={3} onChange={(questionText) => setForm({ ...form, questionText })} />
                    <div className="grid gap-2 md:grid-cols-2">
                        {OPTION_LETTERS.map((letter, index) => (
                            <div key={letter} className={`space-y-1 rounded-md border p-2 ${form.correctOption === letter ? "border-emerald-400 bg-emerald-50/60" : ""}`}>
                                <div className="flex items-center justify-between text-sm">
                                    <span className="font-semibold">Option {letter}</span>
                                    <label className="flex items-center gap-1.5 text-xs">
                                        <input type="radio" name={radioName} checked={form.correctOption === letter} onChange={() => setForm({ ...form, correctOption: letter })} />
                                        Correct answer
                                    </label>
                                </div>
                                <Input aria-label={`Option ${letter}`} value={form.options[index] ?? ""}
                                    onChange={(event) => setForm({ ...form, options: form.options.map((option, position) => (position === index ? event.target.value : option)) })} />
                            </div>
                        ))}
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                        <NativeSelect label="Difficulty" value={form.difficulty}
                            options={DIFFICULTIES.map((difficulty) => [difficulty, capital(difficulty)])}
                            onChange={(difficulty) => setForm({ ...form, difficulty: difficulty as Difficulty })} />
                        {topicTitles.size > 1 ? (
                            <NativeSelect label="Micro-topic" value={form.microTag}
                                options={[...topicTitles.entries()]}
                                onChange={(microTag) => setForm({ ...form, microTag })} />
                        ) : null}
                    </div>
                    {help ? (
                        <>
                    <PairEditor label="Hint" value={form.hint} rows={2} onChange={(hint) => setForm({ ...form, hint })} />
                    <PairEditor label="Step-by-step solution" value={form.solution} rows={5} onChange={(solution) => setForm({ ...form, solution })} />
                    <div className="grid gap-3 lg:grid-cols-3">
                        {OPTION_LETTERS.filter((letter) => letter !== form.correctOption).map((letter) => {
                            const reason = form.wrongReasons[letter];
                            return (
                                <div key={letter} className="space-y-2 rounded-md border border-rose-200 bg-rose-50/40 p-2">
                                    <p className="text-sm font-semibold">Why option {letter} is wrong{form.options[OPTION_LETTERS.indexOf(letter)] ? `: ${form.options[OPTION_LETTERS.indexOf(letter)]}` : ""}</p>
                                    <TextArea label="English" value={reason?.english ?? ""} rows={2} onChange={(english) => setReason(letter, { english })} />
                                    <TextArea label="Roman Urdu" value={reason?.romanUrdu ?? ""} rows={2} onChange={(romanUrdu) => setReason(letter, { romanUrdu })} />
                                    <NativeSelect label="Misconception" value={reason?.misconceptionTag ?? "arithmetic-slip"}
                                        options={MISCONCEPTION_TAGS.map((tag) => [tag, MISCONCEPTIONS[tag].label.english])}
                                        onChange={(tag) => setReason(letter, { misconceptionTag: tag as MisconceptionTag })} />
                                </div>
                            );
                        })}
                    </div>
                        </>
                    ) : null}
                    <p className="text-xs text-muted-foreground">Changing the question, the options or the correct answer sends it for a new answer check.</p>
                    <div className="flex gap-2">
                        <Button onClick={save} disabled={saving}>{saving ? "Saving..." : "Save question"}</Button>
                        <Button variant="outline" onClick={() => { setForm(question); open(false); }}>Cancel</Button>
                    </div>
                </div>
            ) : (
                <>
                    <p className="whitespace-pre-line font-medium">{question.questionText || <em className="text-muted-foreground">No question text yet.</em>}</p>
                    <ol className="grid gap-2 sm:grid-cols-2">
                        {OPTION_LETTERS.map((letter, index) => (
                            <li key={letter} className={`rounded-md border px-3 py-2 text-sm ${question.correctOption === letter ? "border-emerald-500 bg-emerald-50 font-medium" : ""}`}>
                                <span className="font-semibold">{letter}.</span> {question.options[index] || <em className="text-muted-foreground">empty</em>}
                                {question.correctOption === letter ? <span className="ml-2 text-xs text-emerald-700">Correct</span> : null}
                            </li>
                        ))}
                    </ol>
                    {showDetails ? (
                        <div className="space-y-3 border-t pt-3">
                            <PairView label="Hint" text={question.hint} />
                            <PairView label="Step-by-step solution" text={question.solution} />
                            {OPTION_LETTERS.filter((letter) => letter !== question.correctOption).map((letter) => {
                                const reason = question.wrongReasons[letter];
                                return (
                                    <PairView key={letter}
                                        label={`Why ${letter} is wrong${reason ? ` · ${MISCONCEPTIONS[reason.misconceptionTag]?.label.english ?? reason.misconceptionTag}` : ""}`}
                                        text={{ english: reason?.english ?? "", romanUrdu: reason?.romanUrdu ?? "" }} />
                                );
                            })}
                        </div>
                    ) : null}
                </>
            )}

            {!editing && (verification.status === "disagrees" || verification.status === "error") ? (
                <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
                    {verification.status === "disagrees" ? (
                        <p>
                            {verification.aiAnswer
                                ? <>An independent AI solve chose <strong>{verification.aiAnswer}</strong>, but <strong>{question.correctOption}</strong> is marked correct.</>
                                : <>An independent AI solve found <strong>no option</strong> that equals the right answer, or two options that are the same.</>}
                            {" "}Work it out yourself.
                            {verification.note ? <span className="block text-xs text-muted-foreground">Its working: {verification.note}</span> : null}
                        </p>
                    ) : <p>The answer check failed: {verification.note ?? "no reply"}.</p>}
                    {!readOnly ? (
                        <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="outline" disabled={saving} onClick={() => run({ op: "confirm", key: question.key })}>
                                <CheckCircle2 className="mr-1 h-4 w-4" />I checked: {question.correctOption} is correct
                            </Button>
                            <Button size="sm" variant="outline" disabled={saving} onClick={() => run({ op: "recheck", key: question.key })}>
                                <RotateCcw className="mr-1 h-4 w-4" />Check again
                            </Button>
                            <Button size="sm" variant="outline" disabled={saving || rewriting || busy} onClick={() => regenerate("wrong")}>
                                <RefreshCw className="mr-1 h-4 w-4" />Regenerate it
                            </Button>
                        </div>
                    ) : null}
                </div>
            ) : null}
            {!editing && verification.onTopic === false && verification.status !== "confirmed" && verification.status !== "pending" ? (
                <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
                    <p>
                        The checker says this question goes outside its micro-topic.
                        {verification.topicNote ? <span className="block text-xs text-muted-foreground">Why: {verification.topicNote}</span> : null}
                    </p>
                    {!readOnly ? (
                        <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="outline" disabled={saving} onClick={() => run({ op: "confirm", key: question.key })}>
                                <CheckCircle2 className="mr-1 h-4 w-4" />Keep it: it is on topic
                            </Button>
                            <Button size="sm" variant="outline" disabled={saving || rewriting || busy} onClick={() => regenerate("off_topic")}>
                                <RefreshCw className="mr-1 h-4 w-4" />Regenerate it
                            </Button>
                            <Button size="sm" variant="outline" className="text-destructive" disabled={saving}
                                onClick={() => window.confirm("Remove this question from the draft?") && run({ op: "remove", key: question.key })}>
                                <Trash2 className="mr-1 h-4 w-4" />Remove it
                            </Button>
                        </div>
                    ) : null}
                </div>
            ) : null}
            {!editing && !readOnly && verification.status === "pending" && question.origin === "manual" && question.questionText.trim() ? (
                <Button size="sm" variant="outline" disabled={saving} onClick={() => run({ op: "confirm", key: question.key })}>
                    <CheckCircle2 className="mr-1 h-4 w-4" />I checked: {question.correctOption} is correct
                </Button>
            ) : null}
            <IssueList issues={issues} />
        </article>
    );
}

function IssueList({ issues }: { issues: DraftIssue[] }) {
    if (!issues.length) return null;
    return (
        <ul className="space-y-1 text-sm">
            {issues.map((issue) => (
                <li key={issue.message} className={`flex items-start gap-1.5 ${issue.severity === "error" ? "text-amber-800" : "text-muted-foreground"}`}>
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{issue.message}
                </li>
            ))}
        </ul>
    );
}

function PairView({ label, text }: { label: string; text: LocalizedText }) {
    return (
        <div className="grid gap-2 md:grid-cols-2">
            <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label} · English</p>
                <p className="whitespace-pre-line text-sm">{text.english || <em className="text-muted-foreground">missing</em>}</p>
            </div>
            <div lang="ur-Latn" className="rounded-md bg-slate-50 p-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label} · Roman Urdu</p>
                <p className="whitespace-pre-line text-sm">{text.romanUrdu || <em className="text-muted-foreground">missing</em>}</p>
            </div>
        </div>
    );
}

function PairEditor({ label, value, rows, onChange }: { label: string; value: LocalizedText; rows: number; onChange: (value: LocalizedText) => void }) {
    return (
        <div className="grid gap-3 md:grid-cols-2">
            <TextArea label={`${label} (English)`} value={value.english} rows={rows} onChange={(english) => onChange({ ...value, english })} />
            <TextArea label={`${label} (Roman Urdu)`} value={value.romanUrdu} rows={rows} onChange={(romanUrdu) => onChange({ ...value, romanUrdu })} />
        </div>
    );
}

function TextField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
    const id = useId();
    return <div className="space-y-1"><Label htmlFor={id}>{label}</Label><Input id={id} value={value} onChange={(event) => onChange(event.target.value)} /></div>;
}

function TextArea({ label, value, rows, onChange }: { label: string; value: string; rows: number; onChange: (value: string) => void }) {
    const id = useId();
    return (
        <div className="space-y-1">
            <Label htmlFor={id}>{label}</Label>
            <textarea
                id={id}
                rows={rows}
                className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                value={value}
                onChange={(event) => onChange(event.target.value)}
            />
        </div>
    );
}

export function NativeSelect({ label, value, options, onChange }: { label: string; value: string; options: Array<[string, string]> | string[][]; onChange: (value: string) => void }) {
    const id = useId();
    return (
        <div className="space-y-1">
            <Label htmlFor={id}>{label}</Label>
            <select id={id} value={value} onChange={(event) => onChange(event.target.value)}
                className="h-9 w-full rounded-md border border-input bg-white px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                {options.map(([optionValue, title]) => <option key={optionValue} value={optionValue}>{title}</option>)}
            </select>
        </div>
    );
}
