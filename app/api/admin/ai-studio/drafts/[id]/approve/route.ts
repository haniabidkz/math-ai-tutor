import { randomUUID } from "node:crypto";
import { clearContentCache } from "@/lib/assessment-content";
import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import { writeAuditLog } from "@/lib/admin-audit";
import { approveSchema } from "@/lib/ai-studio/input";
import { aiQuestionId, newConceptFromDraft, placeLesson, toQuestionBankItem } from "@/lib/ai-studio/publish";
import { placeNewLesson } from "@/lib/ai-studio/sequence";
import {
    allConcepts, draftFrom, draftsCollection, liveQuestionTexts, loadDraft,
    replaceablePoolQuestions, studioErrorResponse, StudioError,
} from "@/lib/ai-studio/store";
import { NEW_MICRO_TAG } from "@/lib/ai-studio/types";
import { blockingIssues, normalizeText, validateDraft } from "@/lib/ai-studio/validate";
import { activityDateKey } from "@/lib/gamification";
import { contentNotification } from "@/lib/notifications";
import { notifyClass } from "@/lib/notifications-server";
import { requireSuperAdmin } from "@/lib/server-auth";
import type { MicroConcept } from "@/types/curriculum";

/** Placing a new lesson asks the model where the textbook teaches it; that must fit inside the limit. */
export const maxDuration = 120;

const same = (english: string) => ({ english, romanUrdu: english });

/**
 * Rule C, the final gate: runs every check again on the saved draft, then writes the lesson
 * and all questions to the live database in one transaction, so nothing goes live half-done.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
    try {
        const admin = await requireSuperAdmin(request);
        const { id } = await context.params;
        const { replaceLesson: askedReplace = false, replaceOld: askedReplaceOld = false } = approveSchema.parse(await request.json().catch(() => ({})));
        const ref = draftsCollection().doc(id);

        const preview = await loadDraft(id);
        // A lesson-only draft rewrites the lesson and never touches the questions.
        const replaceOld = askedReplaceOld && preview.lessonOnly !== true;
        const tags = preview.target.microTopics.map((topic) => topic.microTag);
        const [liveTexts, concepts, older] = await Promise.all([
            liveQuestionTexts(tags),
            allConcepts(),
            replaceOld ? replaceablePoolQuestions(tags) : Promise.resolve([]),
        ]);
        const liveSet = new Set(liveTexts.map(normalizeText));
        const conceptByTag = new Map(concepts.map((concept) => [concept.microTag, concept]));
        // A brand-new lesson is placed where the textbook teaches it, never simply at the end.
        const placement = preview.status === "needs_review" && preview.level === "micro" && preview.target.microTopic && !preview.target.microTopic.microTag
            ? await placeNewLesson({ classLevel: preview.target.classLevel, concepts, chapter: preview.target.chapter, lesson: { title: preview.target.microTopic.title, subTopic: preview.target.subTopic } })
            : null;

        const result = await adminDb.runTransaction(async (transaction) => {
            const draft = draftFrom(await transaction.get(ref));
            if (draft.status === "approved") throw new StudioError(409, "This draft is already live.");
            if (draft.status !== "needs_review") throw new StudioError(409, "Finish generating every step before approving.");
            const issues = blockingIssues(validateDraft(draft, liveSet));
            if (issues.length) throw new StudioError(422, `${issues.length} problem(s) must be fixed before approval.`, issues);

            const { target } = draft;
            const replaceLesson = askedReplace || draft.lessonOnly === true;
            const creating = draft.level === "micro" && !target.microTopic?.microTag;
            if (creating && !placement) throw new StudioError(409, "The draft changed while it was being approved. Approve again.");
            const placed = creating ? placeLesson(newConceptFromDraft(draft, concepts), concepts, placement!) : null;
            const newConcept = placed?.concept ?? null;
            const tagFor = (tag: string) => (tag === NEW_MICRO_TAG ? newConcept!.microTag : tag);

            // Concepts this approval changes: a new micro-topic and the neighbours that move to make room,
            // or an existing one's lesson or sub-topic label.
            const touched = newConcept
                ? [newConcept.microTag, ...placed!.shifts.keys()]
                : draft.level === "micro" && (replaceLesson || target.subTopic) ? [target.microTopic!.microTag!]
                    : draft.level === "sub" ? tags : [];
            const snapshots = await Promise.all(touched.map((tag) => transaction.get(adminDb.collection("microConcepts").doc(tag))));

            // All reads are done; writes follow.
            const stamp = { updatedBy: admin.uid, updatedAt: FieldValue.serverTimestamp() };
            if (newConcept) {
                if (snapshots[0].exists) throw new StudioError(409, `A micro-topic with the tag ${newConcept.microTag} was just created. Approve again.`);
                transaction.set(snapshots[0].ref, { ...newConcept, foundationOnly: false, aiDraftId: draft.id, createdBy: admin.uid, createdAt: FieldValue.serverTimestamp(), ...stamp });
                // Neighbours move down so the new lesson's place is unique; bundled concepts not yet stored are written in full.
                for (const snapshot of snapshots.slice(1)) {
                    const base: Partial<MicroConcept> = snapshot.exists ? {} : { ...conceptByTag.get(snapshot.id) };
                    transaction.set(snapshot.ref, { ...base, ...placed!.shifts.get(snapshot.id), ...stamp }, { merge: true });
                }
            } else {
                for (const snapshot of snapshots) {
                    // Bundled concepts not yet copied to Firestore are written in full, never as a fragment.
                    const base: Partial<MicroConcept> = snapshot.exists ? {} : { ...conceptByTag.get(snapshot.id) };
                    const change: Partial<MicroConcept> = {
                        ...(draft.level === "micro" && replaceLesson ? {
                            concept: draft.concept!.explanation,
                            example: draft.concept!.example,
                            ...(draft.concept!.workedExample !== undefined ? { workedExample: draft.concept!.workedExample } : {}),
                            ...(draft.concept!.visual !== undefined ? { visual: draft.concept!.visual } : {}),
                        } : {}),
                        ...(target.subTopic ? { subTopic: same(target.subTopic) } : {}),
                    };
                    transaction.set(snapshot.ref, { ...base, ...change, ...stamp }, { merge: true });
                }
            }

            const ids: string[] = [];
            for (const question of draft.questions) {
                const microTag = tagFor(question.microTag);
                const prerequisiteTag = newConcept && microTag === newConcept.microTag
                    ? newConcept.prerequisiteTag
                    : conceptByTag.get(microTag)?.prerequisiteTag ?? null;
                const { id: questionId, ...item } = toQuestionBankItem(question, {
                    id: aiQuestionId(microTag, randomUUID()), microTag, prerequisiteTag, classLevel: target.classLevel,
                }, draft.level);
                ids.push(questionId);
                transaction.set(adminDb.collection("questions").doc(questionId), {
                    ...item, aiDraftId: draft.id, createdBy: admin.uid, createdAt: FieldValue.serverTimestamp(), ...stamp,
                });
            }

            transaction.update(ref, {
                status: "approved",
                approvedAt: FieldValue.serverTimestamp(),
                approvedBy: admin.uid,
                publishedMicroTag: newConcept?.microTag ?? target.microTopic?.microTag ?? null,
                publishedQuestionIds: ids,
                updatedAt: FieldValue.serverTimestamp(),
            });
            return {
                ids, microTag: newConcept?.microTag ?? null, name: target.microTopic?.title ?? target.subTopic ?? target.chapter.title, level: draft.level,
                announce: newConcept ? { microTag: newConcept.microTag, title: newConcept.title, classLevel: newConcept.classLevel } : null,
                placedBy: newConcept?.sequence?.source ?? null,
            };
        });

        // A brand-new lesson with its quiz: every student of the class gets a bell notice. A failure
        // here must not undo a publish that already happened.
        if (result.announce) {
            try {
                await notifyClass(result.announce.classLevel, contentNotification(result.announce, activityDateKey()));
            } catch (error) {
                console.error("Could not notify the class about the new lesson", error);
            }
        }

        // The new pool is live; now the questions these micro-topics had before go, so students
        // see only the new content. Diagnostic test questions were never in this list.
        const fresh = new Set(result.ids);
        const removeIds = older.map((question) => question.id).filter((questionId) => !fresh.has(questionId));
        for (let start = 0; start < removeIds.length; start += 400) {
            const batch = adminDb.batch();
            for (const questionId of removeIds.slice(start, start + 400)) batch.delete(adminDb.collection("questions").doc(questionId));
            await batch.commit();
        }

        // Students on this server see the change at once; other servers within a minute.
        clearContentCache();
        await writeAuditLog({
            actorUid: admin.uid, actorEmail: admin.email, action: "aiStudio.draft.approve", targetType: "generationDraft", targetId: id,
            summary: `Pushed ${result.ids.length} AI questions for ${result.name} (${result.level}-topic) to the live bank`
                + `${result.microTag ? `, new micro-topic ${result.microTag}` : ""}${result.placedBy === "ai" ? " placed by the textbook order" : result.placedBy ? " placed at the end (order unconfirmed)" : ""}${removeIds.length ? `, removed ${removeIds.length} older question(s)` : ""}`,
        });
        return NextResponse.json({ success: true, questionIds: result.ids, microTag: result.microTag, removed: removeIds.length, placedBy: result.placedBy });
    } catch (error) {
        return studioErrorResponse(error, "The draft could not be pushed live");
    }
}
