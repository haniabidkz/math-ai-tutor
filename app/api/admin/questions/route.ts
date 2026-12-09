import { randomUUID } from "node:crypto";
import { clearContentCache } from "@/lib/assessment-content";
import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import { questionInputSchema } from "@/lib/admin-schemas";
import { writeAuditLog } from "@/lib/admin-audit";
import { builtInCurriculumEnabled, getConcept } from "@/lib/curriculum";
import { buildOptionAnalysis } from "@/lib/mistake-analysis";
import { cleanMathText, findQuestionArtifacts } from "@/lib/text-clean";
import type { LocalizedText, QuestionBankItem } from "@/types/curriculum";
import { authErrorResponse, requireSuperAdmin } from "@/lib/server-auth";

type ParsedQuestion = ReturnType<typeof questionInputSchema.parse>;

const QUESTION_LIST_LIMIT = 3000;

/** Diagnostic test questions can be edited, but no delete removes them. */
const DIAGNOSTIC_PROTECTED = "Diagnostic test questions are protected and cannot be deleted. You can still edit them.";

/**
 * Every wrong option is saved with its analysis at creation time. Authored reasons are kept
 * as written; any option left blank gets the predefined reason for its misconception tag.
 */
const cleanPair = (value: LocalizedText): LocalizedText => ({ english: cleanMathText(value.english), romanUrdu: cleanMathText(value.romanUrdu) });

/** Saved text is cleaned of stray formatting; a placeholder box or blank is refused outright. */
function cleanQuestion(item: ParsedQuestion): ParsedQuestion {
    const cleaned = {
        ...item,
        question: cleanPair(item.question),
        options: item.options.map((option) => ({ ...option, ...cleanPair(option) })),
        hint: cleanPair(item.hint),
        explanation: cleanPair(item.explanation),
    };
    const artifacts = findQuestionArtifacts(cleaned.question.english, cleaned.options.map((option) => option.english));
    if (artifacts.length) throw new Error(`The question uses ${artifacts.join(" and ")}. Write it in words instead, such as "Which number makes x + 3 = 5 true?"`);
    return cleaned;
}

function withOptionAnalysis(raw: ParsedQuestion) {
    const item = cleanQuestion(raw);
    // Sub-topic and main-topic questions only mark, so they carry no reasons, hint or solution.
    const explains = (item.level ?? "micro") === "micro";
    const optionAnalysis = explains ? buildOptionAnalysis(item as unknown as QuestionBankItem) : {};
    const empty = { english: "", romanUrdu: "" };
    return { ...item, prerequisiteTag: item.prerequisiteTag ?? null, ...(explains ? {} : { hint: empty, explanation: empty }), optionAnalysis };
}

async function requireMatchingConceptClasses(items: ParsedQuestion[]) {
    const microTags = [...new Set(items.map((item) => item.microTag))];
    const snapshots = await adminDb.getAll(...microTags.map((microTag) => adminDb.collection("microConcepts").doc(microTag)));
    const storedConcepts = new Map(snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => [snapshot.id, snapshot.data()]));

    for (const item of items) {
        const classLevel = storedConcepts.get(item.microTag)?.classLevel ?? (builtInCurriculumEnabled() ? getConcept(item.microTag)?.classLevel : undefined);
        if (!classLevel) throw new Error(`Concept ${item.microTag} does not exist`);
        if (item.classLevel !== classLevel) {
            throw new Error(`Question class must match ${item.microTag} (Class ${classLevel})`);
        }
    }
}

function questionError(error: unknown) {
    if (typeof error === "object" && error && "issues" in error) {
        const issues = (error as { issues?: Array<{ message?: string }> }).issues;
        if (issues?.[0]?.message) return issues[0].message;
    }
    return error instanceof Error ? error.message : "Invalid question payload";
}

export async function GET(request: NextRequest) {
    try {
        await requireSuperAdmin(request);
        // One question, so the admin screen can show a saved question without reading the whole bank again.
        const id = request.nextUrl.searchParams.get("id");
        if (id) {
            const doc = id.includes("/") ? null : await adminDb.collection("questions").doc(id).get();
            if (!doc?.exists) return NextResponse.json({ success: false, error: "Question not found" }, { status: 404 });
            return NextResponse.json({ success: true, question: { id: doc.id, ...doc.data() } });
        }
        // About 1 KB a question: 3000 stays under the 4.5 MB response limit, with the list flagged
        // as incomplete beyond that instead of quietly cut short.
        const snapshot = await adminDb.collection("questions").orderBy("microTag").limit(QUESTION_LIST_LIMIT).get();
        const filters = request.nextUrl.searchParams;
        const questions = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })).filter((item: any) =>
            (!filters.get("microTag") || item.microTag === filters.get("microTag")) &&
            (!filters.get("difficulty") || item.difficulty === filters.get("difficulty")) &&
            (!filters.get("status") || item.status === filters.get("status"))
        );
        return NextResponse.json({ success: true, questions, truncated: snapshot.size >= QUESTION_LIST_LIMIT });
    } catch (error) {
        const auth = authErrorResponse(error);
        return auth ? NextResponse.json(auth.body, { status: auth.status }) : NextResponse.json({ success: false, error: "Failed to load questions" }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const admin = await requireSuperAdmin(request);
        const body = await request.json();
        const rawItems = Array.isArray(body.questions) ? body.questions : [body];
        if (!rawItems.length) return NextResponse.json({ success: false, error: "At least one question is required" }, { status: 400 });
        if (rawItems.length > 500) return NextResponse.json({ success: false, error: "Import limit is 500 questions" }, { status: 400 });
        const parsed = rawItems.map((item: unknown) => withOptionAnalysis(questionInputSchema.parse(item)));
        await requireMatchingConceptClasses(parsed);
        const batch = adminDb.batch();
        const ids: string[] = [];
        for (const item of parsed) {
            const id = item.id ?? `${item.microTag}-${randomUUID().slice(0, 8)}`;
            ids.push(id);
            const data = {
                ...item,
                id: FieldValue.delete(),
                createdBy: admin.uid,
                updatedBy: admin.uid,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
            };
            // mergeFields replaces optionAnalysis whole, so a changed correct answer
            // cannot leave a stale reason behind on the new correct option.
            batch.set(adminDb.collection("questions").doc(id), data, { mergeFields: Object.keys(data) });
        }
        await batch.commit();
        // Students on this server see the change at once; other servers within a minute.
        clearContentCache();
        await writeAuditLog({ actorUid: admin.uid, actorEmail: admin.email, action: parsed.length > 1 ? "questions.import" : "question.create", targetType: "question", targetId: ids.join(","), summary: `Created ${parsed.length} question(s)` });
        return NextResponse.json({ success: true, ids }, { status: 201 });
    } catch (error: unknown) {
        const auth = authErrorResponse(error);
        return auth ? NextResponse.json(auth.body, { status: auth.status }) : NextResponse.json({ success: false, error: questionError(error) }, { status: 400 });
    }
}

export async function PATCH(request: NextRequest) {
    try {
        const admin = await requireSuperAdmin(request);
        const body = await request.json();
        if (!body.id) return NextResponse.json({ success: false, error: "Question id is required" }, { status: 400 });
        const parsed = withOptionAnalysis(questionInputSchema.parse(body));
        await requireMatchingConceptClasses([parsed]);
        const data = { ...parsed, id: FieldValue.delete(), updatedBy: admin.uid, updatedAt: FieldValue.serverTimestamp() };
        await adminDb.collection("questions").doc(body.id).set(data, { mergeFields: Object.keys(data) });
        // Students on this server see the change at once; other servers within a minute.
        clearContentCache();
        await writeAuditLog({ actorUid: admin.uid, actorEmail: admin.email, action: "question.update", targetType: "question", targetId: body.id, summary: `Updated ${body.id}` });
        return NextResponse.json({ success: true });
    } catch (error: unknown) {
        const auth = authErrorResponse(error);
        return auth ? NextResponse.json(auth.body, { status: auth.status }) : NextResponse.json({ success: false, error: questionError(error) }, { status: 400 });
    }
}

export async function DELETE(request: NextRequest) {
    try {
        const admin = await requireSuperAdmin(request);
        const id = request.nextUrl.searchParams.get("id");
        if (!id) return NextResponse.json({ success: false, error: "Question id is required" }, { status: 400 });
        const ref = adminDb.collection("questions").doc(id);
        if ((await ref.get()).data()?.purpose === "diagnostic") {
            return NextResponse.json({ success: false, error: DIAGNOSTIC_PROTECTED }, { status: 409 });
        }
        await ref.delete();
        // Students on this server see the change at once; other servers within a minute.
        clearContentCache();
        await writeAuditLog({ actorUid: admin.uid, actorEmail: admin.email, action: "question.delete", targetType: "question", targetId: id, summary: `Deleted ${id}` });
        return NextResponse.json({ success: true });
    } catch (error) {
        const auth = authErrorResponse(error);
        return auth ? NextResponse.json(auth.body, { status: auth.status }) : NextResponse.json({ success: false, error: "Failed to delete question" }, { status: 500 });
    }
}
