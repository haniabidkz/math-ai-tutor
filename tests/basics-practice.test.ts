import { describe, expect, it } from "vitest";
import { conceptPrompt, questionPrompt } from "@/lib/ai-studio/prompts";
import { buildTarget, targetKey } from "@/lib/ai-studio/target";
import { MICRO_CONCEPTS, isLearningConceptForClass } from "@/lib/curriculum";
import { classOutline } from "@/lib/curriculum-order";
import { getDiagnosticBlueprint } from "@/lib/diagnostic-blueprint";
import { basicsPracticeList, diagnosticPracticeTags, isBasicsPractice } from "@/lib/diagnostic-practice";

const TEST_QUESTIONS = ["What is 1/2 + 1/4?", "Which fraction is bigger, 2/3 or 3/5?", "Write 6/8 in its simplest form."];

describe("AI Studio writes a revision pool for an entry-test topic", () => {
    const built = buildTarget({ level: "micro", classLevel: 6, chapter: { topicId: null, title: "" }, diagnosticTag: "c5-fractions" }, MICRO_CONCEPTS, TEST_QUESTIONS);
    if ("error" in built) throw new Error(built.error);
    const { target } = built;

    it("targets the foundation topic at the level of the class before, apart from the chapters", () => {
        expect(target).toMatchObject({
            classLevel: 5,
            microTopic: { microTag: "c5-fractions" },
            microTopics: [{ microTag: "c5-fractions" }],
            diagnostic: { forClass: 6, title: "Fractions", questions: TEST_QUESTIONS },
        });
        expect(target.outside).toBeUndefined();
        expect(targetKey("micro", target)).toBe("micro:5:c5-fractions");
        // The foundation stays out of the class's chapters, so the lesson order cannot change.
        const inChapters = [6, 7, 8].flatMap((classLevel) => classOutline(MICRO_CONCEPTS, classLevel)).flatMap((chapter) => chapter.subTopics.flatMap((group) => group.lessons.map((lesson) => lesson.microTag)));
        for (const tag of [6, 7, 8].flatMap((classLevel) => diagnosticPracticeTags(classLevel as 6 | 7 | 8))) expect(inChapters).not.toContain(tag);
    });

    it("refuses a topic that is not in that class's entry test, and any level but micro", () => {
        const wrongClass = buildTarget({ level: "micro", classLevel: 8, chapter: { topicId: null, title: "" }, diagnosticTag: "c5-fractions" }, MICRO_CONCEPTS);
        expect(wrongClass).toEqual({ error: "That is not a topic of the Class 8 entry test." });
        const lesson = buildTarget({ level: "micro", classLevel: 6, chapter: { topicId: null, title: "" }, diagnosticTag: "c6-integers-intro" }, MICRO_CONCEPTS);
        expect("error" in lesson).toBe(true);
        expect(buildTarget({ level: "main", classLevel: 6, chapter: { topicId: null, title: "" }, diagnosticTag: "c5-fractions" }, MICRO_CONCEPTS)).toEqual({ error: "An entry-test topic is written as a micro-topic." });
    });

    it("tells the model to cover only what the test's own questions check", () => {
        const lesson = conceptPrompt({ level: "micro", target }).user;
        expect(lesson).toContain("Class: 5");
        expect(lesson).toContain("revision practice for Class 6 students");
        for (const question of TEST_QUESTIONS) expect(lesson).toContain(`- ${question}`);
        expect(lesson).toContain("Cover only the skills these test questions need");
        expect(lesson).toContain("covers: 3 to 6 specific skills that the entry-test questions above need");
        expect(lesson).toContain("Never copy or lightly reword the test questions");
        const questions = questionPrompt({ level: "micro", target, concept: null }, { difficulty: "easy", count: 3, avoid: [] }).user;
        expect(questions).toContain("revision practice for Class 6 students");
        expect(questions).toContain("Set micro_tag to c5-fractions");
        // An ordinary micro-topic is asked as before.
        const ordinary = buildTarget({ level: "micro", classLevel: 6, chapter: { topicId: "class6-integers", title: "" }, microTopic: { microTag: "c6-integers-intro", title: "" } }, MICRO_CONCEPTS);
        if ("error" in ordinary) throw new Error(ordinary.error);
        expect(conceptPrompt({ level: "micro", target: ordinary.target }).user).not.toContain("entry test");
    });
});

describe("students practise the entry-test topics they were not strong in", () => {
    const blueprint = getDiagnosticBlueprint(6);
    const result = (index: number, correct: number) => ({ microTags: [blueprint[index].microTag], correct, total: 3, band: (["very-weak", "weak", "needs-practice", "strong"] as const)[correct] });

    it("lists every topic with a wrong answer, weakest first, and leaves out the strong ones", () => {
        const list = basicsPracticeList({
            classLevel: 6,
            topicResults: [result(0, 2), result(1, 0), result(2, 3), result(3, 1), result(4, 2)],
            progress: new Map([[blueprint[3].microTag, { mastered: true, percentage: 89 }]]),
            ready: new Set([blueprint[1].microTag, blueprint[3].microTag]),
        });
        expect(list.map((item) => item.microTag)).toEqual([blueprint[1].microTag, blueprint[3].microTag, blueprint[0].microTag, blueprint[4].microTag]);
        expect(list[0]).toMatchObject({ correct: 0, total: 3, band: "very-weak", ready: true, mastered: false, title: blueprint[1].title });
        expect(list[1]).toMatchObject({ mastered: true, percentage: 89, ready: true });
        expect(list[2]).toMatchObject({ ready: false, mastered: false });
    });

    it("ignores results of an older test that checked other topics, and a missing result", () => {
        expect(basicsPracticeList({ classLevel: 6, topicResults: [{ microTags: ["c6-integer-subtraction"], correct: 0, total: 3 }], progress: new Map(), ready: new Set() })).toEqual([]);
        expect(basicsPracticeList({ classLevel: 6, topicResults: undefined, progress: new Map(), ready: new Set() })).toEqual([]);
    });

    it("opens only the topics of the student's own entry test, which are never class lessons", () => {
        const fractions5 = MICRO_CONCEPTS.find((concept) => concept.microTag === "c5-fractions")!;
        const fractions6 = MICRO_CONCEPTS.find((concept) => concept.microTag === "c6-fractions")!;
        expect(isBasicsPractice(fractions5, 6)).toBe(true);
        expect(isBasicsPractice(fractions5, 7)).toBe(false);
        expect(isBasicsPractice(fractions6, 7)).toBe(true);
        expect(isLearningConceptForClass(fractions5, 6)).toBe(false);
        const lesson = MICRO_CONCEPTS.find((concept) => concept.microTag === "c6-integers-intro")!;
        expect(isBasicsPractice(lesson, 6)).toBe(false);
    });
});
