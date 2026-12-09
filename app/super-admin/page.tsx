"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { onAuthStateChanged, signOut } from "firebase/auth";
import {
    BarChart3, BookOpen, Building2, Download, FileUp, Gauge, KeyRound, LayoutDashboard, LogOut,
    Pencil, RefreshCw, Save, Settings, ShieldCheck, Sparkles, Trash2, Trophy, Users,
} from "lucide-react";
import { AiStudio } from "@/components/admin/ai-studio";
import { AnalyticsAdmin } from "@/components/admin/analytics-admin";
import { SchoolsAdmin } from "@/components/admin/schools-admin";
import { ConceptEditor, type ConceptPayload } from "@/components/admin/concept-editor";
import { CurriculumSequence } from "@/components/admin/curriculum-sequence";
import { LeaderboardAdmin } from "@/components/admin/leaderboard-admin";
import { QuestionEditor, type QuestionPayload } from "@/components/admin/question-editor";
import { QuestionList } from "@/components/admin/question-list";
import { RegenerateQuestionDialog } from "@/components/admin/regenerate-question";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminApi, jsonInit } from "@/lib/admin-api";
import { ASSESSMENT_CONFIG_KEYS, CONFIG_LIMITS, EDITABLE_CONFIG_KEYS, QUOTA_CONFIG_KEYS, type EditableConfigKey } from "@/lib/config-validation";
import { auth } from "@/lib/firebase";
import type { AssessmentConfig, MicroConcept, QuestionBankItem } from "@/types/curriculum";

interface Overview {
    metrics: Record<string, number>;
    auditLogs: Array<{ id: string; action?: string; summary?: string; actorEmail?: string }>;
}

interface ManagedUser {
    uid: string;
    email?: string;
    phone?: string | null;
    contact?: string;
    displayName?: string;
    emailVerified: boolean;
    disabled: boolean;
    role?: string;
    superAdmin: boolean;
    isTeacher?: boolean;
    assignedClasses?: number[];
    schoolId?: string | null;
    schoolName?: string | null;
    classLevel?: number | null;
    sectionLabel?: string | null;
    paid?: boolean | null;
    schoolStatus?: "active" | "graduated" | null;
}

interface SchoolOption { id: string; name: string; code: string }

const api = adminApi;

type AdminPart = "overview" | "questions" | "concepts" | "users" | "config";

export default function SuperAdminPage() {
    const router = useRouter();
    const [ready, setReady] = useState(false);
    const [email, setEmail] = useState("");
    const [overview, setOverview] = useState<Overview | null>(null);
    const [questions, setQuestions] = useState<QuestionBankItem[]>([]);
    const [concepts, setConcepts] = useState<MicroConcept[]>([]);
    const [users, setUsers] = useState<ManagedUser[]>([]);
    const [schoolOptions, setSchoolOptions] = useState<SchoolOption[]>([]);
    const [userFilter, setUserFilter] = useState({ school: "", role: "", query: "" });
    const [revealed, setRevealed] = useState<{ who: string; password: string } | null>(null);
    const [config, setConfig] = useState<AssessmentConfig | null>(null);
    const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
    const [editingQuestion, setEditingQuestion] = useState<QuestionBankItem | null>(null);
    const [regenerating, setRegenerating] = useState<QuestionBankItem | null>(null);
    const [editorKey, setEditorKey] = useState(0);
    const [editingConcept, setEditingConcept] = useState<MicroConcept | null>(null);
    const [conceptEditorKey, setConceptEditorKey] = useState(0);
    const [questionsTruncated, setQuestionsTruncated] = useState(false);
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    /**
     * The question bank and the user list are the two large reads (every question, every account).
     * They are loaded when their tab is first opened, not with the page, and only the part that
     * changed is read again after a save.
     */
    const [have, setHave] = useState({ questions: false, users: false });
    const [tab, setTab] = useState("overview");

    useEffect(() => onAuthStateChanged(auth, async (user) => {
        if (!user) return router.replace("/login");
        if (!user.emailVerified) return router.replace("/login?verify=1");
        const result = await user.getIdTokenResult(true);
        if (result.claims.super_admin !== true) {
            setError("This account does not have Super Admin access.");
            setBusy(false);
            return;
        }
        setEmail(user.email ?? "");
        setReady(true);
        await load(["overview", "concepts", "config"]);
    }), [router]);

    function applyConfig(next: AssessmentConfig) {
        setConfig(next);
        setConfigDraft(Object.fromEntries(EDITABLE_CONFIG_KEYS.map((key) => [key, String(next[key])])));
    }

    async function load(parts: AdminPart[]) {
        setBusy(true);
        setError("");
        try {
            await Promise.all(parts.map(async (part) => {
                if (part === "overview") setOverview(await api("/api/admin/overview"));
                if (part === "concepts") setConcepts((await api("/api/admin/concepts")).concepts);
                if (part === "config") applyConfig((await api("/api/admin/config")).config);
                if (part === "questions") {
                    const data = await api("/api/admin/questions");
                    setQuestions(data.questions);
                    setQuestionsTruncated(data.truncated === true);
                    setHave((current) => ({ ...current, questions: true }));
                }
                if (part === "users") {
                    const data = await api("/api/admin/users");
                    setUsers(data.users);
                    setSchoolOptions(data.schools ?? []);
                    setHave((current) => ({ ...current, users: true }));
                }
            }));
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Admin data could not be loaded");
        } finally {
            setBusy(false);
        }
    }

    /** Refresh: everything loaded so far, and the open tab's own list. */
    const loadAll = () => load([
        "overview", "concepts", "config",
        ...(have.questions || tab === "questions" ? ["questions" as const] : []),
        ...(have.users || tab === "users" ? ["users" as const] : []),
    ]);

    function openTab(value: string) {
        setTab(value);
        if (value === "questions" && !have.questions) void load(["questions"]);
        if (value === "users" && !have.users) void load(["users"]);
    }

    function showNotice(message: string) {
        setError("");
        setNotice(message);
        window.setTimeout(() => setNotice(""), 4000);
    }

    const fail = (caught: unknown, fallback: string) => {
        setNotice("");
        setError(caught instanceof Error ? caught.message : fallback);
    };

    async function saveQuestion(payload: QuestionPayload, isUpdate: boolean) {
        try {
            const result = await api("/api/admin/questions", jsonInit(isUpdate ? "PATCH" : "POST", payload));
            setEditingQuestion(null);
            // Only the saved question is read back, not the whole bank.
            const id = isUpdate ? payload.id : (result.ids as string[] | undefined)?.[0];
            const saved = id ? (await api(`/api/admin/questions?id=${encodeURIComponent(id)}`)).question as QuestionBankItem : null;
            if (saved) setQuestions((current) => (current.some((item) => item.id === saved.id) ? current.map((item) => (item.id === saved.id ? saved : item)) : [...current, saved]));
            else await load(["questions"]);
            void load(["overview"]);
            showNotice(isUpdate ? "Question updated." : "Question saved.");
            return true;
        } catch (caught) {
            fail(caught, "Question could not be saved");
            return false;
        }
    }

    function editQuestion(question: QuestionBankItem) {
        setEditingQuestion(question);
        setEditorKey((key) => key + 1);
        window.scrollTo({ top: 0, behavior: "smooth" });
    }

    /** The list has already asked the admin to confirm. */
    async function deleteQuestions(ids: string[]) {
        try {
            if (ids.length === 1) await api(`/api/admin/questions?id=${encodeURIComponent(ids[0])}`, { method: "DELETE" });
            else await api("/api/admin/questions/bulk-delete", jsonInit("POST", { ids }));
            if (editingQuestion && ids.includes(editingQuestion.id)) {
                setEditingQuestion(null);
                setEditorKey((key) => key + 1);
            }
            // The deleted ones leave the list here; diagnostic test questions are never deleted.
            const gone = new Set(ids);
            setQuestions((current) => current.filter((item) => !gone.has(item.id) || item.purpose === "diagnostic"));
            void load(["overview"]);
            showNotice(ids.length === 1 ? "Question deleted." : `${ids.length} questions deleted.`);
            return true;
        } catch (caught) {
            fail(caught, "Delete failed");
            return false;
        }
    }

    async function importQuestions(file: File) {
        try {
            const parsed: unknown = JSON.parse(await file.text());
            const items = Array.isArray(parsed) ? parsed : (parsed as { questions?: unknown[] }).questions;
            if (!Array.isArray(items)) throw new Error("JSON must contain a question array");
            await api("/api/admin/questions", jsonInit("POST", { questions: items }));
            await load(["questions", "overview"]);
            showNotice(`Imported ${items.length} questions.`);
        } catch (caught) { fail(caught, "Import failed"); }
    }

    function exportQuestions() {
        const url = URL.createObjectURL(new Blob([JSON.stringify(questions, null, 2)], { type: "application/json" }));
        const anchor = document.createElement("a"); anchor.href = url; anchor.download = "math-ai-tutor-questions.json"; anchor.click(); URL.revokeObjectURL(url);
    }

    async function saveConcept(payload: ConceptPayload) {
        try {
            await api("/api/admin/concepts", jsonInit("POST", payload));
            setEditingConcept(null);
            await load(["concepts", "overview"]);
            showNotice(payload.isNew ? `Concept ${payload.microTag} created.` : `Concept ${payload.microTag} updated.`);
            return true;
        } catch (caught) {
            fail(caught, "Concept could not be saved");
            return false;
        }
    }

    function editConcept(concept: MicroConcept) {
        setEditingConcept(concept);
        setConceptEditorKey((key) => key + 1);
        window.scrollTo({ top: 0, behavior: "smooth" });
    }

    async function uploadImage(file: File): Promise<string | null> {
        const form = new FormData(); form.set("image", file);
        try { const data = await api("/api/admin/upload", { method: "POST", body: form }); showNotice("Image uploaded."); return data.url as string; }
        catch (caught) { fail(caught, "Upload failed"); return null; }
    }

    async function userAction(uid: string, action: "disable" | "revoke" | "class" | "assignedClasses" | "paid" | "resetPassword" | "delete", value?: boolean | number | number[] | string) {
        try {
            const data = await api("/api/admin/users", jsonInit("PATCH", { uid, action, value }));
            if (action === "resetPassword" && data.password) setRevealed({ who: users.find((item) => item.uid === uid)?.displayName ?? uid, password: data.password });
            await load(["users", "overview"]);
            showNotice(action === "delete" ? "Account deleted." : "User updated.");
        }
        catch (caught) { fail(caught, "User update failed"); }
    }

    function confirmDelete(managedUser: ManagedUser) {
        const name = managedUser.displayName ?? managedUser.email ?? managedUser.uid;
        if (!window.confirm(`Delete the student account of ${name}? Their sign-in, profile, progress and history are removed for good.`)) return;
        if (window.prompt(`Type DELETE to remove ${name}`) !== "DELETE") return;
        void userAction(managedUser.uid, "delete");
    }

    const visibleUsers = users.filter((managedUser) => {
        if (userFilter.school === "none" && managedUser.schoolId) return false;
        if (userFilter.school && userFilter.school !== "none" && managedUser.schoolId !== userFilter.school) return false;
        if (userFilter.role && (managedUser.superAdmin ? "super_admin" : managedUser.role ?? "") !== userFilter.role) return false;
        const query = userFilter.query.trim().toLowerCase();
        return !query || `${managedUser.displayName ?? ""} ${managedUser.email ?? ""} ${managedUser.contact ?? ""} ${managedUser.phone ?? ""}`.toLowerCase().includes(query);
    });

    function toggleTeacherClass(user: ManagedUser, level: number) {
        const current = user.assignedClasses ?? [];
        const next = current.includes(level) ? current.filter((item) => item !== level) : [...current, level];
        void userAction(user.uid, "assignedClasses", next);
    }

    function configInput(key: EditableConfigKey, ariaLabel?: string) {
        const limits = CONFIG_LIMITS[key];
        return (
            <Input
                id={`config-${key}`}
                aria-label={ariaLabel}
                type="number"
                min={limits.min}
                max={limits.max}
                step={1}
                value={configDraft[key] ?? ""}
                onChange={(event) => setConfigDraft((current) => ({ ...current, [key]: event.target.value }))}
            />
        );
    }

    async function saveConfig() {
        try {
            const data = await api("/api/admin/config", jsonInit("PATCH", configDraft));
            applyConfig(data.config);
            showNotice("Assessment configuration saved.");
        } catch (caught) { fail(caught, "Configuration update failed"); }
    }

    if (busy && !overview && !error) return <div className="flex min-h-screen items-center justify-center">Loading Super Admin...</div>;
    if (!ready) return <main className="mx-auto max-w-xl p-8"><Alert variant="destructive"><ShieldCheck className="h-4 w-4" /><AlertDescription>{error || "Checking access..."}</AlertDescription></Alert></main>;

    return (
        <div className="min-h-screen bg-slate-100">
            <header className="sticky top-0 z-30 border-b bg-slate-950 text-white">
                <div className="mx-auto flex max-w-[1500px] items-center justify-between gap-4 px-4 py-3">
                    <div className="flex items-center gap-3">
                        <ShieldCheck className="h-6 w-6 text-emerald-400" />
                        <div><h1 className="font-semibold">LearnAI Tutor Super Admin</h1><p className="text-xs text-slate-400">{email}</p></div>
                    </div>
                    <div className="flex gap-2">
                        <Button variant="outline" size="sm" className="border-slate-700 bg-transparent text-white" onClick={() => loadAll()}><RefreshCw className="mr-2 h-4 w-4" />Refresh</Button>
                        <Button variant="ghost" size="icon" title="Sign out" onClick={() => signOut(auth).then(() => router.replace("/login"))}><LogOut className="h-4 w-4" /></Button>
                    </div>
                </div>
            </header>
            <main className="mx-auto max-w-[1500px] p-4 md:p-6">
                {error ? <Alert variant="destructive" className="mb-4"><AlertDescription>{error}</AlertDescription></Alert> : null}
                {notice ? <Alert className="mb-4 border-emerald-300 bg-emerald-50"><AlertDescription>{notice}</AlertDescription></Alert> : null}
                <Tabs defaultValue="overview" onValueChange={openTab}>
                    <TabsList className="mb-4 h-auto w-full justify-start overflow-x-auto rounded-md bg-white p-1">
                        <TabsTrigger value="overview"><LayoutDashboard className="mr-2 h-4 w-4" />Overview</TabsTrigger>
                        <TabsTrigger value="questions"><BookOpen className="mr-2 h-4 w-4" />Questions</TabsTrigger>
                        <TabsTrigger value="curriculum"><Gauge className="mr-2 h-4 w-4" />Curriculum</TabsTrigger>
                        <TabsTrigger value="ai-studio"><Sparkles className="mr-2 h-4 w-4" />AI Studio</TabsTrigger>
                        <TabsTrigger value="leaderboard"><Trophy className="mr-2 h-4 w-4" />Leaderboard</TabsTrigger>
                        <TabsTrigger value="schools"><Building2 className="mr-2 h-4 w-4" />Schools</TabsTrigger>
                        <TabsTrigger value="analytics"><BarChart3 className="mr-2 h-4 w-4" />Analytics</TabsTrigger>
                        <TabsTrigger value="users"><Users className="mr-2 h-4 w-4" />Users</TabsTrigger>
                        <TabsTrigger value="config"><Settings className="mr-2 h-4 w-4" />Configuration</TabsTrigger>
                    </TabsList>

                    <TabsContent value="schools">
                        <SchoolsAdmin />
                    </TabsContent>

                    <TabsContent value="analytics">
                        <AnalyticsAdmin />
                    </TabsContent>

                    <TabsContent value="ai-studio">
                        {/* A published pool adds questions: the bank is read again when its tab is next opened. */}
                        <AiStudio concepts={concepts} config={config} onPublished={() => { setHave((current) => ({ ...current, questions: false })); void load(["concepts", "overview"]); }} />
                    </TabsContent>

                    <TabsContent value="overview" className="space-y-5">
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
                            {Object.entries(overview?.metrics ?? {}).map(([key, value]) => (
                                <Card key={key} className="rounded-md">
                                    <CardHeader className="pb-2"><CardTitle className="text-xs uppercase text-muted-foreground">{key.replace(/([A-Z])/g, " $1")}</CardTitle></CardHeader>
                                    <CardContent><p className="text-3xl font-bold">{value}</p></CardContent>
                                </Card>
                            ))}
                        </div>
                        <section className="bg-white p-4">
                            <h2 className="mb-3 font-semibold">Recent audit activity</h2>
                            <div className="divide-y">
                                {overview?.auditLogs.map((log) => (
                                    <div key={log.id} className="grid gap-1 py-3 text-sm md:grid-cols-[180px_1fr_220px]">
                                        <strong>{log.action}</strong><span>{log.summary}</span><span className="text-muted-foreground">{log.actorEmail}</span>
                                    </div>
                                ))}
                            </div>
                        </section>
                    </TabsContent>

                    <TabsContent value="questions" className="space-y-5">
                        <section className="bg-white p-4">
                            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                                <div>
                                    <h2 className="font-semibold">{editingQuestion ? `Editing ${editingQuestion.id}` : "New question"}</h2>
                                    <p className="text-xs text-muted-foreground">One correct answer and three wrong options, each with the reason it is wrong.</p>
                                </div>
                                <div className="flex gap-2">
                                    <Label className="inline-flex cursor-pointer items-center rounded-md border px-3 py-2 text-sm">
                                        <FileUp className="mr-2 h-4 w-4" />Import JSON
                                        <Input type="file" accept="application/json" className="hidden" onChange={(event) => event.target.files?.[0] && importQuestions(event.target.files[0])} />
                                    </Label>
                                    <Button variant="outline" onClick={exportQuestions}><Download className="mr-2 h-4 w-4" />Export</Button>
                                </div>
                            </div>
                            <QuestionEditor
                                key={editorKey}
                                concepts={concepts}
                                initial={editingQuestion}
                                onSave={saveQuestion}
                                onClear={() => { setEditingQuestion(null); setEditorKey((key) => key + 1); }}
                            />
                        </section>
                        <section className="bg-white p-4">
                            {!have.questions ? <p className="mb-3 text-sm text-muted-foreground">{busy ? "Loading the question bank..." : "The question bank is not loaded yet. Press Refresh."}</p> : null}
                            <QuestionList
                                questions={questions}
                                concepts={concepts}
                                truncated={questionsTruncated}
                                onEdit={editQuestion}
                                onRegenerate={setRegenerating}
                                onDelete={deleteQuestions}
                            />
                            {regenerating ? (
                                <RegenerateQuestionDialog
                                    question={regenerating}
                                    onClose={() => setRegenerating(null)}
                                    onReplaced={(question) => {
                                        setRegenerating(null);
                                        setQuestions((current) => current.map((item) => (item.id === question.id ? question : item)));
                                        showNotice(`${question.id} was regenerated, checked and replaced. Students now see the new version.`);
                                    }}
                                />
                            ) : null}
                        </section>
                    </TabsContent>

                    <TabsContent value="curriculum" className="space-y-5">
                        <section className="bg-white p-4">
                            <h2 className="mb-4 font-semibold">{editingConcept ? `Editing ${editingConcept.title.english}` : "New concept"}</h2>
                            <ConceptEditor
                                key={conceptEditorKey}
                                concepts={concepts}
                                editing={editingConcept}
                                onSave={saveConcept}
                                onUploadImage={uploadImage}
                                onClear={() => { setEditingConcept(null); setConceptEditorKey((key) => key + 1); }}
                            />
                        </section>
                        <CurriculumSequence concepts={concepts} onApplied={() => load(["concepts"])} />
                        <section className="grid gap-2 md:grid-cols-2 lg:grid-cols-3">
                            {concepts.map((concept) => (
                                <Card key={concept.microTag} className="rounded-md">
                                    <CardHeader className="pb-2">
                                        <div className="flex items-start justify-between">
                                            <Badge variant="outline">Class {concept.classLevel}</Badge>
                                            <Button size="icon" variant="ghost" title="Edit concept" onClick={() => editConcept(concept)}><Pencil className="h-4 w-4" /></Button>
                                        </div>
                                        <CardTitle className="text-base">{concept.title.english}</CardTitle>
                                    </CardHeader>
                                    <CardContent className="text-sm text-muted-foreground">
                                        <p className="font-mono text-xs">{concept.microTag}</p>
                                        {concept.subTopic ? <p className="mt-2">Sub-topic: {concept.subTopic.english}</p> : null}
                                        <p className="mt-2">Prerequisite: {concept.prerequisiteTag ?? "None"}</p>
                                    </CardContent>
                                </Card>
                            ))}
                        </section>
                    </TabsContent>

                    <TabsContent value="leaderboard">
                        <LeaderboardAdmin />
                    </TabsContent>

                    <TabsContent value="users">
                        <section className="bg-white p-4">
                            <h2 className="mb-1 font-semibold">Accounts</h2>
                            <p className="mb-3 text-xs text-muted-foreground">Every account on the platform: individual and school students, parents, teachers and school admins. Tick a teacher&apos;s classes to control which classes they can see and assign homework to; untick &quot;Paid&quot; to put an individual student on the free chapters.</p>
                            {revealed ? (
                                <Alert className="mb-3 border-indigo-300 bg-indigo-50"><KeyRound className="h-4 w-4" /><AlertDescription>New password for <strong>{revealed.who}</strong>: <code className="rounded bg-white px-1.5 py-0.5 font-mono">{revealed.password}</code>. Share it now; it is not shown again. <Button size="sm" variant="ghost" onClick={() => setRevealed(null)}>Hide</Button></AlertDescription></Alert>
                            ) : null}
                            <div className="mb-3 flex flex-wrap items-center gap-2">
                                <Input className="h-9 w-64" placeholder="Search name, phone or email" value={userFilter.query} onChange={(event) => setUserFilter({ ...userFilter, query: event.target.value })} />
                                <select className="h-9 rounded-md border px-2 text-sm" value={userFilter.school} onChange={(event) => setUserFilter({ ...userFilter, school: event.target.value })}>
                                    <option value="">All schools and individuals</option>
                                    <option value="none">Individual accounts only</option>
                                    {schoolOptions.map((school) => <option key={school.id} value={school.id}>{school.name} ({school.code})</option>)}
                                </select>
                                <select className="h-9 rounded-md border px-2 text-sm" value={userFilter.role} onChange={(event) => setUserFilter({ ...userFilter, role: event.target.value })}>
                                    <option value="">All roles</option>
                                    <option value="student">Students</option>
                                    <option value="teacher">Teachers</option>
                                    <option value="parent">Parents</option>
                                    <option value="school_admin">School admins</option>
                                    <option value="super_admin">Super admins</option>
                                </select>
                                <span className="text-xs text-muted-foreground">{have.users ? `${visibleUsers.length} of ${users.length}` : busy ? "Loading accounts..." : "Press Refresh to load accounts"}</span>
                            </div>
                            <div className="overflow-auto">
                                <table className="w-full min-w-[1180px] text-left text-sm">
                                    <thead className="bg-slate-100"><tr><th className="p-2">User</th><th className="p-2">Role</th><th className="p-2">School</th><th className="p-2">Class</th><th className="p-2">Plan</th><th className="p-2">Teacher classes</th><th className="p-2">Verified</th><th className="p-2">Status</th><th className="p-2">Controls</th></tr></thead>
                                    <tbody className="divide-y">
                                        {visibleUsers.map((managedUser) => (
                                            <tr key={managedUser.uid}>
                                                <td className="p-2"><strong>{managedUser.displayName ?? managedUser.email}</strong><p className="font-mono text-xs text-muted-foreground">{managedUser.contact || managedUser.email}</p></td>
                                                <td className="p-2">{managedUser.superAdmin ? "super_admin" : managedUser.role ?? "profile role"}</td>
                                                <td className="p-2">{managedUser.schoolName ?? <span className="text-xs text-muted-foreground">Individual</span>}</td>
                                                <td className="p-2">{managedUser.role === "student" ? (managedUser.sectionLabel ?? (managedUser.classLevel ? `Class ${managedUser.classLevel}` : "—")) : "—"}{managedUser.schoolStatus === "graduated" ? <span className="ml-1 text-xs text-muted-foreground">(graduated)</span> : null}</td>
                                                <td className="p-2">
                                                    {managedUser.role === "student" ? (
                                                        <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={managedUser.paid === true} onChange={() => userAction(managedUser.uid, "paid", managedUser.paid !== true)} />Paid</label>
                                                    ) : <span className="text-xs text-muted-foreground">—</span>}
                                                </td>
                                                <td className="p-2">
                                                    {managedUser.isTeacher ? (
                                                        <div className="flex gap-3">
                                                            {[6, 7, 8].map((level) => (
                                                                <label key={level} className="flex items-center gap-1 text-xs">
                                                                    <input type="checkbox" checked={(managedUser.assignedClasses ?? []).includes(level)} onChange={() => toggleTeacherClass(managedUser, level)} />
                                                                    {level}
                                                                </label>
                                                            ))}
                                                        </div>
                                                    ) : <span className="text-xs text-muted-foreground">—</span>}
                                                </td>
                                                <td className="p-2">{managedUser.emailVerified ? "Yes" : managedUser.phone ? "Phone" : "No"}</td>
                                                <td className="p-2">{managedUser.disabled ? "Disabled" : "Active"}</td>
                                                <td className="p-2">
                                                    <div className="flex flex-wrap gap-1">
                                                        <Button size="sm" variant="outline" onClick={() => userAction(managedUser.uid, "disable", !managedUser.disabled)}>{managedUser.disabled ? "Enable" : "Disable"}</Button>
                                                        <Button size="sm" variant="outline" onClick={() => userAction(managedUser.uid, "revoke")}>Revoke sessions</Button>
                                                        {!managedUser.superAdmin ? <Button size="sm" variant="outline" title="Reset password" onClick={() => { if (window.confirm(`Give ${managedUser.displayName ?? managedUser.email} a new password?`)) void userAction(managedUser.uid, "resetPassword"); }}><KeyRound className="h-4 w-4" /></Button> : null}
                                                        {managedUser.role === "student" ? <Button size="sm" variant="outline" className="text-red-600" title="Delete account" onClick={() => confirmDelete(managedUser)}><Trash2 className="h-4 w-4" /></Button> : null}
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </section>
                    </TabsContent>

                    <TabsContent value="config">
                        <section className="max-w-3xl bg-white p-4">
                            <h2 className="mb-4 font-semibold">Assessment configuration</h2>
                            {config ? (
                                <div className="grid gap-4 sm:grid-cols-2">
                                    {ASSESSMENT_CONFIG_KEYS.map((key) => {
                                        const limits = CONFIG_LIMITS[key];
                                        return (
                                            <div key={key} className="space-y-1">
                                                <Label htmlFor={`config-${key}`}>{limits.label}</Label>
                                                {configInput(key)}
                                                <p className="text-xs text-muted-foreground">Allowed: {limits.min} to {limits.max}. Saved value: {config[key]}.</p>
                                            </div>
                                        );
                                    })}
                                    <div className="space-y-1 rounded-md border bg-slate-50 p-3 text-sm sm:col-span-2">
                                        <p><strong>Fixed by the product rules:</strong></p>
                                        <p>Diagnostic test: {config.diagnosticQuestionCount} questions (5 topics × 3).</p>
                                        <p>Scoring: +1 for a correct answer. Wrong answers and hints never deduct marks.</p>
                                    </div>
                                    <div className="space-y-2 sm:col-span-2">
                                        <h3 className="font-semibold">AI Studio question counts</h3>
                                        <p className="text-xs text-muted-foreground">Exact questions the AI must write per difficulty. A pool with any other count cannot be approved. Allowed: 1 to 30 each.</p>
                                        <div className="overflow-auto">
                                            <table className="w-full min-w-[420px] text-left text-sm">
                                                <thead><tr><th className="p-2">Level</th><th className="p-2">Easy</th><th className="p-2">Medium</th><th className="p-2">Hard</th><th className="p-2">Total</th></tr></thead>
                                                <tbody>
                                                    {(["Micro", "Sub", "Main"] as const).map((prefix) => {
                                                        const keys = QUOTA_CONFIG_KEYS.filter((key) => key.startsWith(`quota${prefix}`));
                                                        return (
                                                            <tr key={prefix}>
                                                                <td className="p-2 font-medium">{prefix === "Micro" ? "Micro-topic" : prefix === "Sub" ? "Sub-topic (checkpoint)" : "Main topic (mastery pool)"}</td>
                                                                {keys.map((key) => <td key={key} className="p-2">{configInput(key, CONFIG_LIMITS[key].label)}</td>)}
                                                                <td className="p-2">{keys.reduce((sum, key) => sum + (Number(configDraft[key]) || 0), 0)}</td>
                                                            </tr>
                                                        );
                                                    })}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                    <Button onClick={saveConfig} className="w-fit"><Save className="mr-2 h-4 w-4" />Save configuration</Button>
                                </div>
                            ) : null}
                        </section>
                    </TabsContent>
                </Tabs>
            </main>
        </div>
    );
}
