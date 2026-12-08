import { questionLevel, type QuestionLevel } from "@/lib/question-level";
import { adminDb } from "@/lib/firebase-admin";
import { MICRO_CONCEPTS, builtInCurriculumEnabled, getConcept } from "@/lib/curriculum";
import { getBuiltInDiagnosticQuestion } from "@/lib/diagnostic-questions";
import { builtInQuestionsEnabled, QUESTION_BANK } from "@/lib/question-bank";
import { newestFirst, selectQuizQuestionSet } from "@/lib/question-selection";
import { cleanMathText } from "@/lib/text-clean";
import { DEFAULT_ASSESSMENT_CONFIG } from "@/types/curriculum";
import type {
    AssessmentConfig,
    Difficulty,
    Locale,
    MicroConcept,
    QuestionBankItem,
} from "@/types/curriculum";

export { questionExplains, questionLevel, type QuestionLevel } from "@/lib/question-level";

export interface ClientQuestion {
    id: string;
    microTag: string;
    difficulty: Difficulty;
    /** Sub-topic and main-topic questions offer no hint and only mark right or wrong. */
    level?: QuestionLevel;
    question: string;
    options: Array<{ id: "A" | "B" | "C" | "D"; text: string }>;
}

export function localized(value: { english: string; romanUrdu: string }, locale: Locale) {
    return locale === "roman-urdu" ? value.romanUrdu : value.english;
}

export function toClientQuestion(question: QuestionBankItem, locale: Locale): ClientQuestion {
    return {
        id: question.id,
        microTag: question.microTag,
        difficulty: question.difficulty,
        level: questionLevel(question),
        // Students see clean text even when an older record still carries stray formatting.
        question: cleanMathText(localized(question.question, locale)),
        options: question.options.map((option) => ({ id: option.id, text: cleanMathText(localized(option, locale)) })),
    };
}

function sortById<T extends { id: string }>(items: T[]) {
    return [...items].sort((a, b) => a.id.localeCompare(b.id));
}

export async function getAssessmentConfig(): Promise<AssessmentConfig> {
    const snapshot = await adminDb.collection("assessmentConfigs").doc("default").get();
    return snapshot.exists
        ? { ...DEFAULT_ASSESSMENT_CONFIG, ...(snapshot.data() as Partial<AssessmentConfig>) }
        : DEFAULT_ASSESSMENT_CONFIG;
}

export async function getPublishedConcept(microTag: string): Promise<MicroConcept | undefined> {
    const snapshot = await adminDb.collection("microConcepts").doc(microTag).get();
    // A stored topic decides for itself: archived means gone, even if the bundled curriculum has it.
    if (snapshot.exists) {
        return snapshot.data()?.status === "published" ? { ...snapshot.data(), microTag: snapshot.id } as MicroConcept : undefined;
    }
    return builtInCurriculumEnabled() ? getConcept(microTag) : undefined;
}

export async function getPublishedQuestions(microTag: string): Promise<QuestionBankItem[]> {
    const concept = await getPublishedConcept(microTag);
    if (!concept) return [];
    const snapshot = await adminDb.collection("questions").where("microTag", "==", microTag).get();
    const questions = snapshot.docs
        .map((doc) => ({ ...doc.data(), id: doc.id }) as QuestionBankItem)
        // Diagnostic test questions belong to the diagnostic alone and never appear in quizzes.
        .filter((question) => question.status === "published" && question.classLevel === concept.classLevel && question.purpose !== "diagnostic");

    // The bundled bank keeps local development usable before the first seed; production never
    // falls back to it, so a lesson whose questions were deleted stays empty until new ones exist.
    if (questions.length || !builtInQuestionsEnabled()) return newestFirst(questions);
    return sortById(QUESTION_BANK.filter((question) => question.microTag === microTag && question.classLevel === concept.classLevel));
}

const practiceReady = new Map<string, { ready: boolean; at: number }>();
const PRACTICE_READY_MS = 5 * 60_000;

/**
 * Whether a topic has practice questions besides its entry-test ones. The dashboard asks this
 * for up to five topics on every load, so it is two counts, never a read of every question,
 * and the answer is kept for five minutes. A failed check hides the card; it never breaks the page.
 */
export async function hasPracticeQuestions(microTag: string): Promise<boolean> {
    const known = practiceReady.get(microTag);
    if (known && Date.now() - known.at < PRACTICE_READY_MS) return known.ready;
    try {
        const ofTopic = adminDb.collection("questions").where("microTag", "==", microTag);
        const [published, diagnostic] = await Promise.all([
            ofTopic.where("status", "==", "published").count().get(),
            ofTopic.where("purpose", "==", "diagnostic").count().get(),
        ]);
        const ready = published.data().count > diagnostic.data().count;
        practiceReady.set(microTag, { ready, at: Date.now() });
        return ready;
    } catch (error) {
        console.error("Practice readiness could not be checked", microTag, error);
        return known?.ready ?? false;
    }
}

const isUsableQuestion = (question: Partial<QuestionBankItem>) =>
    typeof question.question?.english === "string" && question.question.english.trim().length > 0
    && Array.isArray(question.options) && question.options.length === 4
    && question.options.some((option) => option.id === question.correctOptionId);

/**
 * A diagnostic question as the Super Admin last saved it, or the built-in copy when it was
 * deleted or is incomplete, so the test always has all fifteen questions.
 */
export async function loadDiagnosticQuestion(id: string): Promise<QuestionBankItem> {
    const snapshot = await adminDb.collection("questions").doc(id).get();
    const stored = snapshot.exists ? ({ ...snapshot.data(), id } as QuestionBankItem) : null;
    if (stored && isUsableQuestion(stored)) return stored;
    const builtIn = getBuiltInDiagnosticQuestion(id);
    if (!builtIn) throw new Error(`Unknown diagnostic question ${id}`);
    return builtIn;
}

export async function selectQuestion(options: {
    microTag: string;
    difficulty?: Difficulty;
    usedIds?: string[];
    previousAttemptIds?: string[];
}): Promise<QuestionBankItem> {
    const questions = await getPublishedQuestions(options.microTag);
    const unused = questions.filter((question) => !options.usedIds?.includes(question.id));
    const nextCycle = questions.filter((question) => !options.previousAttemptIds?.includes(question.id));
    const candidates = unused.length ? unused : nextCycle.length ? nextCycle : questions;
    const preferred = candidates.filter((question) => !options.difficulty || question.difficulty === options.difficulty);
    const selected = preferred[0] ?? candidates[0];
    if (!selected) throw new Error(`No published questions for ${options.microTag}`);
    return selected;
}

export async function selectQuizQuestions(
    microTag: string,
    count: number,
    preferredDifficulty: Difficulty = "easy",
    excludedIds: string[] = [],
    previousAttemptIds: string[] = [],
): Promise<QuestionBankItem[]> {
    const questions = await getPublishedQuestions(microTag);
    return selectQuizQuestionSet(questions, count, preferredDifficulty, excludedIds, previousAttemptIds);
}

export async function getRuntimeConcepts() {
    const snapshot = await adminDb.collection("microConcepts").where("status", "==", "published").get();
    if (snapshot.empty && builtInCurriculumEnabled()) return MICRO_CONCEPTS;
    return snapshot.docs.map((doc) => ({ ...doc.data(), microTag: doc.id }) as MicroConcept);
}
