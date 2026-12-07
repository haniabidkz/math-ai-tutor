"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Bot, Eraser, FolderOpen, Loader2, PlugZap, Sparkles, Trash2 } from "lucide-react";
import { AiDraftReview, NativeSelect } from "@/components/admin/ai-draft-review";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { adminApi, jsonInit } from "@/lib/admin-api";
import { topicsForClass } from "@/lib/concept-autofill";
import type { AiStatus } from "@/lib/ai-studio/ai";
import { LEVEL_LABELS, quotaFor, quotaTotal } from "@/lib/ai-studio/quotas";
import { buildTarget, chapterConcepts, targetKey, type TargetInput } from "@/lib/ai-studio/target";
import { getDiagnosticBlueprint } from "@/lib/diagnostic-blueprint";
import { CURRICULUM_NAME, type DraftStatus, type GenerationLevel } from "@/lib/ai-studio/types";
import type { AssessmentConfig, MicroConcept, StudentClassLevel } from "@/types/curriculum";

const NEW = "__new__";
/** Chosen as the "main topic" to write a revision pool for a topic of the class's entry test. */
const ENTRY_TEST = "__entry_test__";

interface DraftSummary {
    id: string;
    status: DraftStatus;
    level: GenerationLevel;
    classLevel: number;
    chapter: string;
    subTopic: string | null;
    microTopic: string | null;
    questionCount: number;
    total: number;
    createdByEmail: string;
    createdAt: number | null;
    targetKey: string;
    /** Approved pools: questions pushed live, and how many of them are still in the bank. */
    publishedCount?: number;
    liveCount?: number | null;
}

const isUnfinished = (draft: DraftSummary) => draft.status === "generating" || draft.status === "needs_review";

/** An approved pool is live only while its questions are still in the bank students practise from. */
function liveBadge(draft: DraftSummary) {
    const live = draft.liveCount ?? 0;
    const published = draft.publishedCount || draft.questionCount;
    if (live === 0) return <Badge variant="destructive" title="Its questions were deleted from the question bank, so students do not see them.">Not in the bank (0 live)</Badge>;
    if (live < published) return <Badge title="Some of its questions were deleted from the question bank.">Live · {live} of {published} questions</Badge>;
    return <Badge className="bg-emerald-600" title="Students practise these questions in their lessons.">Live · students see {live} questions</Badge>;
}

const STATUS_LABELS: Record<DraftStatus, string> = {
    generating: "Generating",
    needs_review: "Ready for review",
    approved: "Live",
    discarded: "Discarded",
};

export function AiStudio({ concepts, config, onPublished }: {
    concepts: MicroConcept[];
    config: AssessmentConfig | null;
    onPublished: () => void;
}) {
    const [status, setStatus] = useState<AiStatus | null>(null);
    const [testing, setTesting] = useState(false);
    const [drafts, setDrafts] = useState<DraftSummary[]>([]);
    const [open, setOpen] = useState<{ id: string; autoRun: boolean } | null>(null);
    const [error, setError] = useState("");
    const [creating, setCreating] = useState(false);

    const [level, setLevel] = useState<GenerationLevel>("micro");
    const [classLevel, setClassLevel] = useState<StudentClassLevel>(6);
    const [chapterId, setChapterId] = useState("");
    const [newChapter, setNewChapter] = useState("");
    const [subTopic, setSubTopic] = useState("");
    const [microTag, setMicroTag] = useState("");
    const [newMicro, setNewMicro] = useState("");
    /** For an existing micro-topic: write a new lesson (explanation, worked example, visual) and no questions. */
    const [lessonOnly, setLessonOnly] = useState(false);
    /** The entry-test topic chosen, when the "main topic" is the class's entry test. */
    const [diagnosticTag, setDiagnosticTag] = useState("");
    const [microTags, setMicroTags] = useState<string[]>([]);
    const subTopicListId = useId();

    const loadDrafts = useCallback(async () => {
        try {
            setDrafts((await adminApi<{ drafts: DraftSummary[] }>("/api/admin/ai-studio/drafts")).drafts);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Drafts could not be loaded");
        }
    }, []);

    const checkStatus = useCallback(async (probe: boolean) => {
        setTesting(true);
        try {
            const data = await adminApi<{ status: AiStatus }>("/api/admin/ai-studio/status", { method: probe ? "POST" : "GET" });
            setStatus(data.status);
        } catch (caught) {
            setStatus({
                configured: false, valid: false, canGenerate: false,
                generationProvider: null, verificationProvider: null, generationModel: null, verificationModel: null,
                message: caught instanceof Error ? caught.message : "Could not reach the server",
            });
        } finally {
            setTesting(false);
        }
    }, []);

    // A real test request, so the screen names the services that will actually answer.
    useEffect(() => {
        void checkStatus(true);
        void loadDrafts();
    }, [checkStatus, loadDrafts]);

    // Foundation concepts are only tested by the diagnostic, so no pools are written for them.
    const liveConcepts = useMemo(() => concepts.filter((concept) => concept.status !== "archived" && !concept.foundationOnly), [concepts]);
    const topics = useMemo(() => topicsForClass(liveConcepts, classLevel), [liveConcepts, classLevel]);
    const inChapter = useMemo(() => (chapterId && chapterId !== NEW ? chapterConcepts(liveConcepts, classLevel, chapterId) : []), [liveConcepts, classLevel, chapterId]);
    const knownSubTopics = [...new Set(inChapter.map((concept) => concept.subTopic?.english).filter((value): value is string => Boolean(value)))];
    const quota = quotaFor(level, config);

    // The entry test of a class checks five topics of the class before it. Each can get a small
    // revision pool, kept apart from the class's chapters, for students who were weak in it.
    const forTest = level === "micro" && chapterId === ENTRY_TEST;
    const testTopics = useMemo(() => getDiagnosticBlueprint(classLevel).map((topic) => ({
        ...topic,
        concept: concepts.find((concept) => concept.microTag === topic.microTag && concept.foundationOnly && concept.status !== "archived"),
    })), [concepts, classLevel]);
    const input: TargetInput = forTest
        ? { level, classLevel, chapter: { topicId: null, title: "" }, diagnosticTag }
        : {
            level,
            classLevel,
            chapter: { topicId: chapterId && chapterId !== NEW ? chapterId : null, title: chapterId === NEW ? newChapter : "" },
            subTopic: level === "main" ? null : subTopic,
            microTopic: level === "micro" ? { microTag: microTag && microTag !== NEW ? microTag : null, title: microTag === NEW ? newMicro : "" } : null,
            microTags: level === "sub" ? microTags : undefined,
        };
    const built = forTest
        ? (diagnosticTag ? buildTarget(input, concepts) : { error: "Choose the entry-test topic." })
        : chapterId ? buildTarget(input, liveConcepts) : { error: "Choose the main topic." };
    const formError = forTest
        ? ("error" in built ? built.error : "")
        : level === "micro" && !microTag && chapterId ? "Choose a micro-topic or add a new one." : "error" in built ? built.error : "";
    const lessonOnlyOn = lessonOnly && level === "micro" && (forTest ? Boolean(diagnosticTag) : Boolean(microTag) && microTag !== NEW);

    function chooseLevel(value: GenerationLevel) {
        setLevel(value);
        setMicroTag("");
        setNewMicro("");
        setMicroTags([]);
        setDiagnosticTag("");
        if (value !== "micro" && (chapterId === NEW || chapterId === ENTRY_TEST)) setChapterId("");
    }

    function chooseClass(value: StudentClassLevel) {
        setClassLevel(value);
        setChapterId("");
        setMicroTag("");
        setMicroTags([]);
        setDiagnosticTag("");
    }

    function chooseChapter(value: string) {
        setChapterId(value);
        setMicroTag(value === NEW ? NEW : "");
        setMicroTags([]);
        setSubTopic("");
        setDiagnosticTag("");
    }

    async function create() {
        // Only the content of this request is kept: an unfinished draft of the same request is replaced.
        const key = "target" in built ? `${targetKey(level, built.target)}${lessonOnlyOn ? ":lesson" : ""}` : null;
        const earlier = drafts.filter((draft) => isUnfinished(draft) && draft.targetKey === key);
        if (earlier.length && !window.confirm(`You already have ${earlier.length === 1 ? "an unfinished draft" : `${earlier.length} unfinished drafts`} for this topic. Starting again discards ${earlier.length === 1 ? "it" : "them"}, so only the new content is kept. Continue?`)) return;
        setCreating(true);
        setError("");
        try {
            const data = await adminApi<{ id: string }>("/api/admin/ai-studio/drafts", jsonInit("POST", lessonOnlyOn ? { ...input, lessonOnly: true } : input));
            setOpen({ id: data.id, autoRun: true });
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "The draft could not be created");
        } finally {
            setCreating(false);
        }
    }

    async function clearUnfinished() {
        const count = drafts.filter(isUnfinished).length;
        if (!window.confirm(`Discard all ${count} unfinished draft(s)? Live questions, lessons and the diagnostic tests are not touched.`)) return;
        setError("");
        try {
            await adminApi("/api/admin/ai-studio/drafts/clear", { method: "POST" });
            await loadDrafts();
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "The drafts could not be cleared");
        }
    }

    async function removePool(draft: DraftSummary) {
        const name = draft.microTopic ?? draft.subTopic ?? draft.chapter;
        const live = draft.liveCount ?? 0;
        const message = [
            `Remove the ${LEVEL_LABELS[draft.level].toLowerCase()} "${name}" (Class ${draft.classLevel})?`,
            live ? `Its ${live} question(s) still in the question bank will be deleted, so students stop seeing them.` : "None of its questions are in the question bank any more; only this record is removed.",
            "A micro-topic this pool created is archived. Diagnostic tests and all other questions are not touched. This cannot be undone.",
        ].join("\n\n");
        if (!window.confirm(message)) return;
        setError("");
        try {
            await adminApi(`/api/admin/ai-studio/drafts/${draft.id}/remove`, { method: "POST" });
            await loadDrafts();
            onPublished();
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "The pool could not be removed");
        }
    }

    if (open) {
        return (
            <AiDraftReview
                key={open.id}
                draftId={open.id}
                autoRun={open.autoRun}
                onClose={() => { setOpen(null); void loadDrafts(); }}
                onPublished={onPublished}
            />
        );
    }

    const ready = status?.canGenerate === true;

    return (
        <div className="space-y-5">
            <section className="space-y-3 bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                        <Bot className="h-5 w-5" />
                        <h2 className="font-semibold">AI connection</h2>
                        {status === null ? <Badge variant="outline">Checking...</Badge>
                            : ready && status.code ? <Badge className="bg-amber-500">Busy right now</Badge>
                                : ready ? <Badge className="bg-emerald-600">Connected</Badge>
                                    : <Badge variant="destructive">Not ready</Badge>}
                    </div>
                    <Button variant="outline" size="sm" onClick={() => checkStatus(true)} disabled={testing}>
                        {testing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <PlugZap className="mr-2 h-4 w-4" />}Test connection
                    </Button>
                </div>
                {status ? <p className="text-sm">{status.message}</p> : null}
                {ready && status?.code ? (
                    <p className="text-xs text-muted-foreground">You can still generate: the Studio waits and tries again while the free service is busy.</p>
                ) : null}
                {status?.generationProvider ? (
                    <p className="text-xs text-muted-foreground">
                        Writes content with {status.generationProvider}{status.generationModel ? ` (${status.generationModel})` : ""}; {status.verificationProvider}
                        {status.verificationModel ? ` (${status.verificationModel})` : ""} solves every question again to check the answer.
                    </p>
                ) : null}
                {status && !ready && (status.code === "invalid_key" || status.code === "not_configured" || status.code === "no_credit") ? (
                    <p className="text-xs text-muted-foreground">
                        Create a key at platform.openai.com (API keys) and make sure the account has credit. Save it as OPENAI_API_KEY in
                        Vercel → Project → Settings → Environment Variables, then redeploy.
                    </p>
                ) : null}
            </section>

            <section className="space-y-4 bg-white p-4">
                <div>
                    <h2 className="flex items-center gap-2 font-semibold"><Sparkles className="h-5 w-5 text-violet-600" />Create content with AI</h2>
                    <p className="text-xs text-muted-foreground">
                        {CURRICULUM_NAME}. The AI writes the concept explanation and the exact number of questions below, in simple English and Roman Urdu with local examples. Nothing goes live until you approve it.
                    </p>
                </div>
                {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
                <div className="grid gap-3 md:grid-cols-3">
                    <NativeSelect label="Generation level" value={level}
                        options={(["micro", "sub", "main"] as const).map((value) => [value, `${LEVEL_LABELS[value]} · ${quotaTotal(quotaFor(value, config))} questions`])}
                        onChange={(value) => chooseLevel(value as GenerationLevel)} />
                    <NativeSelect label="Class" value={String(classLevel)}
                        options={[["6", "Class 6"], ["7", "Class 7"], ["8", "Class 8"]]}
                        onChange={(value) => chooseClass(Number(value) as StudentClassLevel)} />
                    <NativeSelect label="Main topic (chapter)" value={chapterId}
                        options={[["", "Choose a main topic"], ...topics.map((topic) => [topic.topicId, topic.title.english]), ...(level === "micro" ? [[NEW, "+ New main topic"], [ENTRY_TEST, `Entry test topics (weak-topic practice for Class ${classLevel})`]] : [])]}
                        onChange={chooseChapter} />
                </div>

                {chapterId === NEW ? <TextInput label="New main topic name" value={newChapter} placeholder="e.g. Fractions" onChange={setNewChapter} /> : null}

                {forTest ? (
                    <div className="space-y-2">
                        <NativeSelect label={`Entry-test topic (Class ${classLevel - 1} basics)`} value={diagnosticTag}
                            options={[["", "Choose a topic of the entry test"], ...testTopics.filter((topic) => topic.concept).map((topic) => [topic.microTag, topic.title.english])]}
                            onChange={setDiagnosticTag} />
                        <p className="text-xs text-muted-foreground">
                            A small revision pool for students who were weak in this topic in the entry test. It covers only what the test&apos;s own three questions check, not the whole topic.
                            It stays apart from the Class {classLevel} chapters, so the order of your lessons does not change; students find it on their dashboard under &ldquo;Strengthen your basics&rdquo;.
                        </p>
                        {diagnosticTag ? (
                            <label className="flex items-center gap-2 text-sm">
                                <input type="checkbox" checked={lessonOnly} onChange={(event) => setLessonOnly(event.target.checked)} />
                                Only rewrite the lesson (explanation, worked example and a visual if it helps); keep the current questions
                            </label>
                        ) : null}
                    </div>
                ) : null}

                {chapterId && !forTest && level !== "main" ? (
                    <div className="space-y-1">
                        <TextInput label={level === "sub" ? "Sub-topic" : "Sub-topic (optional)"} value={subTopic} placeholder="e.g. Addition of Unlike Fractions" onChange={setSubTopic} list={subTopicListId} />
                        <datalist id={subTopicListId}>{knownSubTopics.map((value) => <option key={value} value={value} />)}</datalist>
                    </div>
                ) : null}

                {chapterId && !forTest && level === "micro" ? (
                    <div className="grid gap-3 md:grid-cols-2">
                        <NativeSelect label="Micro-topic" value={microTag}
                            options={[["", "Choose a micro-topic"], ...inChapter.map((concept) => [concept.microTag, concept.title.english]), [NEW, "+ New micro-topic"]]}
                            onChange={setMicroTag} />
                        {microTag === NEW ? <TextInput label="New micro-topic name" value={newMicro} placeholder="e.g. Finding LCM of Denominators" onChange={setNewMicro} /> : null}
                        {microTag && microTag !== NEW ? (
                            <label className="flex items-center gap-2 text-sm md:col-span-2">
                                <input type="checkbox" checked={lessonOnly} onChange={(event) => setLessonOnly(event.target.checked)} />
                                Only rewrite the lesson (explanation, worked example and a visual if it helps); keep the current questions
                            </label>
                        ) : null}
                    </div>
                ) : null}

                {chapterId && level === "sub" ? (
                    <fieldset className="space-y-2">
                        <legend className="text-sm font-medium">Micro-topics this sub-topic covers</legend>
                        <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
                            {inChapter.map((concept) => (
                                <label key={concept.microTag} className="flex items-center gap-2 text-sm">
                                    <input type="checkbox" checked={microTags.includes(concept.microTag)}
                                        onChange={() => setMicroTags((current) => (current.includes(concept.microTag) ? current.filter((tag) => tag !== concept.microTag) : [...current, concept.microTag]))} />
                                    {concept.title.english}
                                </label>
                            ))}
                        </div>
                    </fieldset>
                ) : null}

                {chapterId && level === "main" && inChapter.length ? (
                    <p className="text-sm text-muted-foreground">Questions will be spread across all {inChapter.length} micro-topics: {inChapter.map((concept) => concept.title.english).join(", ")}.</p>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-slate-50 p-3 text-sm">
                    <p>
                        {lessonOnlyOn
                            ? <><strong>Only the lesson</strong>: explanation, real-life example, a worked example solved a second time by AI, and a visual when it helps. No questions are written or changed. You review and approve.</>
                            : <><strong>{quotaTotal(quota)} questions</strong>: {quota.easy} easy, {quota.medium} medium, {quota.hard} hard, plus the lesson (explanation, worked example and a visual when it helps). Every answer is solved a second time by AI, then you review and approve.</>}
                    </p>
                    <Button onClick={create} disabled={!ready || creating || Boolean(formError)}>
                        {creating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}Generate with AI
                    </Button>
                </div>
                {formError && chapterId && !(forTest && !diagnosticTag) ? <p className="text-sm text-amber-700">{formError}</p> : null}
                {!ready && status ? <p className="text-sm text-amber-700">Generation is off until the AI connection works.</p> : null}
            </section>

            <section className="bg-white p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h2 className="font-semibold">Drafts</h2>
                    {drafts.some(isUnfinished) ? (
                        <Button size="sm" variant="outline" onClick={clearUnfinished}>
                            <Eraser className="mr-2 h-4 w-4" />Clear unfinished drafts ({drafts.filter(isUnfinished).length})
                        </Button>
                    ) : null}
                </div>
                {drafts.length ? (
                    <div className="overflow-auto">
                        <table className="w-full min-w-[760px] text-left text-sm">
                            <thead className="bg-slate-100">
                                <tr><th className="p-2">Created</th><th className="p-2">Level</th><th className="p-2">Topic</th><th className="p-2">Questions</th><th className="p-2">Status</th><th className="p-2" /></tr>
                            </thead>
                            <tbody className="divide-y">
                                {drafts.map((draft) => (
                                    <tr key={draft.id}>
                                        <td className="p-2 text-xs">{draft.createdAt ? new Date(draft.createdAt).toLocaleString() : "—"}<p className="text-muted-foreground">{draft.createdByEmail}</p></td>
                                        <td className="p-2">{LEVEL_LABELS[draft.level]}</td>
                                        <td className="p-2">Class {draft.classLevel} · {draft.chapter}{draft.subTopic ? ` › ${draft.subTopic}` : ""}{draft.microTopic && draft.level === "micro" ? ` › ${draft.microTopic}` : ""}</td>
                                        <td className="p-2">{draft.questionCount}/{draft.total}</td>
                                        <td className="p-2">{draft.status === "approved" ? liveBadge(draft) : <Badge variant="outline">{STATUS_LABELS[draft.status]}</Badge>}</td>
                                        <td className="p-2">
                                            <div className="flex flex-wrap gap-1">
                                                <Button size="sm" variant="outline" onClick={() => setOpen({ id: draft.id, autoRun: false })}><FolderOpen className="mr-2 h-4 w-4" />Open</Button>
                                                {draft.status === "approved" ? (
                                                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => removePool(draft)}><Trash2 className="mr-1 h-4 w-4" />Remove</Button>
                                                ) : null}
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : <p className="text-sm text-muted-foreground">No drafts yet.</p>}
            </section>
        </div>
    );
}

function TextInput({ label, value, placeholder, list, onChange }: { label: string; value: string; placeholder?: string; list?: string; onChange: (value: string) => void }) {
    const id = useId();
    return (
        <div className="space-y-1">
            <Label htmlFor={id}>{label}</Label>
            <Input id={id} value={value} placeholder={placeholder} list={list} onChange={(event) => onChange(event.target.value)} />
        </div>
    );
}
