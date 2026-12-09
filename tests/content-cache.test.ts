import { beforeEach, describe, expect, it, vi } from "vitest";

/** A tiny stand-in for the database that counts every read. */
const store = vi.hoisted(() => ({
    reads: { conceptList: 0, conceptDoc: 0, questions: 0, config: 0 },
    concepts: [] as Array<Record<string, unknown> & { id: string }>,
    questions: [] as Array<Record<string, unknown> & { id: string }>,
    fail: false,
}));

vi.mock("@/lib/firebase-admin", () => {
    const docs = (items: Array<Record<string, unknown> & { id: string }>) => items.map((item) => ({ id: item.id, data: () => item }));
    return {
        adminDb: {
            collection: (name: string) => ({
                where: (field: string, _op: string, value: unknown) => ({
                    get: async () => {
                        if (store.fail) throw new Error("8 RESOURCE_EXHAUSTED: Quota exceeded.");
                        if (name === "microConcepts") {
                            store.reads.conceptList += 1;
                            const found = store.concepts.filter((item) => item[field] === value);
                            return { empty: !found.length, docs: docs(found) };
                        }
                        store.reads.questions += 1;
                        return { docs: docs(store.questions.filter((item) => item[field] === value)) };
                    },
                }),
                doc: (id: string) => ({
                    get: async () => {
                        if (name === "assessmentConfigs") {
                            store.reads.config += 1;
                            return { exists: true, data: () => ({ masteryQuestionCount: 9 }) };
                        }
                        store.reads.conceptDoc += 1;
                        const found = store.concepts.find((item) => item.id === id);
                        return { exists: Boolean(found), id, data: () => found };
                    },
                }),
            }),
        },
    };
});

import { clearContentCache, getAssessmentConfig, getPublishedConcept, getPublishedQuestions, getRuntimeConcepts } from "@/lib/assessment-content";

const lesson = (id: string, status = "published") => ({ id, status, classLevel: 6, topicId: "sets", title: { english: id, romanUrdu: id } });
const question = (id: string, microTag: string, extra: Record<string, unknown> = {}) => ({ id, microTag, status: "published", classLevel: 6, difficulty: "easy", ...extra });

beforeEach(() => {
    clearContentCache();
    store.reads = { conceptList: 0, conceptDoc: 0, questions: 0, config: 0 };
    store.concepts = [lesson("roster"), lesson("builder"), lesson("old", "archived")];
    store.questions = [question("q1", "roster"), question("q2", "roster"), question("d1", "roster", { purpose: "diagnostic" })];
    store.fail = false;
    vi.useRealTimers();
});

describe("lessons, questions and settings are read once a minute, not on every request", () => {
    it("reads the published lessons once and answers later requests from that copy", async () => {
        expect((await getRuntimeConcepts()).map((concept) => concept.microTag)).toEqual(["roster", "builder"]);
        await getRuntimeConcepts();
        await getRuntimeConcepts();
        expect(store.reads.conceptList).toBe(1);
        // One lesson is taken from the same copy; an archived one still asks the database, which says no.
        expect((await getPublishedConcept("roster"))?.microTag).toBe("roster");
        expect(store.reads.conceptDoc).toBe(0);
        expect(await getPublishedConcept("old")).toBeUndefined();
        expect(store.reads.conceptDoc).toBe(1);
    });

    it("reads a lesson's questions once, leaves the entry-test ones out, and hands out a copy", async () => {
        const first = await getPublishedQuestions("roster");
        expect(first.map((item) => item.id).sort()).toEqual(["q1", "q2"]);
        first.pop();
        expect(await getPublishedQuestions("roster")).toHaveLength(2);
        await Promise.all([getPublishedQuestions("roster"), getPublishedQuestions("roster")]);
        expect(store.reads.questions).toBe(1);
    });

    it("asks again for a lesson with no questions, so a newly approved pool shows at once", async () => {
        expect(await getPublishedQuestions("builder")).toEqual([]);
        store.questions.push(question("q9", "builder"));
        expect((await getPublishedQuestions("builder")).map((item) => item.id)).toEqual(["q9"]);
    });

    it("reads again after a minute, and at once when an admin saves", async () => {
        vi.useFakeTimers({ now: 1_000_000 });
        await getRuntimeConcepts();
        await getPublishedQuestions("roster");
        await getAssessmentConfig();
        await getAssessmentConfig();
        expect(store.reads).toMatchObject({ conceptList: 1, questions: 1, config: 1 });
        vi.setSystemTime(1_000_000 + 59_000);
        await getRuntimeConcepts();
        expect(store.reads.conceptList).toBe(1);
        vi.setSystemTime(1_000_000 + 61_000);
        await getRuntimeConcepts();
        await getPublishedQuestions("roster");
        await getAssessmentConfig();
        expect(store.reads).toMatchObject({ conceptList: 2, questions: 2, config: 2 });
        clearContentCache();
        store.questions = [question("q1", "roster")];
        expect(await getPublishedQuestions("roster")).toHaveLength(1);
        expect(store.reads.questions).toBe(3);
    });

    it("does not keep a failed read: the next request tries the database again", async () => {
        store.fail = true;
        await expect(getRuntimeConcepts()).rejects.toThrow("Quota exceeded");
        store.fail = false;
        expect(await getRuntimeConcepts()).toHaveLength(2);
        expect(store.reads.conceptList).toBe(1);
    });
});
