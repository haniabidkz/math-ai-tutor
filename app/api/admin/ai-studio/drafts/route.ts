import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import { writeAuditLog } from "@/lib/admin-audit";
import { effectiveConfig } from "@/lib/config-validation";
import { questionBatchSize } from "@/lib/ai-studio/ai";
import { createDraftSchema } from "@/lib/ai-studio/input";
import { planSteps, quotaFor, quotaTotal } from "@/lib/ai-studio/quotas";
import { allConcepts, draftsCollection, studioErrorResponse, StudioError } from "@/lib/ai-studio/store";
import { buildTarget, targetKey } from "@/lib/ai-studio/target";
import { CURRICULUM_NAME, type GenerationDraft } from "@/lib/ai-studio/types";
import { loadDiagnosticQuestion } from "@/lib/assessment-content";
import { getDiagnosticBlueprint } from "@/lib/diagnostic-blueprint";
import { requireSuperAdmin } from "@/lib/server-auth";
import type { AssessmentConfig } from "@/types/curriculum";

/**
 * How many questions of each approved pool are still in the live bank. A pool whose questions
 * were deleted later no longer reaches students, and the Studio must not call it live.
 */
async function liveCounts(draftIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>(draftIds.map((id) => [id, 0]));
    for (let start = 0; start < draftIds.length; start += 30) {
        const snapshot = await adminDb.collection("questions").where("aiDraftId", "in", draftIds.slice(start, start + 30)).select("aiDraftId", "status").get();
        for (const doc of snapshot.docs) {
            const data = doc.data();
            if (data.status !== "published") continue;
            counts.set(String(data.aiDraftId), (counts.get(String(data.aiDraftId)) ?? 0) + 1);
        }
    }
    return counts;
}

export async function GET(request: NextRequest) {
    try {
        await requireSuperAdmin(request);
        const snapshot = await draftsCollection().orderBy("createdAt", "desc").limit(40).get();
        const kept = snapshot.docs
            .map((doc) => ({ ...(doc.data() as GenerationDraft), id: doc.id }))
            .filter((draft) => draft.status !== "discarded");
        const live = await liveCounts(kept.filter((draft) => draft.status === "approved").map((draft) => draft.id));
        const drafts = kept
            .map((draft) => ({
                id: draft.id,
                status: draft.status,
                level: draft.level,
                classLevel: draft.target.classLevel,
                chapter: draft.target.chapter.title,
                subTopic: draft.target.subTopic,
                microTopic: draft.target.microTopic?.title ?? null,
                questionCount: draft.questions.length,
                total: quotaTotal(draft.quota),
                stepsDone: draft.steps.filter((step) => step.status === "done").length,
                stepsTotal: draft.steps.length,
                createdByEmail: draft.createdByEmail,
                createdAt: (draft.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? null,
                targetKey: draft.targetKey ?? targetKey(draft.level, draft.target),
                publishedCount: draft.publishedQuestionIds?.length ?? 0,
                liveCount: draft.status === "approved" ? live.get(draft.id) ?? 0 : null,
            }));
        return NextResponse.json({ success: true, drafts });
    } catch (error) {
        return studioErrorResponse(error, "Drafts could not be loaded");
    }
}

/** Saves the request as a draft with its exact quota and plan; the browser then runs each step. */
export async function POST(request: NextRequest) {
    try {
        const admin = await requireSuperAdmin(request);
        const input = createDraftSchema.parse(await request.json());
        const [concepts, configDoc] = await Promise.all([
            allConcepts(),
            adminDb.collection("assessmentConfigs").doc("default").get(),
        ]);
        // An entry-test topic is fenced in by the test's own questions, as the admin last saved them.
        const testTopic = input.diagnosticTag ? getDiagnosticBlueprint(input.classLevel).find((topic) => topic.microTag === input.diagnosticTag) : undefined;
        const testQuestions = testTopic ? (await Promise.all(testTopic.questionIds.map((id) => loadDiagnosticQuestion(id)))).map((question) => question.question.english) : [];
        const built = buildTarget(input, concepts, testQuestions);
        if ("error" in built) throw new StudioError(400, built.error);

        // A lesson-only draft rewrites an existing micro-topic's lesson and writes no questions.
        const lessonOnly = input.lessonOnly === true;
        if (lessonOnly && !(input.level === "micro" && built.target.microTopic?.microTag)) {
            throw new StudioError(400, "Only an existing micro-topic's lesson can be rewritten on its own.");
        }
        const quota = lessonOnly ? { easy: 0, medium: 0, hard: 0 } : quotaFor(input.level, effectiveConfig(configDoc.data() as Partial<AssessmentConfig> | undefined));
        const key = `${targetKey(input.level, built.target)}${lessonOnly ? ":lesson" : ""}`;

        // A new request replaces any unfinished draft of the same request, so the Studio holds
        // only the content being generated now. Approved drafts stay as history.
        const open = await draftsCollection().where("status", "in", ["generating", "needs_review"]).get();
        const replaced = open.docs.filter((doc) => {
            const data = doc.data() as GenerationDraft;
            return (data.targetKey ?? targetKey(data.level, data.target)) === key;
        });
        const ref = draftsCollection().doc();
        const batch = adminDb.batch();
        for (const doc of replaced) batch.update(doc.ref, { status: "discarded", discardedReason: "replaced", updatedAt: FieldValue.serverTimestamp() });
        batch.set(ref, {
            status: "generating",
            level: input.level,
            curriculum: CURRICULUM_NAME,
            target: built.target,
            targetKey: key,
            ...(lessonOnly ? { lessonOnly: true } : {}),
            quota,
            concept: null,
            questions: [],
            steps: planSteps(quota, questionBatchSize()),
            usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
            createdBy: admin.uid,
            createdByEmail: admin.email,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
        });
        await batch.commit();
        const name = built.target.microTopic?.title ?? built.target.subTopic ?? built.target.chapter.title;
        const cleared = replaced.length ? `; replaced ${replaced.length} unfinished draft(s) of it` : "";
        await writeAuditLog({ actorUid: admin.uid, actorEmail: admin.email, action: "aiStudio.draft.create", targetType: "generationDraft", targetId: ref.id, summary: lessonOnly ? `Started a lesson rewrite for ${name} (no questions)${cleared}` : `Started ${input.level}-topic pool for ${name} (${quotaTotal(quota)} questions)${cleared}` });
        return NextResponse.json({ success: true, id: ref.id, replacedDrafts: replaced.length }, { status: 201 });
    } catch (error) {
        return studioErrorResponse(error, "The draft could not be created");
    }
}
