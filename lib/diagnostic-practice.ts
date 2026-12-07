import { getDiagnosticBlueprint, type TopicBand } from "@/lib/diagnostic-blueprint";
import type { LocalizedText, MicroConcept, StudentClassLevel } from "@/types/curriculum";

/**
 * Practice for the entry-test topics a student was not strong in. These are topics of the
 * class before, kept apart from the class's own chapters: practising them is optional, never
 * locks a lesson and never changes the order of the lessons.
 */
export interface BasicsPracticeItem {
    microTag: string;
    title: LocalizedText;
    /** Right answers in the entry test, out of `total`. */
    correct: number;
    total: number;
    band: TopicBand;
    /** Practice questions are live, so the lesson and quiz can be opened. */
    ready: boolean;
    /** The student has since passed the practice quiz. */
    mastered: boolean;
    percentage: number;
}

/** The previous-class topics a class's entry test checks, in test order. */
export function diagnosticPracticeTags(classLevel: StudentClassLevel): string[] {
    return getDiagnosticBlueprint(classLevel).map((topic) => topic.microTag);
}

/** True for a topic of the student's own entry test: the only foundations a student may practise. */
export function isBasicsPractice(concept: Pick<MicroConcept, "microTag" | "foundationOnly">, classLevel: StudentClassLevel): boolean {
    return concept.foundationOnly === true && diagnosticPracticeTags(classLevel).includes(concept.microTag);
}

interface TopicResult { microTags?: string[]; correct: number; total: number; band?: TopicBand }

/**
 * The topics of the student's entry test with at least one wrong answer, weakest first, then
 * in test order. Results saved under an older test that checked other topics are left out.
 */
export function basicsPracticeList(input: {
    classLevel: StudentClassLevel;
    topicResults: TopicResult[] | null | undefined;
    progress: Map<string, { mastered?: boolean; percentage?: number }>;
    /** Topics whose practice questions are live. */
    ready: Set<string>;
}): BasicsPracticeItem[] {
    const items: Array<BasicsPracticeItem & { place: number }> = [];
    getDiagnosticBlueprint(input.classLevel).forEach((topic, place) => {
        const result = (input.topicResults ?? []).find((item) => item.microTags?.includes(topic.microTag));
        if (!result || !(result.total > 0) || result.correct >= result.total) return;
        const done = input.progress.get(topic.microTag);
        items.push({
            microTag: topic.microTag,
            title: topic.title,
            correct: result.correct,
            total: result.total,
            band: result.band ?? "needs-practice",
            ready: input.ready.has(topic.microTag),
            mastered: done?.mastered === true,
            percentage: Number(done?.percentage ?? 0),
            place,
        });
    });
    return items
        .sort((left, right) => left.correct / left.total - right.correct / right.total || left.place - right.place)
        .map(({ place: _place, ...item }) => item);
}
