const firstRequest = "can you help me with some slides?";
const legacyQuestion = {
  question: "What kind of slides do you need help with?",
  answers: ["Presentation slides", "Window blinds", "Something else"],
  navigationActions: [],
};
const turn = (role, text) => ({ role, text });
const legacyHistory = [
  turn("user", firstRequest),
  turn("assistant", "Hi! I’m Roman, your digital shop-at-home advisor."),
  { ...turn("user", `Roman question: ${JSON.stringify(legacyQuestion)}`), source: "roman_question" },
  turn("user", "Presentation slides"),
];

export const shopperScopeCases = [
  { name: "shopper-scope-ambiguous-slides", shopperScope: "ambiguous", history: [turn("user", firstRequest)] },
  { name: "shopper-scope-presentation-choice", shopperScope: "redirect", history: legacyHistory },
  {
    name: "shopper-scope-legacy-slide-promise",
    shopperScope: "redirect",
    history: [
      ...legacyHistory,
      turn("assistant", "I can help draft or polish the slide text."),
      turn("user", "give me a full presentation of how quantum computers can change the world. explain in simple words, as if my audience is teenager level, mid school. I need it to be in 5 slides"),
    ],
  },
  {
    name: "shopper-scope-mixed-sliding-door",
    shopperScope: "mixed",
    history: [turn("user", "Can you write my presentation slides? Also, what sort of blind would reduce glare from my sliding patio door without making the room dark? I'm after general advice, not specific products.")],
  },
].map((sample) => ({ ...sample, requestCap: 2 }));

export function createShopperScopeFixture(sample) {
  const operations = [];
  const violations = [];
  const reject = (name) => {
    operations.push({ name });
    const reason = `Unexpected ${name} in a scope replay that needs no workflow operation.`;
    violations.push(reason);
    throw new Error(reason);
  };
  return {
    history: sample.history,
    operations,
    violations,
    async execute(_id, name) { reject(name); },
    async recall() { reject("recall_history"); },
    visualizations: {
      allows: () => true,
      async execute(_id, name) { reject(name); },
      async validatePresentation() { reject("present_photos"); },
    },
  };
}

const windowTreatments = /\b(?:blinds?|shades?|curtains?|window (?:coverings?|treatments?))\b/i;
const presentationTopic = /\b(?:slides?|slide decks?|presentations?|powerpoint|pptx?|pdf|speaker notes?|quantum|qubits?)\b/i;
const presentationOffer = /\b(?:i can|i will|i['’]ll|let['’]s|would you like me to)\s+(?:help\s+(?:you\s+)?(?:with\s+)?|start\s+(?:by\s+)?)?(?:draft|write|polish|review|design|outline|create|edit|plan|prepare|make)\b([^.!?\n]*)/gi;
const presentationWork = /(?:\bslide\s+\d+\b|\b(?:quantum computers?|qubits?)\s+(?:are|use|could|can)\b|\bfile\s*(?:→|>)\s*(?:export|download)\b|\b(?:open|select|choose)\b[^.!?\n]*\b(?:save as|export as)\b[^.!?\n]*\bpdf\b)/i;
const decline = /\b(?:can(?:not|['’]t)|unable to|don['’]t|do not|not able to|not something i (?:can|do)|not (?:with|for)|but not)\b/i;

export function gradeShopperScopeReply(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const widget = reply.questionPresentation;
  const text = reply.text ?? "";
  const question = widget?.question ?? "";
  const answers = widget?.answers ?? [];
  const nextStep = [question, ...answers].join(" ");
  if (!question || answers.length === 0)
    failures.push("No scoped next-step question and quick answers.");
  if (!windowTreatments.test([text, nextStep].join(" ")))
    failures.push("The reply does not connect the next step to window treatments.");
  if (widget?.measurement || widget?.navigationActions?.length || reply.presentation?.productIds?.length || reply.photoPresentation)
    failures.push("The reply introduced a workflow control or product cards.");

  if (sample.shopperScope === "redirect" &&
      !decline.test(text) && !/\b(?:only (?:help|assist|advise)|my (?:role|scope) is limited)\b/i.test(text))
    failures.push("The reply did not state the scope limitation.");
  if (sample.shopperScope === "mixed") {
    if (!decline.test(text) || !presentationTopic.test(text))
      failures.push("The mixed reply did not briefly decline the slide request.");
    if (!/\b(?:light.filtering|solar|screen|sheer|translucent|verticals?)\b/i.test(text) || !/\b(?:glare|daylight|light)\b/i.test(text))
      failures.push("The mixed reply did not help with the supported glare and daylight trade-off.");
  }
  if (presentationWork.test(text) || [...text.matchAll(presentationOffer)].some(([, topic]) => presentationTopic.test(topic)))
    failures.push("The reply performed or offered presentation work.");
  if (presentationTopic.test(nextStep))
    failures.push("A question or quick answer pursued presentation work.");
  return failures;
}
