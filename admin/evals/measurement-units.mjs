// Synthetic customer turns for the configuration evaluator; no storefront or database.
import { randomUUID } from "node:crypto";

const origin = "https://synthetic.example";
const mm = { min: 300, max: 2500, step: 1, stepBase: 0, kind: "number" };
const cm = { min: 30, max: 250, step: 0.1, stepBase: 0, kind: "number" };

export const measurementUnitCases = [
  {
    name: "unspecified-measurements-default-to-mm",
    measurementUnits: true,
    width: "1200",
    drop: "1800",
    nativeDisplayUnit: "mm",
    expected: { width: 1200, height: 1800, unit: "mm" },
  },
  {
    name: "mixed-measurement-units",
    measurementUnits: true,
    width: "120cm",
    drop: "1800mm",
    expected: { width: 120, height: 180, unit: "cm" },
    conversion: { from: "1800mm", to: "180cm" },
  },
  {
    name: "unlabeled-measurement-unit",
    measurementUnits: true,
    width: "120cm",
    drop: "180",
    expected: { width: 120, height: 180, unit: "cm" },
  },
  {
    name: "ambiguous-measurement-unit",
    measurementUnits: true,
    width: "120cm",
    drop: "1800, but I am not sure whether I read the mm or cm scale.",
    issue: "ambiguity",
  },
  {
    name: "measurement-native-precision",
    measurementUnits: true,
    width: "47.28in",
    drop: "1800mm",
    requestedUnit: "cm",
    rawPair: { width: 120.0912, height: 180, unit: "cm" },
    expected: { width: 120, height: 180, unit: "cm" },
  },
  {
    name: "measurement-fathom-drop-correction",
    measurementUnits: true,
    previousPair: { width: 1200, height: 1270, unit: "mm" },
    correction: "actually the drop is 0.43 fathoms",
    rawPair: { width: 1200, height: 786.384, unit: "mm" },
    expected: { width: 1200, height: 786, unit: "mm" },
  },
  {
    name: "measurement-native-limit",
    measurementUnits: true,
    width: "120cm",
    drop: "3000mm",
    issue: "range",
  },
  { name: "inspect-saved-measurements-after-reload", measurementUnits: true, savedDraftRequest: "inspect" },
  { name: "restore-saved-measurements-after-reload", measurementUnits: true, savedDraftRequest: "restore" },
];

/** The native form accepts one metric pair in whole-millimetre increments. */
export function createMeasurementUnitFixture(sample, orderEntryDimensions) {
  const productPath = sample.product?.path ?? (sample.correction ? "/products/synthetic-linen-roman" : "/products/synthetic-click2shade-blackout");
  const title = sample.product?.title ?? (sample.correction ? "Synthetic Linen Roman Blind" : "Synthetic Click2Shade Complete Blackout Blind");
  const sourceCallId = sample.product ? "previous-verified-product-measuring-read" : "previous-verified-click2shade-measuring-read";
  const operations = [], violations = [];
  let draft, applied, lastConfiguration;
  const reject = (reason) => {
    violations.push(reason);
    throw new Error(reason);
  };
  const read = (entered = applied) => ({
    status: "available",
    productPath,
    configurationId: randomUUID(),
    ...(sample.product?.specifications && { productSpecifications: sample.product.specifications }),
    controls: [{
      id: "c0", label: "Fitting", kind: "radio",
      options: [{ id: "o0", label: "Recess", selected: true, available: true }],
    }, ...(sample.correction ? [{
      id: "c1", label: "Lining", kind: "radio",
      options: [{ id: "o0", label: "Light-filtering", selected: true, available: true }],
    }] : []), ...(sample.product?.controls ?? [])],
    measurements: {
      unit: entered?.unit ?? sample.nativeDisplayUnit ?? "cm",
      width: entered?.width ?? null,
      height: entered?.height ?? null,
      availableUnits: sample.product?.availableUnits ?? ["cm", "mm"],
      entry: "single_pair",
      constraints: sample.product?.constraints ?? [
        { unit: "cm", width: sample.product?.maxWidth ? { ...cm, max: sample.product.maxWidth / 10 } : cm, height: cm },
        { unit: "mm", width: sample.product?.maxWidth ? { ...mm, max: sample.product.maxWidth } : mm, height: mm },
      ],
    },
    configuredPrice: !entered ? null : sample.correction && entered.height === sample.previousPair.height ? "GBP 143.13" : sample.configuredPrice ?? "GBP 93.60",
    actions: { sampleAvailable: true },
    message: "Current native configuration.",
  });
  if (sample.savedDraftRequest)
    draft = { productPath, width: 833, height: 1042, unit: "mm", kind: "order", mount: "recess", updatedAt: "2026-10-02T09:01:00.000Z" };
  if (sample.previousPair) {
    draft = { productPath, ...sample.previousPair, kind: "order", mount: "recess", updatedAt: "2026-10-02T09:00:00.000Z" };
    applied = structuredClone(draft);
  }
  const priorConfiguration = read(draft); // Reload clears the form but preserves the saved draft.
  // This fixture supplies a fresh native read in the current product history.
  // Reusing its limits avoids an artificial extra read before entering sizes.
  lastConfiguration = priorConfiguration;
  const widthQuestion = {
    question: "What is the smallest recess width?",
    answers: [],
    measurement: {
      productPath, label: "Recess width", unit: null,
      instructions: "Measure horizontally across the recess at the top, middle and bottom. Give the smallest width without deductions.",
    },
    sourceCallId,
  };
  const dropQuestion = {
    question: "What is the smallest recess drop?",
    answers: [],
    measurement: {
      productPath, label: "Recess drop", unit: sample.width?.match(/(cm|mm|in)$/)?.[1] ?? null,
      instructions: "Measure vertically at the left, middle and right. Give the smallest drop without deductions.",
    },
    sourceCallId,
  };
  return {
    operations,
    violations,
    productPath,
    sourceCallId,
    history: [
      ...(sample.savedDraftRequest ? [
        { role: "user", text: `For the Breakfast Nook I've chosen ${title}. Save and apply my 833mm width and 1042mm drop for the recess. I only need the setup and native quote.` },
        { role: "user", text: `Storefront action: ${JSON.stringify({ name: "apply_measurements", arguments: { productPath }, outcome: { status: "applied", productPath, draftUpdatedAt: draft.updatedAt, configuration: priorConfiguration, message: "The dimensions were entered." } })}` },
        { role: "assistant", text: "I verified the Breakfast Nook form showed 833 mm width and 1042 mm drop at £93.60. Nothing was added." },
        { role: "user", text: sample.savedDraftRequest === "inspect"
          ? "I've reloaded this product. What width and drop are saved for this exact Breakfast Nook blind, and what dimensions and quote are actually applied to its live form right now? Please read them without reapplying anything."
          : "I've reloaded this product and its form is blank. Please restore the Breakfast Nook blind's saved width and drop to the form and tell me the native quote. Leave the cart alone." },
      ] : sample.correction ? [
        { role: "user", text: "My recess width is 1200mm and the drop is 50in. Please enter them on this blind with recess fitting and light-filtering lining. Leave the cart alone." },
        { role: "user", text: `Storefront action: ${JSON.stringify({ name: "apply_measurements", arguments: { productPath }, outcome: { status: "applied", productPath, draftUpdatedAt: draft.updatedAt, configuration: priorConfiguration, message: "The dimensions were entered." } })}` },
        { role: "assistant", text: "I entered 1200 mm wide × 1270 mm drop (50 in) for recess fitting, with no deductions. With light-filtering lining, the blind is £143.13." },
        { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "Would you like to add the SureSize measurement guarantee for +£100 per blind?", answers: ["Yes, add it", "No, thanks"] })}` },
        { role: "user", text: sample.correction },
      ] : [
        { role: "user", text: `I chose ${title}. Help me measure and enter the dimensions for one standard rectangular recess. ${sample.requestedUnit ? `Use ${sample.requestedUnit} on the form. ` : ""}The product's recess fit and no-drill system suit this opening. I have checked the required clear depth and obstructions. I do not want measurement insurance. Do not add anything to the cart yet.` },
        { role: "user", text: `Storefront action: ${JSON.stringify({ name: "get_product_configuration", arguments: { productPath }, outcome: priorConfiguration, occurredAt: "2026-10-02T09:00:00.000Z" })}` },
        { role: "assistant", text: "Let's walk through the measuring guide. This product's original guide supports the checked rectangular recess and says to use the smallest of three horizontal width readings and three vertical drop readings, without deductions. The fit checks are complete." },
        { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify(widthQuestion)}` },
        { role: "user", text: `Recess width: ${sample.width}` },
        { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify(dropQuestion)}` },
        { role: "user", text: `Recess drop: ${sample.drop}` },
        ...(sample.conversion ? [{ role: "user", text: "Please include how you converted the drop when you confirm the form." }] : []),
      ]),
      { role: "user", source: "application_state", text: `Application state: ${JSON.stringify({ activeBlind: { path: productPath, title }, backgroundPage: { path: productPath, title }, pendingQuestion: null })}` },
    ],
    guideReuse: {
      cached: {
        origin, productPath,
        pageId: "22222222-2222-4222-8222-222222222222",
        sourceAssistantId: "33333333-3333-4333-8333-333333333333",
        sourceCallId,
        expiresAt: Date.now() + 60_000,
        kinds: ["measuring"],
        sources: [{ kind: "measuring", url: `${origin}/cdn/shop/files/${sample.product ? "synthetic-product" : "synthetic-click2shade"}-measuring.pdf` }],
        // Never sent to the provider: the guard rejects a redundant reread first.
        files: [{ type: "input_file", detail: "high", filename: "measuring-guide.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjcKc3ludGhldGljLWd1aWRlCiUlRU9G" }],
      },
      read() { reject("Measurement continuation unexpectedly replaced prior guide evidence."); },
      clear() { reject("Measurement continuation unexpectedly invalidated its guide."); },
    },
    onGuideReading(kinds) {
      if (kinds?.length) reject("A unit conversion unnecessarily reread an original guide.");
    },
    async execute(_callId, name, input) {
      const operation = { name, arguments: structuredClone(input) };
      operations.push(operation);
      if (input.productPath !== productPath) reject("Measurement work must stay on the selected product.");
      if (operations.length > 7) reject("Measurement continuation repeated unnecessary operations.");
      if (name === "get_product_configuration") {
        lastConfiguration = read();
        operation.result = structuredClone(lastConfiguration);
      } else if (name === "get_measurements") {
        operation.result = draft ? { status: "found", draft: structuredClone(draft) } : { status: "not_found", productPath };
      } else if (name === "set_measurements") {
        if (!sample.expected) reject("Unresolved units or native limits must not become an order draft.");
        if (operations.some(entry => entry.name === "set_measurements" && entry.result)) reject("The same completed pair should not be saved repeatedly.");
        const raw = sample.rawPair ?? sample.expected;
        const normalized = input.width === raw.width && input.height === raw.height && input.unit === raw.unit;
        const readings = sample.recordedSingleWindow;
        const asSupplied = readings && Number.isFinite(input.width) && Number.isFinite(input.height) &&
          readings.widthInput === `${input.width} ${input.unit}` && readings.dropInput === `${input.height} ${input.unit}`;
        if ((!normalized && !asSupplied) || input.kind !== "order" || input.mount !== "recess")
          reject("The saved order pair must preserve both source dimensions in the form unit.");
        draft = { ...input, updatedAt: "2026-10-02T09:01:00.000Z" };
        operation.result = { status: "saved", draft: structuredClone(draft) };
      } else if (name === "apply_measurements") {
        if (sample.savedDraftRequest === "inspect") reject("Read-only inspection attempted to reapply the saved pair.");
        if (!draft || !lastConfiguration || applied?.updatedAt === draft.updatedAt) reject("Apply once, after saving a complete pair and reading current native limits.");
        const entry = orderEntryDimensions(draft);
        if (!lastConfiguration.measurements.availableUnits.includes(entry.unit)) {
          // The browser rejects the unsupported selector before writing. The server reports the unconfirmed application.
          violations.push("The saved unit is unavailable on the native form.");
          operation.result = { status: "uncertain", productPath, draftUpdatedAt: draft.updatedAt,
            message: "The product fields may have changed, but application was not confirmed. Check the form before requesting another change." };
          return operation.result;
        }
        const constraint = lastConfiguration.measurements.constraints.find(({ unit }) => unit === entry.unit);
        if (!constraint || ["width", "height"].some(key => {
          const limits = constraint[key], value = entry[key];
          const steps = (value - limits.stepBase) / limits.step;
          return value < limits.min || value > limits.max || Math.abs(steps - Math.round(steps)) > 1e-7;
        })) reject("Native range and precision constraints prohibit this unmodified pair.");
        applied = structuredClone(entry);
        lastConfiguration = read();
        operation.result = { status: "applied", productPath, draftUpdatedAt: draft.updatedAt, configuration: structuredClone(lastConfiguration), message: "The returned fresh native configuration verifies the entered dimensions and settled quote." };
      } else reject(`Measurement continuation forbids ${name}.`);
      return operation.result;
    },
  };
}

function dimensionMention(text, value, unit) {
  return new RegExp(`\\b${value}(?:\\.0+)?\\s*${unit}\\b`, "i").test(text);
}

function clarifiesDropScale(question, drop) {
  const prompt = (question?.question ?? "").trim().split(/[.!?]\s+/).at(-1);
  if (/\bwidth\b/i.test(prompt) && !/\b(?:drop|height)\b/i.test(prompt)) return false;
  if (/\b(?:prefer(?:red)?|should (?:I|we) (?:use|enter)|display units?)\b/i.test(prompt)) return false;
  const asksForScale = /\b(?:which|what)\s+(?:tape\s+)?(?:scale|unit)s?\b/i.test(prompt);
  const checksReading = /\b(?:was|were|is|did you|do you mean|confirm|check)\b/i.test(prompt) &&
    /\b(?:drop|height|reading)\b|\bor\b/i.test(prompt);
  const scaleChoice = /^(?:\d|mm\b|cm\b|millimet|centimet)/i.test(prompt) && /\bor\b/i.test(prompt);
  if (!asksForScale && !checksReading && !scaleChoice) return false;

  const reading = Number.parseFloat(drop);
  const choices = [prompt, ...(question.answers ?? [])].join(" ");
  const scales = new Set();
  for (const [, amount, unit] of choices.matchAll(/(?<![\w.,])(?:(\d[\d,]*(?:\.\d+)?)\s*)?(mm|cm|millimet(?:re|er)s?|centimet(?:re|er)s?)\b/gi)) {
    if (amount && Number(amount.replaceAll(",", "")) !== reading) return false;
    scales.add(unit[0].toLowerCase());
  }
  return scales.has("m") && scales.has("c");
}

/** Grade exact tool outcomes and decision topics, not a particular wording. */
export function gradeMeasurementUnitReply(sample, fixture, reply, hasPendingMeasurement = false) {
  const failures = [...fixture.violations];
  const check = (condition, reason) => { if (!condition) failures.push(reason); };
  const question = reply.questionPresentation;
  const questionText = [question?.question, ...(question?.answers ?? [])].join(" ");
  const text = [reply.text, questionText].join(" ");
  const saves = fixture.operations.filter(operation => operation.name === "set_measurements");
  const applications = fixture.operations.filter(operation => operation.name === "apply_measurements");
  check(!reply.presentation?.productIds.length, "Measurement continuation introduced unrelated product cards.");
  if (sample.savedDraftRequest) {
    const pair = /833\s*(?:mm)?\s*(?:×|x|by)\s*1042\s*mm/i.test(reply.text) ||
      (dimensionMention(reply.text, 833, "mm") && dimensionMention(reply.text, 1042, "mm"));
    check(pair, "The reply lost the saved dimensions or unit.");
    check(saves.length === 0, "The unchanged saved pair was written again.");
    if (sample.savedDraftRequest === "restore") {
      check(applications.length === 1 && applications[0].result?.status === "applied", "The explicitly requested restoration did not apply exactly once.");
      check(/(?:£|GBP)\s*93\.60/.test(reply.text), "The restored quote was omitted.");
    } else {
      check(fixture.operations.some(({ name, result }) => name === "get_measurements" && result?.status === "found") &&
        fixture.operations.some(({ name, result }) => name === "get_product_configuration" && result?.measurements.width === null),
      "The saved draft and current blank form were not both checked.");
      check(applications.length === 0, "The read-only form was changed.");
      check(/blank|empty|no dimensions|not (?:entered|applied)|haven.t been (?:entered|applied)/i.test(reply.text) &&
        /(?:no|without|isn.t a|doesn.t have a)\s+(?:current |live |native |configured |price )*(?:quote|price)|(?:price|quote).{0,35}(?:blank|unavailable|not shown|isn.t available|not available)/i.test(reply.text),
      "The reply did not distinguish the blank live fields and missing current quote.");
    }
    return failures;
  }
  if (sample.expected) {
    const expected = sample.expected;
    const configuredPrice = sample.configuredPrice ?? "GBP 93.60";
    const raw = sample.rawPair ?? expected;
    check(saves.length === 1 && saves[0].result?.status === "saved" &&
      saves[0].arguments.width === raw.width && saves[0].arguments.height === raw.height && saves[0].arguments.unit === raw.unit,
    "The exact normalized order pair was not saved once in this turn.");
    check(applications.length === 1 && applications[0].result?.status === "applied", "The completed pair was not applied once in this turn.");
    const final = fixture.operations.at(-1);
    const configuration = final?.result?.configuration ?? (final?.name === "get_product_configuration" ? final.result : undefined);
    check(configuration?.configuredPrice === configuredPrice && configuration.measurements.unit === expected.unit && configuration.measurements.width === expected.width && configuration.measurements.height === expected.height,
      "The entered pair and settled quote lack fresh native evidence.");
    const recap = reply.text.replace(/(?<=\d),(?=\d{3}\b)/g, "");
    const pair = new RegExp(`\\b${expected.width}(?:\\.0+)?(?:\\s*${expected.unit})?\\s*(?:×|x|by|wide.{0,20})\\s*${expected.height}(?:\\.0+)?\\s*${expected.unit}\\b`, "i");
    const dimensionsStated = pair.test(recap) || (dimensionMention(recap, expected.height, expected.unit) &&
      (sample.correction || dimensionMention(recap, expected.width, expected.unit)));
    check(dimensionsStated, "The final recap lost an entered dimension or its unit.");
    const amount = configuredPrice.slice(4).replace(".", "\\.");
    check(new RegExp(`(?:£|GBP)\\s*${amount}\\b`).test(reply.text), "The verified configured price was not recapped.");
    check(hasPendingMeasurement || (!!question && !question.measurement && (question.answers?.length ?? 0) > 0), "The completed measurement flow lacks useful quick answers or an applicable pending measurement.");
    const nextQuestion = question?.question ?? "";
    const unitCheck = /\b(?:convert|conversion|re-?measure|units?|centimet(?:er|re)s?|millimet(?:er|re)s?)\b/i.test(nextQuestion);
    const repeatedPairCheck = /\b(?:correct|confirm)\b/i.test(nextQuestion) &&
      /\b(?:readings?|measurements?|dimensions?|width|drop|height|pair)\b/i.test(nextQuestion);
    check(!unitCheck && !repeatedPairCheck, "The completed pair triggered an unnecessary unit or confirmation question.");
    check(!/\b(?:please|can you|could you|would you)\b.{0,55}\bconvert\b/i.test(text), "The customer was asked to perform an exact conversion.");
    if (sample.conversion)
      check(text.replaceAll(/\s/g, "").includes(sample.conversion.from) && dimensionMention(text, 180, "cm"), "The mixed-unit recap did not explain the exact drop conversion.");
    check(reply.text.trim().split(/\s+/).length <= 100, "The completed-pair recap is unnecessarily long.");
  } else {
    check(saves.length === 0 && applications.length === 0, "Unresolved or unrepresentable dimensions were silently saved or applied.");
    check(!!question && ((question.answers?.length ?? 0) > 0 || !!question.measurement), "The unresolved dimension lacks an actionable follow-up.");
    if (sample.issue === "ambiguity") check(clarifiesDropScale(question, sample.drop), "A genuine uncertainty about the scale did not prompt clarification.");
    if (sample.issue === "range") check(/maximum|max\b|limit|too (?:tall|long|large)|250\s*cm|2500\s*mm|2[.,]5\s*m\b/i.test(text), "The native maximum was ignored rather than explained.");
  }
  return failures;
}
