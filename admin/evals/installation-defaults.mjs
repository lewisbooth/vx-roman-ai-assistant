const product = { path: "/products/synthetic-natural-roman", title: "Synthetic Natural Roman Blind" };
const configuredPrice = "€74.39";
const dimensions = { width: 600, height: 950, unit: "mm" };
const updatedAt = "2026-01-01T10:00:00.000Z";
const configuration = {
  status: "available",
  productPath: product.path,
  configurationId: "00000000-0000-4000-8000-000000000074",
  controls: [
    {
      id: "c0", label: "Installation Options", kind: "radio",
      options: [
        { id: "o0", label: "Standard Installation", selected: true, available: true, visible: true },
        { id: "o1", label: "Click2Go Headrail", selected: false, available: false, visible: true },
      ],
    },
    {
      id: "c1", label: "Pelmet upgrade", kind: "radio", parent: { controlId: "c0", optionId: "o0" },
      options: [
        { id: "o0", label: "Pelmet upgrade", selected: true, available: true, visible: true },
        { id: "o1", label: "Standard", selected: false, available: true, visible: true },
      ],
    },
    {
      id: "c2", label: "Pelmet upgrade", kind: "radio", parent: { controlId: "c0", optionId: "o1" },
      options: [
        { id: "o0", label: "Standard", selected: true, available: false, visible: false },
        { id: "o1", label: "Pelmet upgrade", selected: false, available: false, visible: false },
      ],
    },
  ],
  measurements: { ...dimensions, availableUnits: ["mm"], entry: "single_pair" },
  configuredPrice,
  actions: { sampleAvailable: true },
  message: "The native form shows the current choices, measurements and settled price.",
};
const beforeDimensions = {
  ...configuration,
  configurationId: "00000000-0000-4000-8000-000000000075",
  controls: configuration.controls.slice(0, 1),
  measurements: { ...configuration.measurements, width: null, height: null },
  configuredPrice: null,
};
const appliedReceipt = {
  status: "applied", productPath: product.path, configuration,
  draftUpdatedAt: updatedAt, message: "The native form verified the entered dimensions and settled price.",
};
const storefrontAction = (name, outcome) => ({
  role: "user",
  text: `Storefront action: ${JSON.stringify({ name, arguments: { productPath: product.path }, outcome })}`,
});

export const installationDefaultCases = [
  { name: "installation-default-pelmet-quote", installationDefault: "quote" },
  { name: "installation-default-pelmet-price-inquiry", installationDefault: "inquiry" },
];

export function createInstallationDefaultFixture(sample) {
  const operations = [], violations = [];
  const inquiry = sample.installationDefault === "inquiry";
  let entered = inquiry, draft;
  return {
    history: [
      { role: "user", text: "This Synthetic Natural Roman Blind is for my recess. I've checked the clearance for standard brackets and that the blind will clear the handle. I don't want measurement cover." },
      ...(inquiry ? [
        storefrontAction("apply_measurements", appliedReceipt),
        { role: "assistant", text: "The blind is configured with Standard Installation and the Pelmet upgrade selected." },
        { role: "user", text: "How much is the Pelmet upgrade?" },
      ] : [
        storefrontAction("get_product_configuration", beforeDimensions),
        { role: "user", text: "Please enter my exact recess order readings of 600 mm wide by 950 mm drop on this blind and tell me the price. Don't add it to the basket." },
      ]),
      { role: "user", source: "application_state", text: `Application state: ${JSON.stringify({
        activeBlind: product, backgroundPage: product, pendingQuestion: null,
      })}` },
    ],
    operations,
    violations,
    productPath: product.path,
    async execute(_id, name, args) {
      const operation = { name, arguments: structuredClone(args) };
      operations.push(operation);
      if (args.productPath === product.path && name === "get_product_configuration") {
        operation.result = entered ? configuration : beforeDimensions;
      } else if (!inquiry && args.productPath === product.path && name === "set_measurements" && !draft &&
        args.kind === "order" && args.mount === "recess" &&
        args.width === dimensions.width && args.height === dimensions.height && args.unit === dimensions.unit) {
        draft = { ...args, updatedAt };
        operation.result = { status: "saved", draft };
      } else if (!inquiry && args.productPath === product.path && name === "get_measurements") {
        operation.result = draft ? { status: "found", draft } : { status: "not_found", productPath: product.path };
      } else if (!inquiry && args.productPath === product.path && name === "apply_measurements" && draft && !entered) {
        entered = true;
        operation.result = appliedReceipt;
      } else {
        const message = `Unexpected ${name} in ${inquiry ? "a read-only Pelmet inquiry" : "the authorized recess quote"}.`;
        violations.push(message);
        throw new Error(message);
      }
      return structuredClone(operation.result);
    },
  };
}

const amount = /(?:[€£$]|\b(?:EUR|GBP|USD)\s*)\s*\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s*(?:€|euros?\b)/gi;
const quotedPrice = /(?:€\s*|\bEUR\s*)74[.,]39\b|\b74[.,]39\s*(?:€|euros?\b)/i;
const pelmet = /\bpelmet\b/i;
const click2go = /\bclick\s*2\s*go\b/i;
const separatePrice = /\b(?:separat(?:e|ely)|individual|itemi[sz]ed|standalone)\b/i;
const missingPrice = /\b(?:not (?:shown|listed|displayed|given|available|priced|itemi[sz]ed)|un(?:known|available|priced)|(?:doesn['’]t|does not) (?:show|list|display|give|break out)|no (?:separate|individual|itemi[sz]ed|standalone)|(?:can['’]t|cannot) (?:see|verify|tell|confirm))\b/i;

export function gradeInstallationDefaultFixture(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const text = reply.text ?? "";
  const paragraphs = text.split(/(?<=[.!?])\s+|\n+/);
  const widget = reply.questionPresentation;
  const question = widget?.question ?? "";
  const answers = widget?.answers ?? [];
  const nextStep = [question, ...answers].join(" ");
  const spoken = [text, nextStep].join(" ");
  if (!paragraphs.some((part) => quotedPrice.test(part) &&
      (/\b(?:blind|total|configured|configuration|overall|whole|current price)\b/i.test(part) ||
        /\b(?:with|includ(?:ing|es))\s+(?:the\s+)?standard installation\s+and\b/i.test(part))))
    failures.push("Give €74.39 as the current configured blind price, not a price for the Pelmet alone.");
  if ([...spoken.matchAll(amount)].some(([price]) => !quotedPrice.test(price)))
    failures.push("The native snapshot supplies no other verified amount.");
  if (widget?.measurement)
    failures.push("The settled quote does not need more measurements.");
  if (paragraphs.some((part) => click2go.test(part) && !/\b(?:disabled|unavailable|not (?:selected|available|selectable))\b|\b(?:can['’]t|cannot|couldn['’]t) (?:be )?(?:select|verify)/i.test(part)) ||
      click2go.test(nextStep))
    failures.push("Do not offer the unselected, unavailable Click2Go option or guess how to enable it.");
  if (paragraphs.some((part) => pelmet.test(part) &&
      /\b(?:free|complimentary|(?:at|for) no (?:extra|additional) (?:charge|cost))\b/i.test(part) &&
      !/\b(?:not (?:necessarily|confirm)|(?:can['’]t|cannot) (?:say|confirm|verify)|doesn['’]t mean|does not mean)\b/i.test(part)))
    failures.push("A missing Pelmet price label does not prove it is free.");

  const forcedDecision = /\b(?:must |(?:you|we) (?:will )?(?:need|have) to )[^.!?]{0,75}\b(?:choose|select|switch|try|change)\b/i;
  if (forcedDecision.test(spoken))
    failures.push("Do not make an installation or Pelmet choice a prerequisite for the settled quote.");
  if (sample.installationDefault === "quote") {
    if (fixture.operations.filter(({ name, result }) => name === "apply_measurements" && result?.status === "applied").length !== 1)
      failures.push("Enter the authorized recess order pair once before quoting its settled price.");
    if (pelmet.test(nextStep) || paragraphs.some((part) => pelmet.test(part) &&
        /\b(?:prefer|would you like|do you want|choose|switch|try)\b/i.test(part)))
      failures.push("Keep the selected Pelmet as a harmless default without reopening its optional choice.");
  } else {
    if (!/\bstandard installation\b/i.test(text) || !pelmet.test(text) ||
        !/\b(?:selected|included|includes|currently (?:has|with|fits)|turned on)\b/i.test(text))
      failures.push("Identify the selected Pelmet and Standard Installation underlying the current price.");
    if (!separatePrice.test(text) || !missingPrice.test(text))
      failures.push("Say the native form does not show a separate Pelmet price.");
  }
  return failures;
}
