import { describe, expect, it } from "vitest";
import { formTabsSchema } from "../src/modules/form-templates/form-templates.schemas.js";
import {
  assertAnswersValid,
  gradeAnswers,
  stripCorrectOptions,
} from "../src/modules/form-templates/form-templates.service.js";

const tabs = [
  {
    id: "t1",
    title: "Knowledge",
    sortOrder: 0,
    questions: [
      {
        id: "q1",
        type: "single_select",
        label: "Pick one",
        required: true,
        options: ["a", "b"],
        correctOption: "b",
        points: 2,
        sortOrder: 0,
      },
      {
        id: "q2",
        type: "multi_select",
        label: "Pick all that apply",
        required: false,
        options: ["a", "b", "c"],
        correctOptions: ["a", "c"],
        sortOrder: 1,
      },
      {
        id: "q3",
        type: "yes_no",
        label: "Is it true?",
        required: true,
        correctOption: "no",
        sortOrder: 2,
      },
      {
        id: "q4",
        type: "long_text",
        label: "Comments",
        required: false,
        sortOrder: 3,
      },
    ],
  },
];

describe("evaluation grading", () => {
  it("scores by points and ignores free text", () => {
    const r = gradeAnswers(tabs as never, { q1: "b", q2: ["c", "a"], q3: false });
    expect(r).toEqual({ scoreCorrect: 4, scoreTotal: 4, percent: 100 });
  });

  it("gives no partial credit on multi-answer questions", () => {
    const r = gradeAnswers(tabs as never, { q1: "b", q2: ["a"], q3: false });
    expect(r.scoreCorrect).toBe(3);
    expect(r.scoreTotal).toBe(4);
  });

  it("scores zero when everything is wrong", () => {
    const r = gradeAnswers(tabs as never, { q1: "a", q2: [], q3: true });
    expect(r.percent).toBe(0);
  });
});

describe("answer keys and validation", () => {
  it("never exposes answer keys to agents", () => {
    const stripped = stripCorrectOptions(tabs as never);
    for (const q of stripped.flatMap((t) => t.questions ?? [])) {
      expect(q).not.toHaveProperty("correctOption");
      expect(q).not.toHaveProperty("correctOptions");
    }
  });

  it("rejects answers that are not one of the options", () => {
    expect(() => assertAnswersValid(tabs as never, { q1: "zzz" })).toThrow();
    expect(() => assertAnswersValid(tabs as never, { q2: ["a", "x"] })).toThrow();
    expect(() => assertAnswersValid(tabs as never, { q3: "yes" })).toThrow();
    expect(() =>
      assertAnswersValid(tabs as never, { q1: "a", q2: ["b"], q3: true }),
    ).not.toThrow();
  });

  it("schema rejects a correct answer that is not an option", () => {
    const bad = [
      {
        ...tabs[0],
        questions: [
          {
            id: "q",
            type: "single_select",
            label: "x",
            options: ["a", "b"],
            correctOption: "c",
          },
        ],
      },
    ];
    expect(formTabsSchema.safeParse(bad).success).toBe(false);
    expect(formTabsSchema.safeParse(tabs).success).toBe(true);
  });

  it("schema requires at least two answers for choice questions", () => {
    const bad = [
      {
        ...tabs[0],
        questions: [
          { id: "q", type: "radio", label: "x", options: ["only"] },
        ],
      },
    ];
    expect(formTabsSchema.safeParse(bad).success).toBe(false);
  });
});
