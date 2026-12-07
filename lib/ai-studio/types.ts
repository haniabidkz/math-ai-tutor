import type { Difficulty, LessonVisual, LocalizedOption, LocalizedText, MisconceptionTag, StudentClassLevel, SupportedClassLevel, WorkedExample } from "@/types/curriculum";

/** Micro-topic (30), sub-topic checkpoint (45) or main-topic mastery pool (60). */
export type GenerationLevel = "micro" | "sub" | "main";

export const CURRICULUM_NAME = "Oxford Countdown";

/**
 * Only a micro-topic pool teaches: its questions carry a hint, a worked solution and a reason
 * for every wrong option. Sub-topic and main-topic pools only mark right or wrong.
 */
export const withHelp = (level: GenerationLevel): boolean => level === "micro";

/** Placeholder tag for questions of a micro-topic that is created only on approval. */
export const NEW_MICRO_TAG = "__new_micro_topic__";

export type OptionLetter = LocalizedOption["id"];
export const OPTION_LETTERS: OptionLetter[] = ["A", "B", "C", "D"];

/** Why the Super Admin asked for a question to be regenerated; the reason is sent to the writer. */
export const REWRITE_REASONS = {
    wrong: { label: "Wrong answer", prompt: "The marked answer is wrong, or no option is correct." },
    off_topic: { label: "Out of scope", prompt: "It goes outside its micro-topic, or asks a broader sub-topic or main-topic question." },
    flawed: { label: "Flawed or unclear", prompt: "It is unclear, too long, has a bad or repeated option, or has another flaw." },
} as const;
export type RewriteReason = keyof typeof REWRITE_REASONS;
export const REWRITE_REASON_KEYS = Object.keys(REWRITE_REASONS) as [RewriteReason, ...RewriteReason[]];

export interface Quota {
    easy: number;
    medium: number;
    hard: number;
}

export interface DraftWrongReason {
    english: string;
    romanUrdu: string;
    misconceptionTag: MisconceptionTag;
}

export type VerificationStatus = "pending" | "agrees" | "disagrees" | "confirmed" | "error";

export interface DraftQuestion {
    key: string;
    difficulty: Difficulty;
    /** The micro-topic this question is filed under once it goes live. */
    microTag: string;
    /** Which covered skill of the scope the question tests. */
    skill?: string;
    questionText: string;
    options: string[];
    correctOption: OptionLetter;
    hint: LocalizedText;
    solution: LocalizedText;
    /** One reason per wrong option; the correct option has none. */
    wrongReasons: Partial<Record<OptionLetter, DraftWrongReason>>;
    verification: {
        status: VerificationStatus;
        /** The answer a second, independent solve arrived at. */
        aiAnswer?: OptionLetter | null;
        note?: string;
        /** Fingerprint of the question when it was checked, so edits reset the check. */
        fingerprint?: string;
        /** Whether the checker found the question inside its micro-topic, and why not. */
        onTopic?: boolean;
        topicNote?: string;
    };
    origin: "ai" | "manual";
}

/** The boundary of what a pool may ask: written with the explanation, enforced on every question. */
export interface DraftScope {
    /** The specific skills inside the topic; every question tests one of them. */
    covers: string[];
    /** Neighbouring ideas from other lessons that questions must not test. */
    excludes: string[];
}

export interface DraftConcept {
    title: string;
    example: LocalizedText;
    explanation: LocalizedText;
    /** Absent on drafts written before September 2026. */
    scope?: DraftScope;
    /** One solved example, step by step with reasons; absent on drafts written before November 2026. */
    workedExample?: WorkedExample | null;
    /** The lesson picture, or the decision that none would help; absent on older drafts. */
    visual?: LessonVisual | null;
}

export interface DraftTarget {
    /** The class whose level the content is written at; 5 for the Class 6 entry-test topics. */
    classLevel: SupportedClassLevel;
    /** Main topic. A null topicId means a new chapter, allowed for micro-topics only. */
    chapter: { topicId: string | null; title: string };
    subTopic: string | null;
    /** Micro-topic being written. A null microTag means it is created on approval. */
    microTopic: { microTag: string | null; title: string } | null;
    /** Micro-topics the questions may be filed under, with titles and summaries for the model. */
    microTopics: Array<{ microTag: string; title: string; summary?: string }>;
    /** Other micro-topics of the chapter, which are out of scope for this pool. */
    outside?: Array<{ title: string; summary?: string }>;
    /**
     * Set for an entry-test (diagnostic) topic: the pool is revision practice for students of
     * `forClass` who were weak in it, and covers only what the test's own questions check.
     */
    diagnostic?: { forClass: StudentClassLevel; title: string; questions: string[] };
}

export type StepStatus = "pending" | "running" | "done" | "failed";

export interface GenerationStep {
    id: string;
    kind: "concept" | "questions";
    difficulty?: Difficulty;
    count?: number;
    /** Questions of this step already kept from earlier replies; only the rest are asked for again. */
    kept?: number;
    /** Sub-topic and main-topic pools: the micro-topics this run of the step writes for, reserved while it runs. */
    focus?: string[];
    status: StepStatus;
    attempts: number;
    error?: string;
    /** Why the last reply was rejected; sent back to the model on the next attempt. */
    feedback?: string[];
    startedAt?: number;
    /** Marked done by the admin without questions; "Generate again" puts it back in the plan. */
    skipped?: boolean;
}

export type DraftStatus = "generating" | "needs_review" | "approved" | "discarded";

export interface GenerationDraft {
    id: string;
    status: DraftStatus;
    level: GenerationLevel;
    curriculum: string;
    target: DraftTarget;
    /** Same value for drafts of the same request, so a new one can replace an unfinished one. */
    targetKey?: string;
    /** Rewrites only an existing micro-topic's lesson (explanation, worked example, visual); writes no questions. */
    lessonOnly?: boolean;
    quota: Quota;
    concept: DraftConcept | null;
    questions: DraftQuestion[];
    steps: GenerationStep[];
    usage: { calls: number; inputTokens: number; outputTokens: number };
    createdBy: string;
    createdByEmail: string;
    createdAt?: unknown;
    updatedAt?: unknown;
    approvedAt?: unknown;
    publishedMicroTag?: string | null;
    publishedQuestionIds?: string[];
}
