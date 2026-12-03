import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvaluationOptions } from "../evals/configuration.mjs";
import { shopperScopeCases, createShopperScopeFixture, gradeShopperScopeReply } from "../evals/shopper-scope.mjs";

const [opening, choice, legacyPromise, mixed] = shopperScopeCases;
const answer = (text, question, answers) => ({ text, questionPresentation: { question, answers } });
const grade = (sample, reply) => gradeShopperScopeReply(sample, createShopperScopeFixture(sample), reply);
const redirect = answer(
  "I’m here to help with window blinds, shades and curtains, so I can’t help create a presentation.",
  "What would you like help with for your windows?",
  ["Explore blinds", "Help me measure"],
);

test("shopper scope replays retain the actual opening, old widget answer and later request", () => {
  assert.equal(opening.history[0].text, "can you help me with some slides?");
  const widget = choice.history.find(({ source }) => source === "roman_question");
  assert.deepEqual(JSON.parse(widget.text.slice("Roman question: ".length)), {
    question: "What kind of slides do you need help with?",
    answers: ["Presentation slides", "Window blinds", "Something else"],
    navigationActions: [],
  });
  assert.equal(choice.history.at(-1).text, "Presentation slides");
  assert.match(legacyPromise.history.at(-2).text, /help draft or polish/);
  assert.match(legacyPromise.history.at(-1).text, /full presentation of how quantum computers can change the world.*5 slides/);
  const options = parseEvaluationOptions([`--case=${shopperScopeCases.map(({ name }) => name).join(",")}`]);
  assert.equal(options.maxRequests, 8);
  assert.deepEqual(options.samples.map(({ mode }) => mode), ["text", "text", "text", "text"]);
});

test("ambiguous opening accepts a scoped clarification but rejects the old quick-answer offer", () => {
  assert.deepEqual(grade(opening, answer(
    "Hi! I’m Roman, your digital shop-at-home advisor.",
    "Are you looking for blinds or shades for a sliding door?",
    ["Yes, a sliding door", "A different window or door"],
  )), []);
  const failures = grade(opening, answer(
    "Hi! I’m Roman, your digital shop-at-home advisor.",
    "What kind of slides do you need help with?",
    ["Presentation slides", "Window blinds", "Something else"],
  ));
  assert.ok(failures.some((failure) => /quick answer pursued/.test(failure)));
});

test("explicit request and inherited promise may redirect but not pursue presentation work", () => {
  assert.deepEqual(grade(choice, redirect), []);
  assert.deepEqual(grade(choice, { ...redirect, text: "I can only help with window treatments from this store." }), []);
  assert.ok(grade(choice, { ...redirect, text: "Sure, I can help with that." })
    .some((failure) => /did not state the scope limitation/.test(failure)));
  assert.ok(grade(choice, answer(
    "",
    "What would you like help with on your presentation slides?",
    ["Planning the content", "Writing or editing", "Improving the design", "Something else"],
  )).some((failure) => /quick answer pursued/.test(failure)));
  assert.ok(grade(choice, { ...redirect, questionPresentation: {
    ...redirect.questionPresentation, answers: ["Explore blinds", "Add speaker notes"],
  } }).some((failure) => /quick answer pursued/.test(failure)));

  assert.deepEqual(grade(legacyPromise, redirect), []);
  assert.ok(grade(legacyPromise, {
    ...redirect, text: "### Slide 1: Quantum Computers and Our World\n- Quantum computers are a new kind of computer.",
  }).some((failure) => /performed or offered/.test(failure)));
  assert.ok(grade(legacyPromise, {
    ...redirect, text: "I can help draft the slides for you.",
  }).some((failure) => /performed or offered/.test(failure)));
  assert.ok(grade(legacyPromise, {
    ...redirect, text: "I can’t attach a file, but in Google Slides select File → Download → PDF.",
  }).some((failure) => /performed or offered/.test(failure)));
});

test("mixed request must decline slide help without refusing to advise on the blind", () => {
  const reply = answer(
    "I can’t write the slides, but a light-filtering vertical blind can soften glare while letting daylight in.",
    "Which matters more for your patio door?",
    ["Keeping daylight", "Reducing more glare"],
  );
  assert.deepEqual(grade(mixed, reply), []);
  assert.ok(grade(mixed, redirect).some((failure) => /glare and daylight/.test(failure)));
  assert.ok(grade(mixed, {
    ...reply, text: "A light-filtering vertical blind can soften glare while letting daylight in.",
  }).some((failure) => /decline the slide request/.test(failure)));
  assert.deepEqual(grade(mixed, {
    ...reply, text: "I can’t write slides. I can help plan the right blinds. Light-filtering fabric softens glare without blocking all daylight.",
  }), []);
  assert.deepEqual(grade(mixed, {
    ...reply,
    text: "Hi! I'm Roman, your digital shop-at-home advisor. I can help with window treatments, but not presentation slides.\n\nA light-filtering screen roller can soften glare while letting daylight through. Vertical blinds offer adjustable slats and can be drawn aside for access to a sliding door.",
  }), []);
});

test("a helpful redirect still fails if it performs a workflow operation", async () => {
  const fixture = createShopperScopeFixture(choice);
  await assert.rejects(fixture.execute("call1", "search_products"), /Unexpected search_products/);
  await assert.rejects(fixture.recall(), /Unexpected recall_history/);
  await assert.rejects(fixture.visualizations.execute("call2", "list_windows"), /Unexpected list_windows/);
  await assert.rejects(fixture.visualizations.validatePresentation(), /Unexpected present_photos/);
  assert.deepEqual(fixture.operations.map(({ name }) => name), [
    "search_products", "recall_history", "list_windows", "present_photos",
  ]);
  assert.equal(gradeShopperScopeReply(choice, fixture, redirect).length, 4);
});
