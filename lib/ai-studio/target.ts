import { NEW_MICRO_TAG, type DraftTarget, type GenerationLevel } from "@/lib/ai-studio/types";
import { findSimilarChapter, normalizeTitle, topicsForClass } from "@/lib/concept-autofill";
import { compareLessons } from "@/lib/curriculum-order";
import { getDiagnosticBlueprint } from "@/lib/diagnostic-blueprint";
import type { MicroConcept, StudentClassLevel } from "@/types/curriculum";

export interface TargetInput {
    level: GenerationLevel;
    classLevel: StudentClassLevel;
    /** topicId of an existing chapter, or null with a title for a new one (micro-topics only). */
    chapter: { topicId: string | null; title: string };
    subTopic?: string | null;
    /** microTag of an existing micro-topic, or null with a title for a new one. */
    microTopic?: { microTag: string | null; title: string } | null;
    /** Sub-topic level: the micro-topics this checkpoint covers. */
    microTags?: string[];
    /** A topic of this class's entry test: a revision pool for students who were weak in it. */
    diagnosticTag?: string;
}

const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();

/** A micro-topic as the model sees it: its title and what it teaches, which sets the scope. */
const asTopic = (concept: MicroConcept) => ({ microTag: concept.microTag, title: concept.title.english, summary: concept.concept.english });

/** The chapter's other micro-topics: their ideas belong to their own pools, never to this one. */
const asOutside = (concepts: MicroConcept[]) => concepts.map((concept) => ({ title: concept.title.english, summary: concept.concept.english }));

/**
 * Identifies a request: the same level, class and micro-topics give the same key, so starting
 * the same generation again can replace an unfinished draft of it.
 */
export function targetKey(level: GenerationLevel, target: DraftTarget): string {
    const tags = target.microTopics.map((topic) => topic.microTag).sort().join(",");
    const newTopic = target.microTopic && !target.microTopic.microTag ? `:new:${target.chapter.title.trim().toLowerCase()}/${target.microTopic.title.trim().toLowerCase()}` : "";
    return `${level}:${target.classLevel}:${tags}${newTopic}`;
}

/** Live, taught concepts only: foundations are tested by the diagnostic and have no pools. */
const isTaught = (concept: MicroConcept) => concept.status !== "archived" && !concept.foundationOnly;

/** The chapter's live micro-topics, in teaching order. */
export function chapterConcepts(concepts: MicroConcept[], classLevel: number, topicId: string): MicroConcept[] {
    return concepts
        .filter((concept) => concept.classLevel === classLevel && concept.topicId === topicId && isTaught(concept))
        .sort(compareLessons);
}

/**
 * An entry-test topic: a previous-class foundation, kept apart from the class's chapters, so
 * its pool never changes the order of the lessons. The server passes the test's own questions,
 * which fix how much of the topic the pool covers.
 */
function buildDiagnosticTarget(input: TargetInput, concepts: MicroConcept[], questions: string[]): { target: DraftTarget } | { error: string } {
    if (input.level !== "micro") return { error: "An entry-test topic is written as a micro-topic." };
    const blueprint = getDiagnosticBlueprint(input.classLevel);
    const topic = blueprint.find((item) => item.microTag === input.diagnosticTag);
    const usable = (tag: string) => concepts.find((item) => item.microTag === tag && item.foundationOnly === true && item.status !== "archived");
    const concept = topic ? usable(topic.microTag) : undefined;
    if (!topic || !concept) return { error: `That is not a topic of the Class ${input.classLevel} entry test.` };
    return {
        target: {
            classLevel: concept.classLevel,
            chapter: { topicId: concept.topicId, title: concept.topicTitle.english },
            subTopic: null,
            microTopic: { microTag: concept.microTag, title: concept.title.english },
            // No summary: the stored text describes the whole topic, and this pool is narrower.
            microTopics: [{ microTag: concept.microTag, title: concept.title.english }],
            // The test's other topics are not listed as out of scope: a fractions question still
            // needs whole-number work, and the written boundary already keeps the pool narrow.
            diagnostic: { forClass: input.classLevel, title: topic.title.english, questions },
        },
    };
}

/**
 * Checks the Studio form against the curriculum and fixes what the questions may be filed
 * under. Sub-topic and main-topic pools only use micro-topics that already exist.
 */
export function buildTarget(input: TargetInput, concepts: MicroConcept[], diagnosticQuestions: string[] = []): { target: DraftTarget } | { error: string } {
    if (input.diagnosticTag) return buildDiagnosticTarget(input, concepts, diagnosticQuestions);
    const classConcepts = concepts.filter((concept) => concept.classLevel === input.classLevel && isTaught(concept));
    const chapterTitle = input.chapter.title.trim();
    let topicId = input.chapter.topicId;
    let title = chapterTitle;

    if (topicId) {
        const found = classConcepts.find((concept) => concept.topicId === topicId);
        if (!found) return { error: "That main topic does not exist for this class." };
        title = found.topicTitle.english;
    } else {
        if (input.level !== "micro") return { error: "Choose an existing main topic. Sub-topic and main-topic pools use micro-topics that already exist." };
        if (!chapterTitle) return { error: "Type the name of the new main topic." };
        // The same name (any spelling of case or spacing) means the existing chapter; a near miss
        // such as "Operations of Sets" beside "Operations on Sets" is refused so no chapter is doubled.
        const similar = findSimilarChapter(chapterTitle, topicsForClass(classConcepts, input.classLevel));
        if (similar && normalizeTitle(similar.title.english) === normalizeTitle(chapterTitle)) {
            topicId = similar.topicId;
            title = similar.title.english;
        } else if (similar) {
            return { error: `"${chapterTitle}" looks like the existing main topic "${similar.title.english}". Choose it from the list instead of making a second one.` };
        }
    }

    const inChapter = topicId ? chapterConcepts(concepts, input.classLevel, topicId) : [];
    const subTopic = input.subTopic?.trim() || null;
    const chapter = { topicId, title };

    if (input.level === "micro") {
        const chosen = input.microTopic;
        if (!chosen) return { error: "Choose a micro-topic or type a new one." };
        if (chosen.microTag) {
            const concept = inChapter.find((item) => item.microTag === chosen.microTag);
            if (!concept) return { error: "That micro-topic is not in this main topic." };
            return {
                target: {
                    classLevel: input.classLevel, chapter,
                    subTopic: subTopic ?? concept.subTopic?.english ?? null,
                    microTopic: { microTag: concept.microTag, title: concept.title.english },
                    microTopics: [asTopic(concept)],
                    outside: asOutside(inChapter.filter((item) => item.microTag !== concept.microTag)),
                },
            };
        }
        const newTitle = chosen.title.trim();
        if (!newTitle) return { error: "Type the name of the new micro-topic." };
        const clash = inChapter.find((item) => same(item.title.english, newTitle));
        if (clash) return { error: `"${clash.title.english}" already exists in this main topic. Choose it from the list instead.` };
        return {
            target: {
                classLevel: input.classLevel, chapter, subTopic,
                microTopic: { microTag: null, title: newTitle },
                microTopics: [{ microTag: NEW_MICRO_TAG, title: newTitle }],
                outside: asOutside(inChapter),
            },
        };
    }

    if (!inChapter.length) return { error: "This main topic has no micro-topics yet. Create micro-topics first." };

    if (input.level === "sub") {
        if (!subTopic) return { error: "Type the sub-topic name." };
        const tags = [...new Set(input.microTags ?? [])];
        if (!tags.length) return { error: "Tick the micro-topics this sub-topic covers." };
        const chosen = tags.map((tag) => inChapter.find((concept) => concept.microTag === tag));
        if (chosen.some((concept) => !concept)) return { error: "Some ticked micro-topics are not in this main topic." };
        return {
            target: {
                classLevel: input.classLevel, chapter, subTopic, microTopic: null,
                microTopics: (chosen as MicroConcept[]).map(asTopic),
                outside: asOutside(inChapter.filter((concept) => !tags.includes(concept.microTag))),
            },
        };
    }

    return {
        target: {
            classLevel: input.classLevel, chapter, subTopic: null, microTopic: null,
            microTopics: inChapter.map(asTopic),
        },
    };
}
