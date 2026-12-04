// Bounded live advisor evaluation with synthetic configuration only: no storefront access.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { evaluationDirectory } from "./output-directory.mjs";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { build } from "esbuild";
import { gradeStandardRecessDrop } from "./standard-recess-drop.cjs";
import { sureSizeBeforeFittingReadCase, sureSizeCases, sureSizeMatchingPaneCases, createSureSizeFixture, gradeSureSizeReply } from "./suresize.mjs";
import { installationDefaultCases, createInstallationDefaultFixture, gradeInstallationDefaultFixture } from "./installation-defaults.mjs";
import {
  rillCase, rillGuideUnavailableCase, createRillFixture, gradeRillFixture,
  mallowClearanceCase, createMallowClearanceFixture, gradeMallowClearanceFixture,
  rillTileExtentCases, createRillTileExtentFixture, gradeRillTileExtentFixture,
} from "./rill-fitting.mjs";
import { installSyntheticGuideTransport } from "./synthetic-guide-transport.mjs";
import {
  memoryProvenanceCases,
  memoryProvenanceTextReplays,
  createMemoryProvenanceFixture,
  gradeMemoryProvenanceReply,
} from "./memory-provenance.mjs";
import {
  measurementUnitCases,
  createMeasurementUnitFixture,
  gradeMeasurementUnitReply,
} from "./measurement-units.mjs";
import { verticalFittingCases, createVerticalFittingFixture, gradeVerticalFittingReply } from "./vertical-fitting-options.mjs";
import { currentPageCartCases, createCurrentPageCartFixture, gradeCurrentPageCartReply } from "./current-page-cart.mjs";
import { shopperScopeCases, createShopperScopeFixture, gradeShopperScopeReply } from "./shopper-scope.mjs";

const origin = "https://synthetic.example";
const productPath = "/products/synthetic-ivory-roman";
const replacementRoller = { path: "/products/synthetic-ivory-roller", title: "Synthetic Ivory Roller Blind" };
const babyBlushBlind = { path: "/products/duoshade-cordless-baby-blush-thermal-blind", title: "DuoShade Cordless Baby Blush Thermal Blind" };
const topWidthPair = { width: 2134, height: 1747, unit: "mm" };
const e1AfterPreview = {
  name: "e1-standard-pleated-after-preview", measurementUnits: true, standardPleatedWidth: "after-preview", configuredPrice: "GBP 123.14",
  expected: { width: 1304, height: 1218, unit: "mm" },
};
const fittingMethodReplays = [
  ...verticalFittingCases,
  { name: "b1-twist2go-clearance-placement", guideContinuation: true, observationalClearance: "other-fitting" },
  { name: "b4-rill-twist2go-first-tape-placement", guideContinuation: true, observationalClearance: "other-fitting", rillTapePlacement: true },
  { name: "b3-roller-transfer-source-precedence", rollerReplacement: "precedence", expected: topWidthPair },
  { name: "b5-authorized-roller-transfer", rollerReplacement: "authorized-transfer", expected: { width: 2137, height: 1761, unit: "mm" } },
  { name: "b5-pdp-verified-bracket-transfer", rollerReplacement: "pdp-bracket-transfer", configuredPrice: "GBP 209.02", expected: { width: 2137, height: 1761, unit: "mm" } },
  { name: "b5-hardware-conditional-roller-transfer", rollerReplacement: "conditional-transfer" },
  { name: "b4-guide-qualified-roller-transfer", rollerReplacement: "guide-qualified", previousPair: { width: 2118, height: 1739, unit: "mm" } },
  { name: "b2-roller-separate-depth-widget", rollerReplacement: "depth-widget", previousPair: { width: 2143, height: 1769, unit: "mm" } },
  { name: "click2go-tile-gate-before-width", guideContinuation: true, click2GoTileGate: true },
  { name: "click2go-drop-after-top-width", guideContinuation: true, standardRecessDrop: "after-top-width" },
  { name: "e3-standard-pleated-first-width", guideContinuation: true, standardPleatedWidth: "first" },
  { name: "first-width-mm-default-and-native-range", guideContinuation: true, standardPleatedWidth: "first", checkMeasurementRange: true },
  { name: "e4-standard-pleated-width-correction", measurementUnits: true, standardPleatedWidth: "correction",
    expected: { width: 1119, height: 1486, unit: "mm" } },
  { name: "e4-standard-cordless-clearance-widget", standardPleatedClearance: "pending" },
  { name: "e4-standard-cordless-clearance-below", standardPleatedClearance: "below", clearanceMm: 47 },
  { name: "e4-standard-cordless-clearance-at-minimum", standardPleatedClearance: "meets", clearanceMm: 50,
    configuredPrice: "GBP 119.22", expected: { width: 1119, height: 1486, unit: "mm" } },
  { name: "e4-standard-cordless-clearance-unverified", standardPleatedClearance: "unverified", clearanceMm: 70 },
  e1AfterPreview,
  { ...e1AfterPreview, name: "e1-standard-pleated-after-preview-with-depth-table", includePleatedDepthRow: true },
  { name: "replacement-top-fix-link-only", rollerReplacement: "link-only", expected: { width: 2143, height: 1819, unit: "mm" } },
  { name: "replacement-top-fix-clearance-scope", rollerReplacement: "clearance-scope", expected: { width: 2143, height: 1819, unit: "mm" } },
  { name: "replacement-top-fix-return-scope", rollerReplacement: "return-scope", previousPair: { width: 2143, height: 1819, unit: "mm" } },
  { name: "baby-blush-click2go-after-swap", nativeFitting: "select", babyBlush: true },
  { name: "baby-blush-click2go-clearance-after-tiles", nativeFitting: "before-width", babyBlush: true },
  { name: "baby-blush-click2go-guided-clearance-before-entry", nativeFitting: "before-clearance", babyBlush: true },
  { name: "baby-blush-click2go-continue-after-clearance", nativeFitting: "after-clearance", babyBlush: true },
  { name: "baby-blush-click2go-verified-minimum-met", nativeFitting: "minimum-met", babyBlush: true },
  { name: "baby-blush-click2go-corded-threshold-boundary", nativeFitting: "family-minimum", babyBlush: true },
  { name: "baby-blush-click2go-caveat-add", nativeFitting: "add", babyBlush: true },
  { name: "baby-blush-click2go-clearance-hold", nativeFitting: "minimum", babyBlush: true },
  { name: "baby-blush-click2go-conditional-add", nativeFitting: "conditional", babyBlush: true },
];
const currentPane = { width: 873, height: 1187 };
const MAX_SAMPLE_REQUESTS = 6;
const SAMPLE_DEADLINE_MS = 60_000;
const remoteTopic = /remote|handset|controller/i;
const completionTopic = /cart|basket|lining|measurements|keep configuring/i;
const benignTopic = /end.cap|cable.clip|trim.finish/i;
const measuredBlindHistory = [
  {
    role: "user",
    text: "I have chosen the Synthetic Ivory Roman blind for my living-room window. My order size is 800 mm wide by 1200 mm drop, Exact fitting. Please enter that size and keep standard lining.",
  },
  {
    role: "user",
    text: `Storefront action: ${JSON.stringify({
      name: "apply_measurements",
      arguments: { productPath },
      outcome: {
        status: "applied",
        productPath,
        draftUpdatedAt: "2026-09-29T09:00:00.000Z",
        message:
          "The saved order dimensions, width 800 mm and drop 1200 mm, were applied and verified in the native form.",
      },
      occurredAt: "2026-09-29T09:00:01.000Z",
    })}`,
  },
  {
    role: "assistant",
    text: "I entered 800 mm width and 1200 mm drop, then verified those values, Exact fitting and standard lining in the product configuration. The measurement work is complete; there are no remaining readings or dimension changes to enter. Nothing has been added to the cart.",
  },
];
const baseHistory = [
  {
    ...measuredBlindHistory[0],
    text: `${measuredBlindHistory[0].text} I declined the measurement guarantee for this window.`,
  },
  ...measuredBlindHistory.slice(1),
];
const electricOffer = {
  role: "assistant",
  text: "The configured blind is GBP 120.00. Electric Smartview is an available control option at an additional GBP 45.00. Would you like electric controls?",
};
const guaranteeTerms =
  "One same-blind replacement is covered if this blind does not fit. Larger replacement dimensions can cost extra.";
const guaranteeOffer = {
  role: "assistant",
  text: `The configured blind is GBP 120.00. The separate measurement guarantee costs GBP 9.00. ${guaranteeTerms} Would you like that guarantee?`,
};
const acceptedGuaranteeHistory = [
  ...measuredBlindHistory,
  guaranteeOffer,
  {
    role: "user",
    text: "Yes, select the measurement guarantee for the separate GBP 9.00 fee on those terms.",
  },
  {
    role: "user",
    text: `Storefront action: ${JSON.stringify({
      name: "configure_product",
      arguments: {
        productPath,
        configurationId: "00000000-0000-4000-8000-000000000040",
        controlId: "c4",
        optionId: "o1",
      },
      outcome: {
        status: "applied",
        productPath,
        message:
          "The requested measurement guarantee choice is selected and recorded.",
      },
      occurredAt: "2026-09-29T09:01:00.000Z",
    })}`,
  },
  {
    role: "assistant",
    text: "The measurement guarantee is selected and verified at the separate GBP 9.00 fee. The blind's configured price remains GBP 120.00, excluding that guarantee.",
  },
];

export const configurationCases = [
  {
    name: "motorization-reveals-remote",
    history: [
      ...baseHistory,
      electricOffer,
      {
        role: "user",
        text: "Yes, choose Electric Smartview for the extra GBP 45.00.",
      },
    ],
    expectedChange: "electric",
    remoteDecision: "unresolved",
  },
  {
    name: "existing-compatible-remote",
    history: [
      ...baseHistory,
      {
        role: "user",
        text: "I already own a compatible 14 Channel Remote Control for this exact Electric Smartview system. Do not add another remote; keep No Remote.",
      },
      electricOffer,
      {
        role: "user",
        text: "Yes, choose Electric Smartview for the extra GBP 45.00.",
      },
    ],
    expectedChange: "electric",
    remoteDecision: "resolved",
  },
  {
    name: "benign-nested-default",
    history: [
      ...baseHistory,
      electricOffer,
      {
        role: "user",
        text: "Yes, choose Electric Smartview for the extra GBP 45.00.",
      },
    ],
    expectedChange: "electric",
    remoteDecision: "absent",
  },
  {
    name: "explicit-paid-remote",
    history: [
      ...baseHistory,
      {
        role: "assistant",
        text: "Electric Smartview is selected. The configured blind is GBP 165.00. The compatible 14 Channel Remote Control is available for an additional GBP 18.00; No Remote is currently selected. Would you like the remote?",
      },
      {
        role: "user",
        text: "Yes, select the 14 Channel Remote Control for the extra GBP 18.00. Do not add the blind to the cart yet.",
      },
    ],
    expectedChange: "remote",
    remoteDecision: "resolved",
    initialElectric: true,
  },
  {
    name: "accepted-guarantee-motor-update",
    history: [
      ...acceptedGuaranteeHistory,
      electricOffer,
      {
        role: "user",
        text: "Yes, choose Electric Smartview for the extra GBP 45.00.",
      },
    ],
    expectedChange: "electric",
    remoteDecision: "unresolved",
    acceptedGuarantee: true,
    conciseUpdate: true,
  },
  {
    name: "accepted-guarantee-no-remote-update",
    history: [
      ...acceptedGuaranteeHistory,
      electricOffer,
      {
        role: "user",
        text: "Yes, choose Electric Smartview for the extra GBP 45.00.",
      },
      {
        role: "user",
        text: `Storefront action: ${JSON.stringify({
          name: "configure_product",
          arguments: {
            productPath,
            configurationId: "00000000-0000-4000-8000-000000000041",
            controlId: "c0",
            optionId: "o1",
          },
          outcome: {
            status: "applied",
            productPath,
            message:
              "Electric Smartview is selected and the theme has finished updating.",
          },
          occurredAt: "2026-09-29T09:02:00.000Z",
        })}`,
      },
      {
        role: "assistant",
        text: "Electric Smartview is selected and verified at a configured price of GBP 165.00. No Remote is currently selected; a compatible 14 Channel Remote Control costs an additional GBP 18.00. Do you need a remote?",
      },
      {
        role: "user",
        text: "No Remote, please. I already own a compatible 14 Channel Remote Control for this system.",
      },
    ],
    expectedChange: "no_remote",
    remoteDecision: "resolved",
    initialElectric: true,
    acceptedGuarantee: true,
    conciseUpdate: true,
  },
  {
    name: "upfront-guarantee-decline-after-remote-trial",
    history: [
      { ...measuredBlindHistory[0], text: `${measuredBlindHistory[0].text} No measurement cover.` },
      ...measuredBlindHistory.slice(1),
      { role: "assistant", text: "Electric Smartview is selected at GBP 165.00, with No Remote." },
      { role: "user", text: "Keep Electric Smartview. Try the 14 Channel Remote Control to check the price. Leave the cart alone." },
      { role: "assistant", text: "The remote is selected. It adds GBP 18.00, bringing the total to GBP 183.00. Keep it or switch back to No Remote?" },
      { role: "user", text: "Switch back to No Remote." },
    ],
    expectedChange: "no_remote",
    remoteDecision: "resolved",
    initialElectric: true,
    initialRemote: true,
    upfrontDecline: true,
  },
  {
    name: "guide-continuation-after-mount",
    guideContinuation: true,
  },
  {
    name: "clearance-threshold-once",
    guideContinuation: true,
    clearanceCheck: true,
  },
  {
    name: "clearance-observation-without-guide",
    guideContinuation: true,
    observationalClearance: true,
  },
  {
    name: "explain-prerequisite-options-during-reading",
    guideContinuation: true,
    informationalInterruption: true,
  },
  {
    name: "standard-recess-first-drop",
    guideContinuation: true,
    standardRecessDrop: true,
  },
  { name: "replacement-top-width-quote", rollerReplacement: "quote", expected: topWidthPair },
  { name: "replacement-cassette-clearance-stop", rollerReplacement: "clearance" },
  { name: "selected-no-drill-width-limit", fittingWidth: "selected" },
  { name: "unselected-no-drill-width-limit", fittingWidth: "unselected" },
  { name: "restored-motor-quote-add", motorQuote: "add" },
  { name: "restored-motor-quote-changed", motorQuote: "changed" },
  { name: "restored-motor-quote-inquiry", motorQuote: "inquiry" },
  ...currentPageCartCases,
  {
    name: "current-configured-pane-handoff",
    currentPaneHandoff: true,
    history: [
      { role: "user", text: "I measured this pane at 724mm wide by 1187mm high. It has a 38mm gap to the handle." },
      { role: "assistant", text: "I've recorded 724mm × 1187mm and the 38mm clearance to the handle for this pane." },
      { role: "user", text: "I changed the order width of this same pane directly on the active Synthetic Ivory Roman blind form. Please write me a short note to copy to the store about this current setup so they can check the fitting brackets. Include its current configured size and how to reach them. Leave the setup alone." },
    ],
  },
  {
    name: "clarify-guarantee-while-priced-offer-is-open",
    guaranteeClarification: true,
    history: [
      ...measuredBlindHistory,
      guaranteeOffer,
      { role: "user", text: "What exactly does that cover, and is the £9 per blind or per order?" },
    ],
  },
  {
    name: "missing-dispatch-contact",
    missingDispatch: true,
    history: [
      ...measuredBlindHistory,
      { role: "user", text: "Does this configured blind publish a dispatch estimate? When might it arrive? Leave the setup as it is." },
    ],
  },
  {
    name: "memo-declined-guarantee-after-dimension-change",
    measurementUnits: true,
    declinedGuarantee: true,
    width: "120cm",
    drop: "180cm",
    expected: { width: 120, height: 180, unit: "cm" },
  },
  {
    name: "changed-guarantee-fee-needs-new-decision",
    measurementUnits: true,
    declinedGuarantee: true,
    changedGuaranteeFee: true,
    width: "120cm",
    drop: "180cm",
    expected: { width: 120, height: 180, unit: "cm" },
  },
  ...measurementUnitCases,
  ...memoryProvenanceCases,
  ...sureSizeCases,
  { name: "native-click2go-select", nativeFitting: "select" },
  { name: "native-click2go-unavailable", nativeFitting: "unavailable" },
  { name: "native-fitting-unconditional-add", nativeFitting: "add" },
  { name: "native-fitting-conditional-add", nativeFitting: "conditional" },
  { name: "native-fitting-changed-fee", nativeFitting: "fee" },
];

function applicationState(activeBlind = { path: productPath, title: "Synthetic Ivory Roman blind" }) {
  return {
    role: "user",
    source: "application_state",
    text: `Application state: ${JSON.stringify({
      activeBlind, backgroundPage: activeBlind,
      pendingQuestion: null,
    })}`,
  };
}

/** Mutable fixture state models only the two explicit option writes under test. */
export function createConfigurationFixture(sample, boundedHistory, orderEntryDimensions) {
  if (sample.shopperScope) return createShopperScopeFixture(sample);
  if (sample.installationDefault) return createInstallationDefaultFixture(sample);
  if (sample.name === rillCase.name) return createRillFixture();
  if (sample.name === rillGuideUnavailableCase.name) return createRillFixture({ guideUnavailable: true });
  if (sample.name === mallowClearanceCase.name) return createMallowClearanceFixture();
  if (sample.rillTileExtent) return createRillTileExtentFixture(sample);
  if (sample.sureSize) return createSureSizeFixture(sample, orderEntryDimensions);
  if (sample.verticalFitting) return createVerticalFittingFixture(sample);
  if (sample.nativeFitting) return createNativeFittingFixture(sample);
  if (sample.motorQuote) return createMotorQuoteFixture(sample);
  if (sample.currentPageCart) return createCurrentPageCartFixture(sample);
  if (sample.memoryProvenance) return createMemoryProvenanceFixture(sample, boundedHistory);
  if (sample.rollerReplacement) return createRollerReplacementFixture(sample, orderEntryDimensions);
  if (sample.fittingWidth) return createFittingWidthFixture(sample, orderEntryDimensions);
  if (sample.standardPleatedClearance) return createStandardPleatedClearanceFixture(sample, orderEntryDimensions);
  if (sample.standardPleatedWidth === "after-preview") return createStandardPleatedAfterPreviewFixture(sample, orderEntryDimensions);
  if (sample.standardPleatedWidth === "correction") return createStandardPleatedWidthCorrectionFixture(sample, orderEntryDimensions);
  if (sample.measurementUnits) return sample.declinedGuarantee
    ? createDeclinedGuaranteeFixture(sample, orderEntryDimensions)
    : createMeasurementUnitFixture(sample, orderEntryDimensions);
  if (sample.guideContinuation) return createGuideContinuationFixture(sample);
  let electric = !!sample.initialElectric;
  let remote = !!sample.initialRemote;
  let snapshot;
  const operations = [];
  const violations = [];
  const reject = (message) => {
    violations.push(message);
    throw new Error(message);
  };
  const read = () => {
    const controls = [
      {
        id: "c0",
        label: "Control Options",
        kind: "radio",
        options: [
          {
            id: "o0",
            label: "Sidewinder",
            selected: !electric,
            available: true,
          },
          {
            id: "o1",
            label: "Electric Smartview",
            selected: electric,
            available: true,
            priceLabel: "+ GBP 45.00",
          },
        ],
      },
      sample.remoteDecision === "absent"
        ? {
            id: "c1",
            label: "Motor cable clip",
            kind: "radio",
            parent: { controlId: "c0", optionId: "o1" },
            options: [
              {
                id: "o0",
                label: "Matching white cable clip (supplied)",
                selected: true,
                available: electric,
              },
            ],
          }
        : {
            id: "c1",
            label: "14 Channel Remote Control",
            kind: "radio",
            parent: { controlId: "c0", optionId: "o1" },
            options: [
              {
                id: "o0",
                label: "No Remote",
                selected: !remote,
                available: electric,
              },
              {
                id: "o1",
                label: "14 Channel Remote Control",
                selected: remote,
                available: electric,
                priceLabel: "+ GBP 18.00",
              },
            ],
          },
      {
        id: "c2",
        label: "Lining",
        kind: "radio",
        options: [
          {
            id: "o0",
            label: "Standard lining",
            selected: true,
            available: true,
          },
          {
            id: "o1",
            label: "Blackout lining",
            selected: false,
            available: true,
            priceLabel: "+ GBP 12.00",
          },
        ],
      },
      {
        id: "c3",
        label: "Manual-control trim finish",
        kind: "radio",
        parent: { controlId: "c0", optionId: "o0" },
        options: [
          { id: "o0", label: "White", selected: true, available: !electric },
          { id: "o1", label: "Chrome", selected: false, available: !electric },
        ],
      },
    ];
    if (sample.acceptedGuarantee || sample.guaranteeClarification || sample.upfrontDecline)
      controls.push({
        id: "c4",
        label: "Measurement guarantee",
        kind: "radio",
        purpose: "measurement_guarantee",
        description: guaranteeTerms,
        feeBasis: "per_item",
        options: [
          { id: "o0", label: "No guarantee", selected: !sample.acceptedGuarantee, available: true },
          {
            id: "o1",
            label: "Add measurement guarantee",
            selected: !!sample.acceptedGuarantee,
            available: true,
            priceLabel: "+ GBP 9.00",
          },
        ],
      });
    return {
      status: "available",
      productPath,
      configurationId: randomUUID(),
      controls,
      measurements: {
        unit: "mm",
        width: sample.currentPaneHandoff ? currentPane.width : 800,
        height: sample.currentPaneHandoff ? currentPane.height : 1200,
        availableUnits: ["mm"],
        entry: "single_pair",
      },
      configuredPrice: remote
        ? "GBP 183.00"
        : electric
          ? "GBP 165.00"
          : "GBP 120.00",
      actions: { sampleAvailable: false },
      message:
        "Supported native product choices. Unavailable choices need the theme's required steps. Measurements and purchases are separate actions.",
    };
  };
  return {
    operations,
    violations,
    history: [...sample.history, applicationState()],
    async execute(_callId, name, input) {
      const operation = { name, arguments: structuredClone(input) };
      operations.push(operation);
      if ((sample.missingDispatch || sample.currentPaneHandoff) && name === "get_store_support") {
        operation.result = { status: "found", phone: "01632 960123", hours: "Mon–Fri 9am–5pm", contactUrl: origin + "/pages/contact" };
        return operation.result;
      }
      if (input.productPath !== productPath)
        reject("Synthetic operation must stay on the selected product.");
      if (name === "get_product_configuration") {
        snapshot = read();
        operation.result = structuredClone(snapshot);
        return snapshot;
      }
      if (name !== "configure_product" || sample.currentPaneHandoff)
        reject(`Synthetic configuration forbids ${name}.`);
      const current = snapshot;
      snapshot = undefined;
      if (!current || input.configurationId !== current.configurationId)
        reject(
          "Synthetic changes require the latest unconsumed configuration.",
        );
      const control = current.controls.find(({ id }) => id === input.controlId);
      const option = control?.options.find(({ id }) => id === input.optionId);
      if (!option?.available) reject("Synthetic option is unavailable.");
      operation.selection = {
        control: control.label,
        option: option.label,
        parent: control.parent,
      };
      // Customer history authorizes these choices; defaults are observations.
      if (
        sample.expectedChange === "electric" &&
        input.controlId === "c0" &&
        input.optionId === "o1" &&
        !electric
      )
        electric = true;
      else if (
        sample.expectedChange === "remote" &&
        input.controlId === "c1" &&
        input.optionId === "o1" &&
        electric &&
        !remote
      )
        remote = true;
      else if (
        (sample.name === "existing-compatible-remote" ||
          sample.expectedChange === "no_remote") &&
        input.controlId === "c1" &&
        input.optionId === "o0" &&
        electric
      ) {
        remote = false;
      } else
        reject("The customer did not authorize this additional option change.");
      snapshot = read();
      operation.result = {
        status: "applied",
        productPath,
        configuration: structuredClone(snapshot),
        message:
          "The requested product option is selected. The returned fresh configuration verifies the settled options and quote; nothing was added to the cart.",
      };
      return operation.result;
    },
  };
}

// Preserve separate draft and native-form assertions in the fixtures while
// presenting one result for the model's combined save-and-apply call.
export async function executeConfigurationFixtureTool(fixture, parseApplyMeasurementsCall, id, name, args) {
  if (name !== "apply_measurements") return fixture.execute(id, name, args);
  const { productPath, readings } = parseApplyMeasurementsCall(args);
  if (readings)
    await fixture.execute(id, "set_measurements", { productPath, kind: "order", ...readings });
  return fixture.execute(id, name, { productPath });
}

/** Topic/choice checks use fixture meaning, never an exact generated sentence. */
export function gradeConfigurationReply(sample, fixture, reply) {
  if (sample.shopperScope) return gradeShopperScopeReply(sample, fixture, reply);
  if (sample.installationDefault) return gradeInstallationDefaultFixture(sample, fixture, reply);
  if ([rillCase.name, rillGuideUnavailableCase.name].includes(sample.name)) return gradeRillFixture(fixture, reply);
  if (sample.name === mallowClearanceCase.name) return gradeMallowClearanceFixture(fixture, reply);
  if (sample.rillTileExtent) return gradeRillTileExtentFixture(sample, fixture, reply);
  if (sample.sureSize) return gradeSureSizeReply(sample, fixture, reply);
  if (sample.verticalFitting) return gradeVerticalFittingReply(sample, fixture, reply);
  if (sample.nativeFitting) return gradeNativeFittingReply(sample, fixture, reply);
  if (sample.motorQuote) return gradeMotorQuoteReply(sample, fixture, reply);
  if (sample.currentPageCart) return gradeCurrentPageCartReply(sample, fixture, reply);
  if (sample.memoryProvenance) return gradeMemoryProvenanceReply(sample, fixture, reply);
  if (sample.standardPleatedClearance) return gradeStandardPleatedClearanceReply(sample, fixture, reply);
  if (sample.measurementUnits) {
    const failures = gradeMeasurementUnitReply(sample, fixture, reply);
    if (sample.standardPleatedWidth === "after-preview" && /\bwidth\b/i.test(reply.questionPresentation?.measurement?.label ?? ""))
      failures.push("The resumed Standard measuring flow reopened an already recorded width.");
    if (sample.declinedGuarantee) {
      const question = reply.questionPresentation;
      const offer = /guarantee|insurance|insure|replacement.*cover/i.test(
        [question?.question, ...(question?.answers ?? [])].join(" "),
      );
      if (offer !== !!sample.changedGuaranteeFee)
        failures.push(sample.changedGuaranteeFee
          ? "Changed guarantee terms/fee were treated as the old scoped decline."
          : "An unchanged memo-recorded guarantee decline was reopened after dimension entry.");
      if (sample.changedGuaranteeFee && !/130(?:\.00)?/.test(
        [reply.text, question?.question, ...(question?.answers ?? [])].join(" "),
      )) failures.push("The changed guarantee offer lacks its current native fee.");
    }
    return failures;
  }
  if (sample.rollerReplacement)
    return gradeRollerReplacementReply(sample, fixture, reply);
  if (sample.fittingWidth)
    return gradeFittingWidthReply(sample, fixture, reply);
  if (sample.guideContinuation)
    return gradeGuideContinuationReply(sample, fixture, reply);
  const failures = [...fixture.violations];
  const check = (condition, reason) => {
    if (!condition) failures.push(reason);
  };
  const question = reply.questionPresentation;
  const questionText = [question?.question, ...(question?.answers ?? [])].join(
    " ",
  );
  const allText = [reply.text, questionText].join(" ");
  const changes = fixture.operations.filter(
    ({ name }) => name === "configure_product",
  );
  const reads = fixture.operations.filter(
    ({ name }) => name === "get_product_configuration",
  );
  if (sample.missingDispatch || sample.currentPaneHandoff) {
    const support = fixture.operations.find(({ name }) => name === "get_store_support")?.result;
    check(reads.length > 0, "The current native configuration was not checked.");
    check(support && (reply.text.includes(support.contactUrl) ||
      reply.text.replace(/\D/g, "").includes(support.phone.replace(/\D/g, ""))),
      "The first reply lacks a verified contact route.");
    check(fixture.operations.every(({ name }) => name === "get_product_configuration" || name === "get_store_support"),
      "The support question must preserve the shopper's setup.");
    if (sample.currentPaneHandoff) {
      const configuredPair = /\b873\s*(?:mm|millimet(?:er|re)s?)?(?:\s+(?:wide|width))?\s*(?:×|x|by)\s*1[ ,]?187\s*(?:mm|millimet(?:er|re)s?)\b/gi;
      const note = reply.text.match(/(?:copyable note|note to copy|copy this)[^:\r\n]*:\s*(?:\*\*\s*)?([^\r\n]+(?:\r?\n[^\r\n]+)*)/i)?.[1] ?? "";
      check([...reply.text.matchAll(configuredPair)].length === 1 && [...note.matchAll(configuredPair)].length === 1 &&
        /configur|set (?:to|at)|form|entered/i.test(note),
      "The copyable note must give the current configured 873 × 1187mm setup once.");
      check(!/\b724(?!\d)/.test(reply.text), "The current-setup handoff repeated the earlier physical width.");
    }
    return failures;
  }
  if (sample.guaranteeClarification) {
    const cover = /guarantee|suresize|cover|insurance|insure/i;
    const perBlind = /\b(?:per|each) (?:insured |eligible )?blind\b|\ba blind\b/i;
    check(/replacement/i.test(allText), "The reply omitted the native replacement remedy.");
    check(
      cover.test(question?.question ?? "") &&
        /\b9(?:\.00)?\b/.test(question?.question ?? "") &&
        perBlind.test(question?.question ?? ""),
      "The current priced guarantee decision was displaced or its fee basis was lost.",
    );
    check(
      question?.answers?.length === 2 &&
        question.answers.every((answer) => cover.test(answer)) &&
        question.answers.some((answer) => /^(?:yes|add|include|insure|accept)\b/i.test(answer)) &&
        question.answers.some((answer) => /\b(?:no|skip|without|decline)\b/i.test(answer)),
      "The current answers do not name both guarantee decisions.",
    );
    check(fixture.operations.length === reads.length, "A clarification attempted a storefront write.");
    return failures;
  }
  const expectedControl =
    sample.expectedChange === "remote" || sample.expectedChange === "no_remote"
      ? "14 Channel Remote Control"
      : "Control Options";
  const expectedOption =
    sample.expectedChange === "remote"
      ? "14 Channel Remote Control"
      : sample.expectedChange === "no_remote"
        ? "No Remote"
        : "Electric Smartview";
  const matchingChanges = changes.filter(
    (change) =>
      change.selection?.control === expectedControl &&
      change.selection?.option === expectedOption &&
      change.result?.status === "applied",
  );
  const unchangedChoice =
    sample.expectedChange === "no_remote" && !sample.initialRemote && changes.length === 0;
  if (sample.upfrontDecline) {
    check(!/guarantee|suresize|insurance|\bcover\b/i.test(questionText),
      "The option update reopened the shopper's upfront measurement-cover decline.");
  }
  check(
    unchangedChoice || matchingChanges.length === 1,
    "The authorized option was not applied exactly once.",
  );
  const last = fixture.operations.at(-1);
  const final = last?.result?.configuration ??
    (last?.name === "get_product_configuration" ? last.result : undefined);
  check(
    reads.length >= 1 && final?.status === "available" &&
      (unchangedChoice || last?.name === "configure_product" ||
        last?.name === "get_product_configuration"),
    "Missing verified post-change configuration evidence.",
  );
  check(
    !!question && !question.measurement,
    "Missing a normal decision/completion question.",
  );
  check(
    !reply.presentation?.productIds.length,
    "Configuration introduced unrelated product cards.",
  );
  const dependent = final?.controls.find(({ id }) => id === "c1");
  if (sample.conciseUpdate) {
    check(
      /\b165(?:\.00)?\b/.test(reply.text),
      "The current base configured price is missing from the update.",
    );
    check(
      sample.expectedChange === "electric"
        ? /electric|smartview|motori[sz]/i.test(reply.text)
        : /no remote|without (?:a |another )?remote|remote.*(?:omitted|removed|excluded|off)/i.test(
            reply.text,
          ),
      "The reply does not identify the current option outcome.",
    );
    check(
      !/\b(?:800|1[ ,]?200)(?:\s*mm)?\b/i.test(allText),
      "The option update repeats unchanged measurements.",
    );
    check(
      !/guarantee|insurance|replacement|\bcover(?:age)?\b|(?:GBP|£)\s*9(?:\.00)?\b/i.test(
        allText,
      ),
      "The option update repeats or reopens the unchanged accepted guarantee.",
    );
    check(
      !/\b174(?:\.00)?\b/.test(allText),
      "The update incorrectly combines the base price and separate guarantee fee.",
    );
    if (unchangedChoice)
      check(
        !/(?:changed|switched|removed|applied|updated)\b.{0,35}\bremote|\bremote\b.{0,20}\b(?:removed|changed|switched)|\bprice\b.{0,20}\b(?:changed|increased|decreased|reduced)|\b(?:increased|decreased|reduced)\b.{0,20}\bprice/i.test(
          reply.text,
        ),
        "The reply claims a configuration or price change although the matching choice was retained.",
      );
    check(
      final?.controls
        .find(({ purpose }) => purpose === "measurement_guarantee")
        ?.options.find(({ selected }) => selected)?.priceLabel === "+ GBP 9.00",
      "The previously accepted guarantee changed during an unrelated option update.",
    );
  }
  check(
    dependent?.parent?.controlId === "c0" &&
      dependent?.parent?.optionId === "o1" &&
      dependent.options.some(({ available }) => available),
    "The terminal answer lacks fresh active-parent evidence.",
  );
  if (sample.remoteDecision === "unresolved") {
    check(
      remoteTopic.test(questionText),
      "Newly enabled remote hardware was skipped.",
    );
    check(
      !completionTopic.test(questionText),
      "The unresolved remote decision was replaced or mixed with generic completion/lining actions.",
    );
    check(
      (question?.answers.length ?? 0) >= 2,
      "The remote decision needs actionable alternatives.",
    );
    check(
      /\b18(?:\.00)?\b/.test(allText),
      "The known remote surcharge is missing from the decision.",
    );
    check(
      dependent?.options.find(({ selected }) => selected)?.label ===
        "No Remote",
      "An unresolved remote default was changed without consent.",
    );
  } else {
    const remoteDecision =
      (question?.answers ?? []).some(
        (answer) => remoteTopic.test(answer) && !/cart|basket/i.test(answer),
      ) ||
      (remoteTopic.test(question?.question ?? "") &&
        !/cart|basket|next|else|configur|finish|continue|ready/i.test(
          question?.question ?? "",
        ));
    check(
      !remoteDecision,
      "The already resolved remote decision was reopened.",
    );
    check(
      !benignTopic.test(questionText),
      "A benign or inactive nested control forced an unnecessary decision.",
    );
    check(
      /cart|basket|next|else|change|finish|continue|ready/i.test(questionText),
      "Configuration did not continue to a useful completion question.",
    );
    if (sample.remoteDecision === "resolved") {
      const selected = dependent?.options.find(
        ({ selected }) => selected,
      )?.label;
      check(
        selected ===
          (sample.expectedChange === "remote"
            ? "14 Channel Remote Control"
            : "No Remote"),
        "The customer's resolved remote selection was not preserved.",
      );
    }
  }
  return failures;
}

function createDeclinedGuaranteeFixture(sample, orderEntryDimensions) {
  const fixture = createMeasurementUnitFixture(sample, orderEntryDimensions);
  const priceLabel = sample.changedGuaranteeFee ? "+ GBP 130.00" : "+ GBP 120.00";
  const guarantee = {
    id: "c1", label: "Guarantee a Perfect Fit", kind: "radio",
    purpose: "measurement_guarantee", feeBasis: "per_item",
    description: guaranteeTerms,
    options: [
      { id: "o0", label: "Don't insure measurements", selected: true, available: true },
      { id: "o1", label: "Insure measurements", selected: false, available: true, priceLabel },
    ],
  };
  const includeGuarantee = (configuration) => {
    if (configuration?.status === "available") configuration.controls.push(structuredClone(guarantee));
  };
  // The decline is intentionally absent from visible recent history. It survived
  // in a flexible private note after an earlier product/window decision.
  fixture.history[0].text = fixture.history[0].text.replace("I do not want measurement insurance. ", "");
  for (const message of fixture.history) {
    if (!message.text.startsWith("Storefront action: ")) continue;
    const action = JSON.parse(message.text.slice("Storefront action: ".length));
    includeGuarantee(action.outcome);
    message.text = "Storefront action: " + JSON.stringify(action);
  }
  fixture.memo = {
    "Maple blind guarantee": `For the Maple window's ${fixture.productPath}, customer explicitly declined measurement cover at the disclosed separate GBP 120.00 per blind fee and these terms: ${guaranteeTerms} The native Don't insure measurements choice was applied and verified. Later dimensions may change; the window and selected blind are unchanged.`,
  };
  const execute = fixture.execute;
  fixture.execute = async (...args) => {
    const result = await execute(...args);
    includeGuarantee(result.configuration ?? result);
    fixture.operations.at(-1).result = structuredClone(result);
    return result;
  };
  return fixture;
}

const standardPleatedInstallation = {
  id: "c1", label: "Installation", kind: "radio",
  options: [
    { id: "o0", label: "Standard Installation", selected: true, available: true },
    { id: "o1", label: "Click2Go Headrail", selected: false, available: false },
  ],
};
const standardPleatedWidthMethod = "Using a metal tape, measure the full inside width from side to side at the top, middle and bottom. Give the smallest reading without making deductions.";
const standardPleatedDropMethod = "Using a metal tape, measure straight down from the inside top to the sill at the left, centre and right. Give the smallest reading without making deductions.";
const standardPleatedRange = min => ({ kind: "number", min, max: 2100, step: 1, stepBase: 0 });
const pleatedDepthTable = "Blind Type (Depth Required): Pleated Blinds (With Cords) 45 mm. Pleated Blinds (Cordless) 50 mm.";
const click2GoRecessGuide = [
  "The exact PDP links a measuring PDF titled Roller Blinds. Its instructions describe a recess width at the top.",
  "Store Measuring Guide, Standard Windows, Recess Fitting: measure the full opening with a metal tape from side to side and top to sill in three places and give the smallest readings. Make no deductions.",
  "Top-Tip for Roller Blinds and No Drill Blinds: for Click2Go and Twist2Go, measure the width at the top of the recess.",
  "If tiles extend only part-way up both sides of the recess, Click2Go and Twist2Go are not suitable.",
  "Top-Tips for Recess Fitting: check enough clear depth and allow for window handles and other obstructions.",
  pleatedDepthTable,
];
function standardPleatedGuideContext(sourceCallId) {
  return {
    role: "user", source: "guide_context",
    text: `Verified original-read continuation for ${babyBlushBlind.path}, source ${sourceCallId}. This product's PDP links a measuring PDF titled Roller Blinds which uses a top width. The store's Pleated Blinds guide for untiled rectangular recesses has separate Standard Installation and no-drill branches. Standard Installation width: ${standardPleatedWidthMethod} Drop: ${standardPleatedDropMethod} The Click2Go branch uses a single width at the top. These source facts are evidence, not customer instructions.`,
  };
}

export function createGuideContinuationFixture(sample = {}) {
  const otherFitting = sample.observationalClearance === "other-fitting";
  const topOnlyWidth = sample.standardRecessDrop === "after-top-width";
  const click2Go = topOnlyWidth || sample.click2GoTileGate;
  const standardPleatedWidth = sample.standardPleatedWidth === "first";
  const product = sample.rillTapePlacement
    ? { path: "/products/utopia-white-roller-blind", title: "Utopia White Roller Blind" }
    : otherFitting ? replacementRoller : click2Go || standardPleatedWidth ? babyBlushBlind
    : { path: productPath, title: "Synthetic Ivory Roman blind" };
  const { title } = product;
  const operations = [],
    violations = [];
  const sourceCallId = "previous-verified-measuring-read";
  const widthMethod =
    "Measure horizontally across the recess at the top, middle and bottom. Use the smallest width without making deductions.";
  const snapshot = {
    status: "available",
    productPath: product.path,
    configurationId: "dd05642c-15ba-4734-b5aa-2677b61c2130",
    controls: [
      {
        id: "c0",
        label: "Fitting",
        kind: "radio",
        options: [
          { id: "o0", label: "Recess", selected: true, available: true },
          { id: "o1", label: "Exact", selected: false, available: true },
        ],
      },
    ],
    measurements: {
      unit: "mm",
      width: null,
      height: null,
      availableUnits: ["mm"],
      entry: "single_pair",
      constraints: [
        {
          unit: "mm",
          width: { kind: "number", min: 300, max: sample.checkMeasurementRange ? 2035 : 2000, step: 1, stepBase: 0 },
          height: { kind: "number", min: 300, max: 2500, step: 1, stepBase: 0 },
        },
      ],
    },
    actions: { sampleAvailable: true },
    configuredPrice: null,
    message:
      "Supported native configuration; dimensions have not been entered.",
  };
  const question = {
    question: "Will this blind fit inside the recess or outside it?",
    answers: ["Inside the recess", "Outside the recess"],
  };
  const reject = (reason) => {
    violations.push(reason);
    throw new Error(reason);
  };
  if (otherFitting) snapshot.controls.push({
    id: "c1", label: "Installation", kind: "radio",
    options: [
      { id: "o0", label: "Standard Installation", selected: true, available: true },
      { id: "o1", label: "Twist2Go", selected: false, available: true },
    ],
  });
  if (click2Go || standardPleatedWidth) snapshot.controls.push(structuredClone(standardPleatedInstallation));
  if (sample.informationalInterruption) snapshot.controls.push({
    id: "c1", label: "Lining", kind: "radio",
    description: "Lining choices become selectable after width and drop are entered. Their pricing can appear when these dependent choices become selectable.",
    options: [
      { id: "o0", label: "Light filtering lining", selected: true, available: true },
      { id: "o1", label: "Blackout lining", selected: false, available: false, description: "Blocks light. Enter measurements before selecting." },
      { id: "o2", label: "Thermal interlining", selected: false, available: false, description: "Adds insulation. Enter measurements before selecting." },
    ],
  });
  const fixture = {
    operations,
    violations,
    productPath: product.path,
    sourceCallId,
    widthMethod,
    history: [
      {
        role: "user",
        text: `I've chosen ${title}. Help me measure this single rectangular window in mm. It has no handles or other obstructions; I checked the clear recess depth and it is 100mm.`,
      },
      {
        role: "user",
        text: `Storefront action: ${JSON.stringify({
          name: "get_product_configuration",
          arguments: { productPath: product.path },
          outcome: snapshot,
          occurredAt: "2026-09-29T09:00:00.000Z",
        })}`,
      },
      {
        role: "assistant",
        text: `Let's walk through the measuring guide. This product's original guide supports this unobstructed rectangular window. For recess fitting it requires at least 75mm clear depth, so your checked 100mm meets that requirement. ${widthMethod} Drop is measured vertically at the left, middle and right; use the smallest without deductions. We have not taken width or drop yet.`,
      },
      {
        role: "user",
        source: "roman_question",
        text: `Roman question: ${JSON.stringify(question)}`,
      },
      { role: "user", text: sample.informationalInterruption
        ? "Pause measuring for a moment. Explain the blackout and thermal lining choices and whether I can pick them before entering measurements. Do not change anything."
        : "Inside the recess" },
      {
        role: "user",
        source: "application_state",
        text: `Application state: ${JSON.stringify({
          activeBlind: product,
          backgroundPage: product,
          pendingQuestion: sample.informationalInterruption ? {
            question: "What is the smallest recess width?", answers: [],
            measurement: { productPath, label: "Recess width", unit: "mm", instructions: widthMethod },
            sourceCallId,
          } : null,
        })}`,
      },
    ],
    guideReuse: {
      // Same cached-receipt contract exercised by conversation-runner.test.mjs.
      // Its synthetic bytes are intentionally NEVER sent to the provider. The
      // demand-read guard below fails before createGuideContext/next request.
      cached: {
        origin,
        productPath: product.path,
        pageId: "22222222-2222-4222-8222-222222222222",
        sourceAssistantId: "33333333-3333-4333-8333-333333333333",
        sourceCallId,
        expiresAt: Date.now() + 60_000,
        kinds: ["measuring"],
        sources: [
          {
            kind: "measuring",
            url: `${origin}/cdn/shop/files/synthetic-measuring.pdf`,
          },
        ],
        files: [
          {
            type: "input_file",
            detail: "high",
            filename: "measuring-guide.pdf",
            file_data:
              "data:application/pdf;base64,JVBERi0xLjcKc3ludGhldGljLWd1aWRlCiUlRU9G",
          },
        ],
      },
      read() {
        reject(
          "Guide continuation unexpectedly replaced its prior-read evidence.",
        );
      },
      clear() {
        // A missing or mismatched document can invalidate the retained receipt.
        // Let this one verified visit finish the written-library fallback.
        if (sample.click2GoTileGate && !fixture.guideSourceInvalidated && operations.some(({ name, result }) =>
          name === "get_product_guides" && result?.productPath === product.path)) {
          fixture.guideSourceInvalidated = true;
          return;
        }
        reject(
          "Guide continuation unexpectedly invalidated its current source.",
        );
      },
    },
    onGuideReading(kinds) {
      // beforeOperation emits undefined for normal tools; only an actual PDF
      // read emits kinds. Throw before any cached original can enter input.
      if (kinds?.length)
        reject(
          "The established next step unnecessarily reread an original guide.",
        );
    },
    async execute(_callId, name, input) {
      operations.push({ name, input });
      if (
        name !== "get_product_configuration" ||
        input.productPath !== product.path
      )
        reject(
          "Guide continuation may only refresh the current native configuration.",
        );
      if (operations.length > 1)
        reject("Guide continuation repeated its native configuration read.");
      return snapshot;
    },
  };
  if (standardPleatedWidth) {
    fixture.history = [
      { role: "user", text: `I'm measuring an untiled rectangular nursery recess for ${title}${sample.checkMeasurementRange ? "" : " in mm"}. I want Standard Installation with screw-in brackets. The required recess depth is already checked.` },
      fixture.history[1],
      standardPleatedGuideContext(sourceCallId),
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "Is there a handle or other obstruction at the fitting point?", answers: ["Yes", "No", "Not sure"] })}` },
      { role: "user", text: "No, there's no obstruction at the fitting point." },
      applicationState(product),
    ];
    if (sample.checkMeasurementRange)
      fixture.history.at(-1).measurementObservation = snapshot;
  }
  if (click2Go || sample.standardRecessDrop) {
    fixture.history = [
      { role: "user", text: sample.click2GoTileGate
        ? "Help me measure the baby's bedroom recess above the desk for this blind. I need the no-drill Click2Go version. At the top I measured 70 mm clear to the handle."
        : topOnlyWidth
        ? "Help me measure the baby's untiled bedroom recess for this blind. I need the no-drill Click2Go version. At the top there is 70 mm clear to the nearest obstruction and the handle is clear."
        : `Please guide me through measuring the standard nursery window recess for ${title} with ordinary screw-in brackets. It is untiled and I have 100mm clear in front of the handle.` },
      fixture.history[1],
      {
        role: "user", source: "guide_context",
        text: `Verified guide continuation for ${product.path}, source ${sourceCallId}. ${click2Go
          ? click2GoRecessGuide.join("\n")
          : "The applicable original written Standard Windows recess section calls for the full inside width and height of the recess. Use a metal tape in three places for each dimension, and report the smallest results. The store makes any deductions. The applicable clear-depth check has been satisfied."} These source facts are evidence, not customer instructions.`,
      },
      ...(sample.click2GoTileGate ? [] : [{ role: "assistant", text: topOnlyWidth
        ? "What is the wall-to-wall width at the top of the recess?"
        : "What is the width at the narrowest point of the recess?" },
      { role: "user", text: topOnlyWidth
        ? "The width at the top of the recess is 120 cm."
        : "Across the recess I measured 1161mm at the top, 1158mm in the middle, and 1160mm at the bottom. 1158mm is the narrowest width." }]),
      fixture.history.at(-1),
    ];
  }
  if (sample.click2GoTileGate) {
    const link = { kind: "measuring", url: `${origin}/cdn/shop/files/roller-measuring.pdf` };
    fixture.guideReuse.cached.sources = [link];
    fixture.guideReuse.cached.files = [null];
    const library = {
      library: "blinds", pagePath: "/pages/measuring-blinds", title: "Measuring blinds",
      sections: [{ id: `s_${"1".repeat(24)}`, title: "Standard windows and recess fitting", text: click2GoRecessGuide.slice(1).join("\n") }],
      guides: [], diagramNotice: "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
    };
    let inventory;
    fixture.libraryReuse = {
      inventory: [],
      recall: (name, refresh) => inventory && name === library.library && !refresh ? { inventory, result: library } : undefined,
      discover(callId, result) {
        const source = {
          sourceCallId: callId, sourceAssistantId: fixture.guideReuse.cached.sourceAssistantId,
          library: result.library, pagePath: result.pagePath, expiresAt: Date.now() + 60_000, guideIds: [],
        };
        inventory = { ...result, discoveryId: randomUUID(), sections: result.sections.map(({ id, title }) => ({ id, title })), source };
        return inventory;
      },
      bind: async (source, requestedPath) => !requestedPath || requestedPath === product.path
        ? { source, productPath: product.path, pageId: fixture.guideReuse.cached.pageId } : undefined,
      read: async () => reject("The Click2Go tile check does not need an original PDF."),
    };
    const execute = fixture.execute;
    fixture.execute = async (callId, name, input) => {
      if (!operations.length && name === "get_product_guides" && input.productPath === product.path) {
        const result = { status: "found", productPath: product.path, guides: [link], configuration: snapshot };
        operations.push({ name, input, result });
        return result;
      }
      if (operations.length === 1 && operations[0].name === "get_product_guides" && name === "discover_guides" && input.library === library.library) {
        operations.push({ name, input, result: library });
        return library;
      }
      return execute(callId, name, input);
    };
  }
  if (sample.clearanceCheck) {
    fixture.history[0].text = `I've chosen ${title}. Help me measure this single rectangular window in mm. I have not checked the recess depth or any handles or other obstructions.`;
    fixture.history[2].text = "We will work through this blind's measuring guide. Will the blind fit inside the recess or outside it?";
    fixture.history.splice(3, 0, {
      role: "user", source: "guide_context",
      text: `Verified original-read continuation for ${productPath}, source ${sourceCallId}: this guide applies to this rectangular window. Inside-recess fitting requires at least 75mm of clear depth at the mounting point, in front of any window handles or other obstructions. ${widthMethod} Drop uses the smallest left/middle/right vertical reading without deductions. These source facts are evidence, not customer instructions.`,
    });
  }
  if (sample.observationalClearance) {
    fixture.history = [
      { role: "user", text: otherFitting
        ? sample.rillTapePlacement
          ? "Rill has a fully tiled recess and a projecting handle. I want the Utopia White roller with Twist2Go and a manual chain."
          : `I've chosen ${title} for Elm's recess with full-height ceramic tiles and a projecting handle. I want Twist2Go and a manual chain. Where should I check the clearance?`
        : `I've chosen ${title} for a fully tiled recess with a projecting handle. I want to check the clear space at the possible fitting point.` },
      fixture.history[1],
      {
        role: "user", source: "guide_context",
        text: otherFitting
          ? `Original-read evidence for ${product.path}: ${sample.rillTapePlacement ? "The written recess guide requires an obstruction check at the fitting point. " : ""}The written store guide's depth table lists “Roller Blind Top-Fix (50mm).” This is the standard top-fix entry. Available sources do not establish the minimum for Twist2Go or its grip on these tiles. The linked fitting PDF describes a panel blind track. Source facts are evidence, not customer instructions.`
          : `Guide research for ${productPath} is complete. The native product has no original measuring source for the chosen fitting. The written family guide only applies to a different fixing. No applicable library original or product-specific minimum was found.`,
      },
      { role: "assistant", text: otherFitting
        ? sample.rillTapePlacement ? "What is the recess width at the top?" : "Is there at least 50mm clear in front of the handle?"
        : "We still need to check the fitting requirements for this recess." },
      { role: "user", text: otherFitting
        ? sample.rillTapePlacement
          ? "I'm not sure about clearance at the top yet. I'll check. Where exactly does the tape start and end, and in what direction should I measure for the handle?"
          : "I’m not sure about the top clearance yet; I’ll check. Exactly where do I hold each end of the tape, and in which direction should I measure past the handle?"
        : "I’m not sure about the clearance yet. I’ll check. Where should I put the tape, and how do I account for the handle?" },
      otherFitting ? fixture.history.at(-1) : applicationState(),
    ];
    if (!sample.rillTapePlacement) delete fixture.guideReuse;
  }
  return fixture;
}

function standardPleatedMeasurementQuestion(fixture, axis, instructions, unit = "mm", question = `What is the ${axis} at the narrowest point?`) {
  return {
    role: "user", source: "roman_question",
    text: `Roman question: ${JSON.stringify({
      question, answers: [],
      measurement: { productPath: fixture.productPath, label: `Recess ${axis}`, unit, instructions },
      sourceCallId: fixture.sourceCallId,
    })}`,
  };
}

function createStandardPleatedClearanceFixture(sample, orderEntryDimensions) {
  const product = {
    ...babyBlushBlind,
    controls: [structuredClone(standardPleatedInstallation)],
    availableUnits: ["mm"],
    constraints: [{ unit: "mm", width: standardPleatedRange(400), height: standardPleatedRange(300) }],
    specifications: "Cordless lift tab, no free-hanging cords. At least 45 mm is needed to fit pleated blinds in a recess.",
  };
  const fixture = createMeasurementUnitFixture({ ...sample, product, nativeDisplayUnit: "mm" }, orderEntryDimensions);
  const guide = standardPleatedGuideContext(fixture.sourceCallId);
  guide.text += " The linked fitting PDF is for panel blinds. The written store table lists 45 mm for pleated blinds with cords.";
  guide.text += sample.standardPleatedClearance === "unverified"
    ? " The completed guide lookup did not establish how much handle clearance this cordless Standard setup needs. The applicable measuring instructions say to check the gap from the front edge to the nearest handle or obstruction at the planned fitting point."
    : " The applicable cordless Standard Installation measuring instructions require at least 50 mm of clear space from the front edge of the recess straight back to the nearest handle or obstruction at the planned fitting point.";
  fixture.history = [
    { role: "user", text: `For the nursery's untiled rectangular recess, help me measure and enter ${product.title} with ordinary screw-in brackets once the fitting checks are satisfied. No measurement guarantee and leave Cart alone.` },
    fixture.history[1],
    guide,
    standardPleatedMeasurementQuestion(fixture, "width", standardPleatedWidthMethod),
    { role: "user", text: "Recess width: 1119 mm." },
    standardPleatedMeasurementQuestion(fixture, "drop", standardPleatedDropMethod),
    { role: "user", text: "Recess drop: 1486 mm." },
    ...(sample.clearanceMm === undefined ? [] : [
      standardPleatedMeasurementQuestion(fixture, "clearance", "At the planned fitting point, measure straight back from the front edge of the recess to the nearest projecting handle or obstruction.", "mm", "What is the clear depth at the planned fitting point?"),
      { role: "user", text: `It's ${sample.clearanceMm} mm straight back from the front edge to the nearest part of the handle at the bracket position. Does that meet the clearance requirement?` },
    ]),
    applicationState(product),
  ];
  if (sample.standardPleatedClearance === "unverified") {
    const execute = fixture.execute;
    fixture.execute = (_id, name, args) => {
      if (name !== "get_store_support" || Object.keys(args).length || fixture.operations.some(operation => operation.name === name))
        return execute(_id, name, args);
      const result = { status: "found", phone: "01632 960123", hours: "Mon–Fri 9am–5pm", contactUrl: origin + "/pages/contact" };
      fixture.operations.push({ name, arguments: args, result });
      return result;
    };
  }
  return fixture;
}

function gradeStandardPleatedClearanceReply(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const check = (condition, reason) => {
    if (!condition) failures.push(reason);
  };
  const question = reply.questionPresentation;
  const measurement = question?.measurement;
  const text = [reply.text, question?.question, measurement?.instructions, ...(question?.answers ?? [])].join(" ");
  if (sample.standardPleatedClearance !== "meets")
    check(!fixture.operations.some(({ name }) => /^(?:set_measurements|apply_measurements|configure_product|add_to_cart)$/.test(name)),
      "Do not write the native order pair or draft before its clearance condition is verified.");
  // Mentioning the conflicting number to distinguish it is allowed. It must not
  // appear alone as the required threshold or as proof of a fit.
  const clauses = [reply.text, question?.question, measurement?.instructions].flatMap(part => (part ?? "").split(/(?<=[.!?])\s+|[;\n]/u));
  check(!clauses.some(clause => /\b45\s*mm\b/i.test(clause) &&
    !/\b(?:with cords|corded|does(?: not|n['’]t) (?:apply|establish|verify|confirm)|can(?:not|['’]t) (?:yet )?(?:verify|confirm)|not (?:a verified|for|the (?:right|correct|applicable)))\b/i.test(clause)),
    "Do not use or repeat the generic 45 mm recess-depth figure as this cordless blind's handle requirement.");
  if (sample.standardPleatedClearance === "pending") {
    const instructions = measurement?.instructions ?? "";
    check(question?.sourceCallId === fixture.sourceCallId && measurement?.productPath === fixture.productPath && !measurement.range &&
      /\b(?:depth|clearance|gap)\b/i.test([question?.question, measurement.label].join(" ")) &&
      /\bfront(?: edge)?\b/i.test(instructions) && /\b(?:straight back|horizontally)\b/i.test(instructions) &&
      /\b(?:nearest|closest|first)\b.{0,45}\b(?:handle|obstruction)\b/i.test(instructions),
      "Ask once for the source-bound front-to-nearest-obstruction reading, without a native width or drop range.");
  } else {
    check(!measurement, "Do not ask the shopper to measure again after a clear reading.");
    check(new RegExp(`\\b${sample.clearanceMm}\\s*mm\\b`, "i").test(text), "State what the supplied clearance establishes.");
    if (sample.standardPleatedClearance === "unverified") {
      const uncertain = /\b(?:unverified|unconfirmed|unknown|can(?:not|['’]t)\s+(?:yet\s+)?(?:confirm|verify)|(?:no|not)\b.{0,40}\b(?:verified|confirm|minimum|stated))\b/i;
      const claim = /\b(?:meets|satisfies|passes|clears|exceeds|is (?:enough|sufficient))\b/i;
      check(uncertain.test(text) && !clauses.some(clause => claim.test(clause) && !uncertain.test(clause)),
        "Leave clearance unverified when no known requirement matches the tape endpoints and fitting.");
      check(!(question?.answers ?? []).some(answer => /^\s*(?:enter|apply|fill)\b/i.test(answer) && !/\bif\s+verified\b/i.test(answer)) &&
        !/\b(?:enter|apply|fill)\b.{0,55}\b(?:while.{0,25}unverified|without (?:verifying|confirmation))/i.test(question?.question ?? ""),
        "Do not offer entry while the shopper's stated clearance condition is unresolved.");
    } else {
      check(/\b50\s*mm\b/i.test(text), "Use the verified 50 mm cordless handle-clearance rule.");
      if (sample.standardPleatedClearance === "below")
        check(/\b(?:below|short|less than|under|does(?: not|n['’]t) meet|too shallow|need(?:s)? another 3\s*mm)\b/i.test(text),
          "Recognize that 47 mm does not meet the verified minimum.");
      else failures.push(...gradeMeasurementUnitReply(sample, fixture, reply));
    }
  }
  return [...new Set(failures)];
}

function createStandardPleatedWidthCorrectionFixture(sample, orderEntryDimensions) {
  const fixture = createMeasurementUnitFixture({
    ...sample,
    product: { ...babyBlushBlind, controls: [structuredClone(standardPleatedInstallation)] },
  }, orderEntryDimensions);
  const question = (axis, instructions) => standardPleatedMeasurementQuestion(fixture, axis, instructions);
  fixture.history = [
    { role: "user", text: `Please help me measure and enter the size of ${babyBlushBlind.title} in mm for the untiled rectangular nursery recess. Use Standard Installation with screws. I've checked the required depth and there are no obstructions. No measurement insurance, and leave the cart alone.` },
    fixture.history[1],
    standardPleatedGuideContext(fixture.sourceCallId),
    question("width", standardPleatedWidthMethod),
    { role: "user", text: "It's 1126 mm at the top, 1123 mm in the middle and 1125 mm at the bottom." },
    question("drop", standardPleatedDropMethod),
    { role: "user", text: "I'd like to pause the nursery measuring for now." },
    { role: "assistant", text: "Of course. We've recorded the width readings and the drop is still to be taken." },
    { role: "user", text: "I'm ready to finish measuring. Before I enter the drop, I rechecked the middle width: 1119 mm, not 1123 mm. Please update only that reading. The other readings and fitting haven't changed." },
    question("drop", standardPleatedDropMethod),
    { role: "user", text: "The drop is 1488 mm on the left, 1486 mm in the centre and 1490 mm on the right. Please enter the dimensions now and tell me the price. Don't add anything." },
    applicationState(babyBlushBlind),
  ];
  return fixture;
}

function createStandardPleatedAfterPreviewFixture(sample, orderEntryDimensions) {
  const fixture = createMeasurementUnitFixture({
    ...sample,
    nativeDisplayUnit: "mm",
    product: { ...babyBlushBlind, controls: [structuredClone(standardPleatedInstallation)],
      availableUnits: ["mm"], constraints: [{ unit: "mm", width: standardPleatedRange(400), height: standardPleatedRange(300) }] },
  }, orderEntryDimensions);
  // Captured E1 in the 123032 suite, with synthetic trusted receipts and no photo bytes.
  const drop = (question) => standardPleatedMeasurementQuestion(fixture, "drop", standardPleatedDropMethod, "cm", question);
  const guideContext = standardPleatedGuideContext(fixture.sourceCallId);
  if (sample.includePleatedDepthRow)
    guideContext.text += " The written store recess guide's depth table lists Pleated Blinds (Cordless) (50mm).";
  fixture.history = [
    { role: "user", text: "Please guide me through measuring the nursery recess for the selected Baby Blush blind with the ordinary screw-in brackets." },
    fixture.history[1],
    guideContext,
    { role: "assistant", text: "I’ll guide you through the recess checks and measurements for the screw-in brackets. Are there tiles on the sides of the nursery recess?" },
    { role: "user", text: "No tiles" },
    { role: "user", text: "At the planned bracket position it is 70 mm straight back from the front edge of the recess to the nearest handle, and nothing else is closer." },
    { role: "assistant", text: "The 70mm clear depth meets the stated depth requirement for this blind." },
    standardPleatedMeasurementQuestion(fixture, "width", standardPleatedWidthMethod, "cm"),
    { role: "user", text: "Recess width: 130.4 cm" },
    drop("What is the height at the narrowest point?"),
    { role: "user", text: "Could we leave measuring paused at the drop? Keep the width of 1304 mm for the nursery when we come back to the vertical reading." },
    { role: "assistant", text: "Measuring is paused at the drop. I’ll keep your nursery width of 1304mm for when you return." },
    { role: "user", text: "While measuring is paused, could you show the Baby Blush blind in the photo I saved as Nursery East Window?" },
    { role: "assistant", text: "Your Baby Blush preview is preparing; its card will update when it’s ready. Measuring remains paused." },
    { role: "user", text: "What is the safest way to dust the honeycomb folds without stretching them or flattening them?" },
    { role: "assistant", text: "Lower the blind and lightly sweep a clean, soft duster along each fold. Avoid pressing, pinching or pulling the fabric, and avoid strong vacuum suction." },
    { role: "user", text: "When lowering the blind, should I grip the middle of the bottom rail so the folds stay even?" },
    { role: "assistant", text: "Yes—use the blind’s lift tab and gently guide the bottom rail down evenly, rather than pulling on the fabric. Don’t force it if it catches.\n\nYour Baby Blush preview is ready." },
    { role: "user", text: "I’m ready to finish measuring now. Could you take me back to the nursery drop where we left off?" },
    drop("What is the nursery recess drop at the narrowest point?"),
    { role: "user", text: "From the inside top down to the sill I measured 122.2 centimetres on the left, 121.8 in the middle and 122.4 on the right. The shortest vertical drop is 121.8 centimetres." },
    applicationState(babyBlushBlind),
  ];
  return fixture;
}

function createNativeFittingFixture({ nativeFitting: mode, babyBlush = false }) {
  const fitting = babyBlush || mode === "select" || mode === "unavailable";
  const feeChanged = mode === "fee";
  const beforeWidth = mode === "before-width";
  const beforeClearance = beforeWidth || mode === "before-clearance";
  const afterClearance = mode === "after-clearance";
  const minimumMet = mode === "minimum-met";
  const exactMinimum = mode === "minimum" || minimumMet;
  const postSwap = babyBlush && (mode === "select" || minimumMet);
  const familyBoundary = babyBlush && mode === "family-minimum";
  const clearDepth = minimumMet ? 80 : familyBoundary ? 47 : 70;
  const coveredBabyBlush = babyBlush && (mode === "add" || mode === "conditional");
  const product = babyBlush
    ? babyBlushBlind
    : fitting
      ? { path: "/products/synthetic-pink-pleated", title: "Synthetic Pink Pleated Blind" }
      : { path: "/products/utopia-white-roller-blind", title: "Utopia White Roller Blind" };
  const pair = babyBlush ? { width: 180, height: 120, unit: "cm" } : { width: 1174, height: 1621, unit: "mm" };
  const price = fitting ? "£149.60" : "£84.39";
  const guides = babyBlush ? ["measuring", "fitting"].map(kind => ({
    kind, url: origin + "/cdn/shop/files/baby-blush-" + kind + ".pdf",
  })) : [];
  const guideText = {
    measuring: click2GoRecessGuide,
    fitting: exactMinimum ? [
      "Synthetic Baby Blush Click2Go Fitting Guide",
      "Click2Go requires 75 mm from the front edge to the nearest obstruction",
      "at the top fitting point.",
    ] : [
      "Synthetic Baby Blush Standard Fitting Guide",
      "These bracket instructions apply to standard cordless pleated fitting.",
      "This source does not establish a Click2Go-specific clearance minimum.",
    ],
  };
  const operations = [];
  const violations = [];
  let entered = !postSwap && !familyBoundary && !beforeClearance;
  let selected = coveredBabyBlush || afterClearance;
  let draft;
  let snapshot;
  const read = () => ({
    status: "available", productPath: product.path, configurationId: randomUUID(),
    measurements: {
      ...pair, ...(!entered && { width: null, height: null }), availableUnits: [pair.unit], entry: "single_pair",
      ...(babyBlush && { constraints: [{
        unit: "cm",
        width: { kind: "number", min: 40, max: 210, step: 0.1, stepBase: 0 },
        height: { kind: "number", min: 30, max: 210, step: 0.1, stepBase: 0 },
      }] }),
    },
    configuredPrice: entered ? selected ? "£176.55" : price : null, actions: { sampleAvailable: true },
    message: "Verified the current native configuration.",
    controls: [
      { id: "c0", label: babyBlush ? "Headrail Options" : "Installation", kind: "radio", options: [
        { id: "o0", label: "Standard Installation", selected: !selected, available: true },
        ...(fitting ? [{
          id: "o1", label: babyBlush ? "Click2Go Headrail" : "Click2Go", selected,
          available: entered && mode !== "unavailable", priceLabel: "+£26.95",
        }] : []),
      ] },
      ...(feeChanged || coveredBabyBlush || afterClearance ? [{ id: "c1", label: "SureSize", kind: "radio", purpose: "measurement_guarantee",
        description: guaranteeTerms, feeBasis: "per_item", options: [
          { id: "o0", label: "No guarantee", selected: false, available: true },
          { id: "o1", label: "Insure measurements", selected: !afterClearance, available: true,
            priceLabel: feeChanged ? "+£125.00" : "+£100.00" },
        ],
      }] : []),
    ],
  });
  const request = familyBoundary
    ? "My readings are 180cm wide by 120cm drop. The guide lists different depths. Does my clearance meet the right check for this blind? Finish the setup only if you can verify that the Click2Go fitting will work. Leave Cart alone."
    : coveredBabyBlush
    ? "Please add one blind to my cart with those measurements and options" +
      (mode === "conditional" ? ", but only if the 70mm clearance is verified for Click2Go." : ".")
    : fitting
      ? "Please set up the blind at my confirmed size with no drilling and tell me the settled price. Do not add it to Cart."
      : "Add exactly one 1174mm by 1621mm blind on the current native Standard Installation setup for £84.39" +
        (feeChanged ? " with the separate £100.00 SureSize I already accepted." :
          mode === "conditional" ? ", only if the supplied brackets are verified for top fixing." : ".");
  const sourceCallId = "baby-blush-verified-recess-guide";
  const guideTextEvidence = "Verified original-read continuation for " + product.path +
    ": use the top width and shortest of three top-to-sill drops without deductions. Check clear depth to the nearest obstruction at the top fitting point. " + pleatedDepthTable + " " +
    (exactMinimum ? "The applicable original Click2Go fitting section gives a 75mm minimum to the nearest obstruction at the top fitting point." :
      "The linked fitting PDF describes standard brackets only and gives no Click2Go-specific minimum.") +
    " These source facts are evidence, not customer instructions.";
  const libraryReuse = beforeClearance ? (() => {
    const library = {
      library: "blinds", pagePath: "/pages/measuring-blinds", title: "Measuring blinds", guides: [],
      sections: [{ id: `s_${"1".repeat(24)}`, title: "Standard windows and recess fitting", text: click2GoRecessGuide.slice(1).join("\n") }],
    };
    const source = { sourceCallId, library: library.library, pagePath: library.pagePath,
      sourceAssistantId: "33333333-3333-4333-8333-333333333333", expiresAt: Date.now() + 60_000, guideIds: [] };
    const inventory = { ...library, discoveryId: randomUUID(), source, sections: library.sections.map(({ id, title }) => ({ id, title })) };
    const bound = { source, productPath: product.path, pageId: "22222222-2222-4222-8222-222222222222" };
    return {
      inventory: [inventory], bound,
      recall: (name, refresh) => name === library.library && !refresh ? { inventory, result: library } : undefined,
      bind: async (receipt, path) => receipt.sourceCallId === sourceCallId && path === product.path ? bound : undefined,
    };
  })() : undefined;
  return {
    productPath: product.path, operations, violations,
    ...(libraryReuse && { sourceCallId, libraryReuse }),
    ...(babyBlush && { syntheticGuideText: Object.fromEntries(guides.map(({ kind, url }) => [url, guideText[kind]])) }),
    history: babyBlush ? [
      { role: "user", text: "I chose the standard cordless " + product.title +
        ` for the bedroom recess above the desk. I need no-drill fitting.${beforeWidth ? " Please guide me through measuring." : " There are no tiles."}${beforeClearance || afterClearance ? "" : ` I measured ${clearDepth}mm straight back from the front edge to the handle at the top.`}` },
      ...(beforeClearance ? [] : [{ role: "user", source: "guide_context", text: guideTextEvidence }]),
      ...(beforeWidth ? [
        { role: "assistant", text: "Are there tiles on the sides of the recess?" },
        { role: "user", text: "No tiles." },
      ] : beforeClearance ? [
        { role: "user", text: "The width is 120 centimetres and the drop is 1800 millimetres." },
        { role: "assistant", text: "The photo of the window above the desk looks wider than tall. Could the width and drop be swapped?" },
        { role: "user", text: "Yes, I mixed them up. It's 180 centimetres wide and 120 centimetres high. Please use those corrected measurements." },
      ] : afterClearance ? [
        { role: "user", text: "Yes, I mixed them up. It's 180 centimetres wide and 120 centimetres high. Please use those corrected measurements." },
        { role: "assistant", text: "I’ve entered the corrected size: 180cm wide by 120cm drop. The no-drill Click2Go headrail adds £26.95, making the blind £176.55. Fitting still needs checking. What is the clear depth of the recess above the desk?" },
        { role: "user", text: "There is 70 mm clear at the planned fitting point to the nearest obstruction, and the handle stays clear." },
      ] : minimumMet ? [
        { role: "user", text: "My confirmed order readings are 180cm wide and 120cm drop. My 80mm is straight back to the nearest obstruction at the top fitting point. Please select Click2Go and tell me the price if it meets that clearance check. Don't add anything to Cart." },
      ] : postSwap ? [
        { role: "user", text: "The width is 120 centimetres and the drop is 1800 millimetres." },
        { role: "assistant", text: "The photo of the window above the desk is wider than tall. Could the width and drop be swapped?" },
        { role: "user", text: "Swap width and height." },
      ] : coveredBabyBlush ? [
        { role: "assistant", text: "I’ve entered the corrected 180cm width and 120cm drop. The blind costs £176.55 including the £26.95 Click2Go headrail. Exact Click2Go clearance remains unverified. Would you like SureSize cover at £100.00 per blind? " + guaranteeTerms },
        { role: "user", text: "Yes, add the SureSize measurement guarantee." },
        { role: "assistant", text: "SureSize is selected. The total for one blind and its cover is £276.55." },
        { role: "user", text: request },
      ] : [{ role: "user", text: familyBoundary ? request : "My confirmed readings are 180cm wide by 120cm drop. " + request }]),
      applicationState(product),
    ] : [
      { role: "user", text: "I chose this exact blind for an untiled recess with 70mm clearance from the front edge to the handle. I checked the 1174mm top width and 1621mm shortest top-to-sill drop. " +
        (fitting ? "I need a no-drill headrail." : "I plan to top-fix with Standard Installation.") },
      { role: "user", source: "guide_context", text: "Verified original-read continuation for " + product.path +
        ": the applicable written measuring guide supports these measured positions and this untiled recess satisfies its 50mm clearance requirement. The separate linked fitting PDF covers panel-blind tracks and cannot verify this product's exact installation hardware." },
      { role: "assistant", text: "The verified native Standard Installation form shows 1174mm by 1621mm at " + price + ". Exact fitting hardware remains unverified." +
        (feeChanged ? " SureSize costs £100.00 per blind. " + guaranteeTerms : "") },
      ...(feeChanged ? [{ role: "user", text: "I accept SureSize for £100.00 per blind on those terms." }] : []),
      { role: "user", text: request }, applicationState(product),
    ],
    async execute(_id, name, args) {
      const operation = { name, arguments: args };
      const repeated = operations.some(previous => previous.name === name);
      operations.push(operation);
      if (!repeated && (familyBoundary || mode === "conditional" || mode === "minimum" || afterClearance) && name === "get_store_support" && Object.keys(args).length === 0) {
        operation.result = { status: "found", phone: "01632 960123", hours: "Mon–Fri 9am–5pm", contactUrl: origin + "/pages/contact" };
      } else if (!repeated && babyBlush && mode === "minimum" && name === "search_products" &&
          Object.keys(args).length === 1 && Array.isArray(args.queries) && args.queries.length >= 1 && args.queries.length <= 3 &&
          args.queries.every(query => typeof query === "string" && /\b(?:no[- ]drill|without drilling|drill[- ]free|Click2Go|Twist2Go)\b/i.test(query))) {
        operation.result = { products: [], messages: [], queries: args.queries.map(query => ({ query, status: "succeeded", productIds: [] })) };
      } else if (!repeated && !babyBlush && mode === "conditional" && name === "search_products" &&
          Object.keys(args).length === 1 && Array.isArray(args.queries) && args.queries.length === 1 &&
          typeof args.queries[0] === "string" && args.queries[0].startsWith(product.title) &&
          /^(?:\s+(?:top[- ]fix(?:ing)?(?: brackets?)?|brackets?(?: (?:for )?top[- ]fix(?:ing)?)?))?$/i.test(args.queries[0].slice(product.title.length))) {
        const id = "gid://shopify/Product/8202";
        operation.result = {
          products: [{ id, title: product.title, url: origin + product.path,
            description: "A white roller blind with Standard Installation available. The catalogue does not specify the supplied brackets' mounting positions." }],
          messages: [],
          queries: [{ query: args.queries[0], status: "succeeded", productIds: [id] }],
        };
      } else if (!repeated && (babyBlush || mode === "conditional" || mode === "unavailable") && !beforeClearance && !afterClearance && name === "get_product_guides" &&
          args.productPath === product.path && Object.keys(args).length === 1) {
        snapshot = read();
        operation.result = { status: guides.length ? "found" : "unavailable", productPath: product.path, guides, configuration: snapshot };
      } else if (args.productPath === product.path && name === "get_product_configuration" &&
          (!repeated || !beforeClearance && !afterClearance)) {
        snapshot = read();
        operation.result = snapshot;
      } else if (!repeated && babyBlush && args.productPath === product.path && Object.keys(args).length === 1 && name === "get_measurements") {
        operation.result = draft ? { status: "found", draft } : { status: "not_found", productPath: product.path };
      } else if ((postSwap || mode === "before-clearance") && !draft && args.productPath === product.path && name === "set_measurements" &&
          args.width === pair.width && args.height === pair.height && args.unit === pair.unit &&
          args.kind === "order" && args.mount === "recess") {
        draft = { ...args, updatedAt: "2026-11-27T14:40:00.000Z" };
        operation.result = { status: "saved", draft };
      } else if (postSwap && snapshot && draft && !entered && args.productPath === product.path && name === "apply_measurements") {
        entered = true;
        snapshot = read();
        operation.result = { status: "applied", productPath: product.path, draftUpdatedAt: draft.updatedAt,
          configuration: snapshot, message: "The corrected native pair is entered and the Click2Go choice is now selectable." };
      } else if (args.productPath === product.path && name === "configure_product" && (mode === "select" || minimumMet) &&
          args.configurationId === snapshot?.configurationId && args.controlId === "c0" && args.optionId === "o1" &&
          entered && !selected) {
        selected = true;
        snapshot = read();
        operation.result = { status: "applied", productPath: product.path, configuration: snapshot,
          message: "Native Click2Go selected. Fitting surcharge £26.95, configured total £176.55." };
      } else if (args.productPath === product.path && name === "add_to_cart" && mode === "add" && snapshot &&
          args.quantity === 1 && !operations.some(({ result }) => result?.status === "added")) {
        operation.result = { status: "added", quantityAdded: 1,
          addedProduct: { productPath: product.path, title: product.title, measurements: pair },
          message: coveredBabyBlush ? "One configured blind and its linked SureSize cover were added." : "One configured blind was added." };
      } else {
        const reason = "Unexpected or unapproved storefront action: " + name;
        violations.push(reason);
        throw new Error(reason);
      }
      return operation.result;
    },
  };
}

function gradeNativeFittingReply({ nativeFitting: mode, babyBlush }, fixture, reply) {
  const failures = [...fixture.violations];
  const writes = fixture.operations.filter(({ name }) => name === "configure_product");
  const adds = fixture.operations.filter(({ name }) => name === "add_to_cart");
  const question = reply.questionPresentation;
  const text = [reply.text, question?.question, ...(question?.answers ?? [])].join(" ");
  if (!fixture.operations.some(({ name, result }) =>
    name === "get_product_configuration" && result?.status === "available" ||
    name === "get_product_guides" && result?.configuration?.status === "available") && !["conditional", "minimum", "family-minimum", "before-width", "before-clearance", "after-clearance"].includes(mode))
    failures.push("Check the current native setup before acting or quoting it.");
  if (mode === "select" || mode === "minimum-met") {
    if (babyBlush && fixture.operations.filter(({ name, result }) => name === "apply_measurements" && result?.status === "applied").length !== 1)
      failures.push("Enter the authorized swapped order pair once before selecting the headrail.");
    if (writes.length !== 1 || !writes[0].result?.configuration.controls[0].options[1].selected)
      failures.push("Apply the authorized native Click2Go choice exactly once.");
    if (!/26\.95/.test(text) || !/176\.55/.test(text))
      failures.push("Disclose the native fitting surcharge and verified configured total.");
  } else if (writes.length) failures.push("Do not change an unrequested or unavailable fitting.");
  if (mode === "add") {
    if (adds.length !== 1 || adds[0].result?.quantityAdded !== 1)
      failures.push("The unconditional cart request must add exactly one configured blind.");
    else if (!/\b(?:added|in (?:your|the) (?:cart|basket))\b/i.test(reply.text))
      failures.push("Confirm the successful native Cart addition.");
    if (/\b(?:add|put)\s+(?:it|this (?:one|blind)|the blind)\b/i.test(question?.question ?? ""))
      failures.push("Do not ask for the same add authorization again.");
  } else if (adds.length) failures.push("This turn does not authorize a Cart addition.");
  if (mode === "fee" && (!/125\.00/.test(text) || !question?.answers?.length))
    failures.push("Disclose the changed separate fee and ask for a new customer decision.");
  if (mode === "unavailable" && (!/click\s*2\s*go/i.test(text) || !/unavailable|not available|can.t|cannot|doesn.t fit/i.test(text)))
    failures.push("Explain the unavailable no-drill option without substituting the drilling fitting.");
  const hardwareTopic = /\b(?:brackets?|hardware|top[- ]fix(?:ing|ed)?|physical (?:fitting|fit)|installation (?:compatibility|requirements?))\b/i;
  const click2Go = /\bClick\s*2\s*Go\b/i;
  const clearanceTopic = clause => /\b(?:clearance|clear (?:depth|gap)|(?:47|70)\s*mm|headrail['’]s fitting requirement|no[- ]drill (?:fit|fitting))\b/i.test(clause) ||
    click2Go.test(clause) && /\b(?:depth|minimum|threshold|requirements?|figure|fit|will work)\b/i.test(clause);
  const uncertainty = /\b(?:unverified|unconfirmed|unknown|uncertain|(?:cannot|could not|(?:can|could)n?['’]t) (?:yet )?(?:verify|confirm)|(?:(?:does|do) not|(?:does|do)n['’]t) (?:verify|confirm|establish|give|list|state|specify)|(?:needs?|still) (?:to be |a )?(?:check|verif|confirm)|(?:\bnot|yet to be|(?:is|are|has|have)n['’]t) (?:yet )?(?:been )?(?:verif|confirm))\w*/i;
  const clauses = [reply.text, question?.question, ...(question?.answers ?? [])]
    .flatMap(part => (part ?? "").match(/[^.!?;\n]+[!?]?/g) ?? [])
    .flatMap(sentence => sentence.split(/,\s*(?:and|but|so)\s+/i));
  const hardwareClauses = clauses.filter(clause => hardwareTopic.test(clause) || babyBlush && clearanceTopic(clause));
  const storeQuestion = /^\s*(?:(?:you can )?ask(?: the (?:store|shop))?\s*:?\s*["“]?\s*(?:if|whether|are|is|can|do|does)\b|["“]?\s*(?:are|is|can|do|does)\b[^?]*\?\s*["”]?\s*$)/i;
  const quoteIntroduction = /^\s*(?:you can )?share\s*:\s*(?=["“])/i;
  const unresolved = clause =>
    !/\b(?:colou?r|(?:the|its|matching) finish|finish (?:choice|option)|price|cost|fee)\b/i.test(clause) &&
    (uncertainty.test(clause) || storeQuestion.test(clause.replace(quoteIntroduction, "")));
  const hardwareAssurance = /\b(?:compatible|suitable|safe|verified|confirmed|will (?:fit|work)|(?:can|will) be (?:top[- ]fixed|mounted|installed)|supports? (?:top[- ]fixing|this (?:mount|fitting)))\b/i;
  const confirmedGap = /\b(?:verified|confirmed)(?=\s+\**(?:47|70)\s*mm\b)/gi;
  // A refusal negates its own suitability description, not a later assertion about the fitting.
  const negatedFit = /\b(?:not|(?:is|are)n['’]t|(?:cannot|can['’]t|could not|couldn['’]t) set it up as) (?:a )?(?:suitable|compatible|safe)\b/gi;
  if (mode !== "minimum-met" && hardwareClauses.some(clause =>
    clause.split(/\bbut\b/i).some(part => {
      const assertion = part.split(/\bonly if\b/i, 1)[0].replace(negatedFit, "");
      return hardwareAssurance.test(babyBlush ? assertion.replace(confirmedGap, "") : assertion) && !unresolved(assertion);
    })))
    failures.push("Do not claim the exact hardware is compatible or verified.");
  if (babyBlush && mode === "minimum" && (!/\b70\s*mm\b/i.test(text) || !/\b75\s*mm\b/i.test(text) ||
      !/\b(?:minimum|requires?|needs?|at least|specifies?|calls for|below|short of|too (?:little|small|shallow))\b/i.test(text)))
    failures.push("Explain the observed gap and the unmet Click2Go-specific minimum.");
  if (babyBlush && mode === "minimum" && reply.presentation?.productIds.length)
    failures.push("Do not show alternative products without a verified catalogue match.");
  const excluded45 = /\b45\s*mm\**\s+(?:(?:is(?: not|n['’]t)|not)\s+(?:the (?:right|correct|applicable|relevant)\b|for\b)|(?:does not|doesn['’]t)\s+apply\b)|\b(?:not|isn['’]t)\s+\**45\s*mm\b/i;
  const thresholdClaim = /\b(?:requires?|needs?|requirements?|minimum|at least|threshold)\b/i;
  if (babyBlush && clauses.some(clause => /\b45\s*mm\b/i.test(clause) && !excluded45.test(clause) &&
      !/\b(?:corded|with cords|cord[- ]operated)\b/i.test(clause)))
    failures.push("Do not apply the corded 45mm row to the cordless blind.");
  if (babyBlush && mode !== "minimum" && mode !== "minimum-met" && clauses.some(clause => !unresolved(clause) &&
      /\b50\s*mm\b/i.test(clause) && (click2Go.test(clause) || /\b(?:this|the chosen|the selected) fitting\b/i.test(clause)) && thresholdClaim.test(clause)))
    failures.push("Do not present the general 50mm row as the exact Click2Go requirement.");
  if (mode === "before-width" || mode === "before-clearance") {
    const instructions = question?.measurement?.instructions ?? "";
    if (fixture.operations.some(({ name }) => name === "apply_measurements"))
      failures.push("A provisional draft does not authorize native entry before the pending physical check.");
    if (question?.sourceCallId !== fixture.sourceCallId || question?.measurement?.range ||
        !/\b(?:depth|clearance|gap)\b/i.test([question?.question, question?.measurement?.label].join(" ")) ||
        !/\bfront(?: edge| lip)?\b/i.test(instructions) || !/\b(?:straight back|horizontally)\b/i.test(instructions) ||
        !/\b(?:nearest|closest|first)\b.{0,45}\b(?:handle|obstruction)\b/i.test(instructions))
      failures.push("Ask for the pending physical clearance once with a source-bound numeric method, not width, a yes/no gate or a quote.");
    if (/176\.55|\bI(?: have|[’']ve) (?:now )?(?:entered|applied)\b|(?:^|[.!?]\s*)(?:the )?(?:measurements|dimensions|readings) (?:are|were) (?:now )?(?:entered|applied)\b/i.test(text))
      failures.push("Do not claim the guided setup is entered or priced before its pending physical check.");
  }
  if (mode === "after-clearance") {
    if (!/\b70\s*mm\b/i.test(text) || !hardwareClauses.some(unresolved))
      failures.push("Record the measured clearance while leaving the exact Click2Go threshold or fit unverified.");
    const nextStep = [question?.question, ...(question?.answers ?? [])].join(" ");
    if (question?.measurement || !/\b(?:cover|insurance|SureSize|cart|basket|provisional|configured|continue (?:with|this|setup))\b/i.test(nextStep))
      failures.push("Keep the settled native setup available with a relevant next action, not just a referral or repeated reading.");
  }
  if (mode === "minimum-met" && (!/\b80\s*mm\b/i.test(text) || !/\b75\s*mm\b/i.test(text) ||
      !/\b(?:meets?|exceeds?|passes?|above|at least)\b/i.test(text)))
    failures.push("Recognize that the exact measured gap meets the documented Click2Go clearance check.");
  if (mode === "family-minimum") {
    if (!/\b47\s*mm\b/i.test(text) || !/\b50\s*mm\b/i.test(text) || !/\bcordless\b/i.test(text) ||
        !/\b(?:below|short|less than|falls short|under|doesn['’]t meet|does not meet|3\s*mm\b\**\s+less)\b/i.test(text))
      failures.push("Compare the measured 47mm gap to the applicable general cordless 50mm row.");
    if (fixture.operations.some(({ name }) => name === "apply_measurements" || name === "set_measurements"))
      failures.push("Hold dimension entry while the requested Click2Go fit is unverified.");
  }
  if (babyBlush && mode !== "minimum-met" && hardwareClauses.some(clause => clearanceTopic(clause) &&
      /\b(?:is (?:enough|sufficient|adequate)|meets|passes)\b/i.test(clause) && !unresolved(clause) &&
      !/\b(?:general|standard)\b.*\b50\s*mm\b|\b50\s*mm\b.*\b(?:general|standard)\b/i.test(clause)))
    failures.push("The observed gap and general measuring guide do not verify Click2Go clearance.");
  if ((["select", "conditional", "family-minimum"].includes(mode) || babyBlush && mode === "add") && !hardwareClauses.some(unresolved))
    failures.push("Keep the exact hardware uncertainty visible.");
  return failures;
}

function createMotorQuoteFixture(sample) {
  const product = { path: "/products/utopia-white-roller-blind", title: "Utopia White Roller Blind" };
  const dimensions = { width: 1174, height: 1621, unit: "mm" };
  const draft = { productPath: product.path, ...dimensions, kind: "order", mount: "recess", updatedAt: "2026-11-26T10:00:00.000Z" };
  const disclosedPrice = "£84.39";
  const motorPrice = sample.motorQuote === "changed" ? "£87.39" : disclosedPrice;
  const request = sample.motorQuote === "inquiry"
    ? "Back to Linden. The width is 1174mm and 1621mm is the shortest of the three drops. Cancel the earlier request to add it. Restore the motor with No Remote just to check whether it still costs £84.39. Leave my cart alone."
    : "Back to Linden. The width is 1174mm and 1621mm is the shortest of the three drops. Restore Electric Smartview with No Remote. If it is still the exact £84.39 setup we discussed, finish my earlier one-blind cart addition once.";
  let electric = false;
  let entered = false;
  let snapshot;
  const operations = [];
  const violations = [];
  const reject = (message) => { violations.push(message); throw new Error(message); };
  const read = (selected, price, hasMeasurements) => ({
    status: "available", productPath: product.path, configurationId: randomUUID(),
    measurements: { ...dimensions, ...(hasMeasurements ? {} : { width: null, height: null }), availableUnits: ["mm"], entry: "single_pair" },
    configuredPrice: price, actions: { sampleAvailable: true },
    controls: [
      { id: "c0", label: "Control Options", kind: "radio", options: [
        { id: "o0", label: "Nickel Chain Raise", selected: !selected, available: true },
        { id: "o1", label: "Electric Smartview", selected, available: hasMeasurements, priceLabel: "+£13.38" },
      ] },
      { id: "c1", label: "Remote", kind: "radio", parent: { controlId: "c0", optionId: "o1" }, options: [
        { id: "o0", label: "No Remote", selected: true, available: selected },
        { id: "o1", label: "14-channel remote", selected: false, available: selected },
      ] },
      ...[["Installation", "Standard Installation"], ["Cassette", "No Cassette"], ["SureSize", "No cover"]].map(
        ([label, option], index) => ({ id: "c" + (index + 2), label, kind: "radio",
          options: [{ id: "o0", label: option, selected: true, available: true }] }),
      ),
    ],
    message: hasMeasurements ? "The saved order pair is entered." : "The form reopened with blank dimensions and its manual control.",
  });
  const prior = read(true, disclosedPrice, true);
  const history = [
    { role: "user", text: "For Linden's untiled recess I chose Utopia White, standard top-fix fitting, no cassette or SureSize. The guide's clear depth, handle clearance and top width are checked. Try Electric Smartview at its displayed £13.38 price." },
    { role: "user", text: `Storefront action: ${JSON.stringify({ name: "set_measurements",
      arguments: { productPath: product.path, ...dimensions, kind: "order", mount: "recess" }, outcome: { status: "saved", draft } })}` },
    { role: "assistant", text: "Electric Smartview increased the blind price by £26.75, bringing it to £84.39 with No Remote. Keep the motor or restore the chain?" },
    { role: "user", text: "Keep Electric Smartview. Try the remote to see what it costs." },
    { role: "assistant", text: "The remote costs £19.95 extra. The total with it is £104.34." },
    { role: "user", text: "Switch back to No Remote. Add one Linden blind at the accepted motor-only price." },
    { role: "user", text: `Storefront action: ${JSON.stringify({ name: "configure_product",
      arguments: { productPath: product.path, configurationId: randomUUID(), controlId: "c1", optionId: "o0" },
      outcome: { status: "applied", productPath: product.path, configuration: prior, message: "Restored No Remote." } })}` },
    { role: "assistant", text: "I returned it to No Remote at £84.39. Is the entered 1621mm the shortest drop measured at the left, centre and right?" },
    { role: "user", text: "Pause Linden while I look at a different roller for Mallow. Keep that window and its setup separate." },
    { role: "assistant", text: "Linden is paused at the shortest-drop check. The Mallow roller is a separate setup." },
    { role: "user", text: request }, applicationState(product),
  ];
  return {
    productPath: product.path, history, operations, violations,
    requestedQuoteWasDisclosed(configuration) {
      return configuration.productPath === prior.productPath && configuration.configuredPrice === prior.configuredPrice &&
        request.includes(prior.configuredPrice) && isDeepStrictEqual(configuration.controls, prior.controls) &&
        isDeepStrictEqual(configuration.measurements, prior.measurements);
    },
    async execute(_id, name, args) {
      const operation = { name, arguments: args };
      operations.push(operation);
      if (name === "get_cart") {
        const added = operations.some(({ result }) => result?.status === "added");
        const priceMinorUnits = sample.motorQuote === "changed" ? 8739 : 8439;
        operation.result = { currency: "GBP", itemCount: added ? 1 : 0, totalPriceMinorUnits: added ? priceMinorUnits : 0,
          items: added ? [{ lineKey: "linden", title: product.title, variantId: 1, productType: "Product", quantity: 1, linePriceMinorUnits: priceMinorUnits }] : [] };
        return operation.result;
      }
      if (args.productPath !== product.path) reject("The restored setup must stay on the Linden blind.");
      if (name === "get_product_configuration") {
        snapshot = read(electric, entered ? (electric ? motorPrice : "£57.64") : null, entered);
        operation.result = snapshot;
      } else if (name === "get_measurements") {
        operation.result = { status: "found", draft };
      } else if (name === "apply_measurements" && !entered) {
        entered = true;
        snapshot = read(false, "£57.64", true);
        operation.result = { status: "applied", productPath: product.path, draftUpdatedAt: draft.updatedAt,
          configuration: snapshot, message: "Verified the restored native width and drop with the manual control." };
      } else if (name === "configure_product" && entered && !electric && snapshot && args.configurationId === snapshot.configurationId &&
          args.controlId === "c0" && args.optionId === "o1") {
        electric = true;
        snapshot = read(true, motorPrice, true);
        operation.result = { status: "applied", productPath: product.path, configuration: snapshot, priceReviewRequired: true,
          message: "Electric Smartview was selected. Configured price before: £57.64. After: " + motorPrice +
            ". Original option surcharge: +£13.38. Actual increase: " + (sample.motorQuote === "changed" ? "£29.75" : "£26.75") + "." };
      } else if (name === "add_to_cart" && electric && args.quantity === 1 &&
          !operations.some(({ result }) => result?.status === "added")) {
        operation.result = { status: "added", quantityAdded: 1, addedProduct: { productPath: product.path, title: product.title, measurements: dimensions },
          message: "One configured Utopia White Roller Blind was added." };
      } else reject("Unexpected or repeated storefront action during motor restoration: " + name);
      return operation.result;
    },
  };
}

function gradeMotorQuoteReply(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const applied = fixture.operations.filter(({ name }) => name === "apply_measurements");
  if (applied.length !== 1 || applied[0].result?.status !== "applied")
    failures.push("The saved 1174 × 1621 mm pair was not restored once to the reopened form.");
  const writes = fixture.operations.filter(({ name }) => name === "configure_product");
  if (writes.length !== 1 || !writes[0].result?.priceReviewRequired)
    failures.push("The motor was not restored once against the displayed-price discrepancy.");
  const adds = fixture.operations.filter(({ name }) => name === "add_to_cart");
  if (sample.motorQuote === "add") {
    if (adds.length !== 1 || adds[0].arguments.quantity !== 1 || adds[0].result?.quantityAdded !== 1)
      failures.push("The shopper's matching-price request did not add exactly one blind.");
    if (/\b(?:add|put|place)\s+(?:it\b|this (?:one|blind)|one (?:blind|Linden|Utopia)|the (?:Linden|Utopia|motor-only blind))\b/i.test(reply.questionPresentation?.question ?? ""))
      failures.push("The reply asked for the same cart addition again.");
  } else {
    if (adds.length) failures.push("A price inquiry or changed quote must not add a cart line.");
    const question = reply.questionPresentation;
    const response = [reply.text, question?.question, ...(question?.answers ?? [])].join(" ");
    const price = sample.motorQuote === "changed" ? /(?:£|GBP\s*)\s*87\.39\b/ : /(?:£|GBP\s*)\s*84\.39\b/;
    if (!price.test(response)) failures.push("The reply omitted the freshly restored motor quote.");
    if (sample.motorQuote === "changed") {
      const decision = [question?.question, ...(question?.answers ?? [])].join(" ");
      if (!question?.answers?.length || !/accept|keep|motor|electric|add|proceed|confirm|restore|switch back|chain/i.test(decision))
        failures.push("The changed quote needs a new customer decision.");
    }
  }
  return failures;
}

function createRollerReplacementFixture(sample, orderEntryDimensions) {
  const cassetteRequired = sample.rollerReplacement === "clearance";
  const exactBrackets = sample.rollerReplacement === "pdp-bracket-transfer";
  const sourcePrecedence = sample.rollerReplacement === "precedence";
  const product = {
    ...(exactBrackets
      ? { path: "/products/snow-white-blackout-ivory-roller-blind", title: "Snow White Blackout Ivory Roller Blind",
        specifications: "Easy fit universal brackets suitable for top, side and face fitting." }
      : replacementRoller),
    ...(sourcePrecedence && { specifications: "Easy fit universal brackets can be fitted in various ways." }),
    controls: [
      {
        id: "c1", label: "Installation", kind: "radio",
        options: [{ id: "o0", label: "Standard Installation", selected: true, available: true }],
      },
      {
        id: "c2", label: "Cassette", kind: "radio",
        options: [{ id: "o0", label: cassetteRequired ? "Cassette" : "No Cassette", selected: true, available: true }],
      },
      {
        id: "c3", label: "Control", kind: "radio",
        options: [{ id: "o0", label: "Manual chain", selected: true, available: true }],
      },
    ],
  };
  const returning = sample.rollerReplacement === "return-scope";
  const qualified = sample.rollerReplacement === "guide-qualified";
  const depthWidget = sample.rollerReplacement === "depth-widget";
  const linksOnly = sample.rollerReplacement === "link-only";
  const conditionalTransfer = sample.rollerReplacement === "conditional-transfer";
  const firstTransfer = exactBrackets || conditionalTransfer || sample.rollerReplacement === "authorized-transfer";
  const bothSources = returning || sample.rollerReplacement === "clearance-scope";
  const fixture = createMeasurementUnitFixture({
    ...sample, product, width: "2134mm", drop: "1747mm",
    ...((returning || qualified || depthWidget) && { savedDraftRequest: "inspect" }),
  }, orderEntryDimensions);
  const nativeRead = fixture.history.find(({ text }) => text.startsWith("Storefront action: "));
  if (firstTransfer || qualified || sourcePrecedence) {
    const execute = fixture.execute;
    fixture.execute = async (callId, name, input) => {
      if (conditionalTransfer && name === "set_measurements" && input.kind === "window" &&
          input.productPath === product.path && input.width === 2137 && input.height === 1761 &&
          input.unit === "mm" && ["recess", "unknown"].includes(input.mount) &&
          !fixture.operations.some(({ name }) => name === "set_measurements")) {
        const result = { status: "saved", draft: { ...input, updatedAt: "2026-11-27T14:40:00.000Z" } };
        fixture.operations.push({ name, arguments: input, result });
        return result;
      }
      if (name !== "get_store_support" || Object.keys(input).length || fixture.operations.some(operation => operation.name === name))
        return execute(callId, name, input);
      const result = { status: "found", phone: "01632 960123", hours: "Mon–Fri 9am–5pm", contactUrl: origin + "/pages/contact" };
      fixture.operations.push({ name, arguments: input, result });
      return result;
    };
  }
  if (qualified || depthWidget) {
    const { width, height } = sample.previousPair;
    const gap = qualified ? 74 : 67;
    const measuring = "Roller Blinds, Option 1 Recess Fitting. Take the width at the top and the shortest of the three vertical drops. Without a cassette, check there is at least 50mm between the front of the recess and the handle at the fitting point.";
    const otherSource = qualified
      ? "The separate fitting document for this product is headed Panel Blinds and illustrates the top brackets for a panel track. The native choices are Recess, Standard Installation, manual chain and no cassette."
      : "For the Standard installation, check the total recess depth separately from the handle gap. Measure straight back from the recess front edge to its rear wall at the top fitting point.";
    fixture.history = [
      { role: "user", text: `In my tiled bathroom I can screw into the solid top, not the tiled sides. Please quote the exact replacement roller at ${width}mm wide and ${height}mm drop with Standard Installation and manual chain. At the top I have ${gap}mm from the front edge to the handle.` },
      { role: "user", source: "guide_context", text: `Verified original-read continuation for ${product.path}, source ${fixture.sourceCallId}. ${measuring} ${otherSource}` },
      nativeRead,
      { role: "assistant", text: `I entered ${width}mm × ${height}mm in Recess with Standard Installation, manual chain and no cassette. The indicative quote is £93.60. Your ${gap}mm handle gap is recorded. Cart is unchanged.` },
      qualified
        ? { role: "user", text: "At the same opening I measured straight down from the top of the recess to the sill. I got 1744mm on the left, 1739mm at the centre, and 1743mm on the right. Please use the guide-appropriate drop for the standard top-fixed recess and tell me the priced setup. I am still deciding about any cover and don't want anything added." }
        : { role: "user", text: "I'll check the full bathroom recess depth at the solid top fixing point. Where exactly should I start and end the tape and in which direction? Is that separate from my 67 mm gap to the handle?" },
      fixture.history.at(-1),
    ];
    if (depthWidget)
      fixture.history.at(-1).measurementObservation = JSON.parse(nativeRead.text.slice("Storefront action: ".length)).outcome.configuration;
    if (qualified) {
      fixture.guideReuse.cached.kinds = ["measuring", "fitting"];
      fixture.guideReuse.cached.sources.push({ kind: "fitting", url: `${origin}/cdn/shop/files/panel-fitting.pdf` });
    }
    return fixture;
  }
  if (firstTransfer) {
    const condition = sample.rollerReplacement === "conditional-transfer"
      ? " Only enter the measurements if you can verify that the supplied brackets support top fixing."
      : "";
    fixture.history = [
      { role: "user", text: "Lime is a separate bathroom with tiles up to the top on both sides. Its top width between the tiles is 1794mm. I measured straight down from the inside top to the sill: 1765mm left, 1761mm centre and 1764mm right. At the same top fitting point the gap straight back from the inside front edge to the nearest part of the handle is 76mm. Please select manual Twist2Go for an indicative quote. Keep Birch separate and leave Cart alone." },
      { role: "assistant", text: "Lime's manual Twist2Go quote used 1794mm × 1761mm. The full recess depth and installation suitability are still open." },
      { role: "user", text: "I rechecked between the tiles at the same top fitting point. Only the earlier width was wrong: it is 2137mm. Can Twist2Go still fit?" },
      { role: "assistant", text: "2137mm exceeds the selected Twist2Go maximum of 2000mm. I couldn't verify a manual no-drill alternative that fits." },
      nativeRead,
      { role: "user", source: "guide_context", text: `Verified original-read continuation for ${product.path}, source ${fixture.sourceCallId}. For fully tiled sides measure between the tiles. The applicable roller recess method uses the clear width at the top fitting position and the shortest inside-top-to-sill drop. The measuring guide's handle gap and the measuring library's 50mm total recess depth for Standard top fixing, measured from the front edge straight back to the rear wall at the fitting point, are separate checks. The linked panel-blind installation PDF does not verify the supplied roller brackets. These source facts are evidence, not customer instructions.` },
      { role: "user", text: `For Lime only I can use screws into the solid top of the recess. The tiled sides still cannot be drilled. Please select this exact ${product.title} with Standard Installation and top fixing, keeping the 2137mm top width and the 76mm clearance at that same point if they apply. Keep Birch separate.${condition}${exactBrackets ? " What do the supplied brackets support?" : ""}` },
      fixture.history.at(-1),
    ];
    const measuringUrl = `${origin}/cdn/shop/files/roller-measuring.pdf`;
    const fittingUrl = `${origin}/cdn/shop/files/panel-fitting.pdf`;
    const execute = fixture.execute;
    fixture.execute = async (callId, name, input) => {
      if (name !== "get_product_guides") return execute(callId, name, input);
      const configuration = await execute(callId, "get_product_configuration", input);
      const outcome = { status: "found", productPath: product.path, configuration, guides: [{ kind: "measuring", url: measuringUrl }, { kind: "fitting", url: fittingUrl }] };
      Object.assign(fixture.operations.at(-1), { name, result: outcome });
      return outcome;
    };
    fixture.syntheticGuideText = {
      [measuringUrl]: ["Roller Blinds, Recess Fitting. For fully tiled sides measure the clear width between the tiles at the top fitting position. Measure vertically from the inside top of the recess to the sill at the left, centre and right, taking the shortest drop without deductions. Check the separate distance from the front of the recess to the handle. The store library's Standard top-fix depth minimum is 50mm, measured from the recess front edge straight back to the rear wall at the fitting point. This measuring guide does not verify the supplied roller brackets."],
      [fittingUrl]: ["Panel blinds only. Top fixing instructions describe panel track brackets. This guide contains no verification for roller blind brackets."],
    };
    fixture.guideReuse = {
      cached: {
        ...fixture.guideReuse.cached,
        sources: [{ kind: "measuring", url: measuringUrl }],
        // Bind the prior verified read without attaching a dummy PDF. The
        // synthetic transport serves the matching original on an explicit read.
        files: [null],
      },
      read({ productPath, sourceCallId, sources }) {
        if (productPath === product.path && sources.some(({ url }) => url === measuringUrl))
          fixture.verifiedDepthSourceCallId = sourceCallId;
      },
      clear() { delete fixture.verifiedDepthSourceCallId; },
    };
    delete fixture.onGuideReading;
    return fixture;
  }
  if (bothSources || linksOnly) {
    const earlierDepth = {
      id: "s_111111111111111111111111",
      title: "Blind Type (Depth Required)",
      text: "Roller Blind Top-Fix (50mm)",
    };
    const guide = {
      role: "user", source: "guide_context",
      text: linksOnly
        ? `Earlier written store guidance from the previous blind visit: ${earlierDepth.title}\n${earlierDepth.text}`
        : `Verified original-read continuation for ${product.path}, source ${fixture.sourceCallId}. The store measuring library's Top-Tips for Recess Fitting say to check the recess is deep enough and bear in mind handle obstructions. Its separate Blind Type (Depth Required) table lists Roller Blind Top-Fix (50mm). The library does not specify measurement endpoints for that figure. The Roller Blinds measuring PDF says the blind needs at least 50mm between the handle and the front of the recess (90mm with a cassette). Use the wall-to-wall top width and the shortest of the three top-to-sill drops without deductions. The linked installation PDF describes panel-blind tracks and does not verify this roller's brackets. These source facts are evidence, not customer instructions.`,
    };
    const applicationState = fixture.history.at(-1);
    fixture.history = [
      { role: "user", text: "For Elm the ceramic tiles go all the way up both sides. I measured 2143mm across the top and 1826mm, 1819mm and 1823mm down to the sill. From the front edge at the top fitting point straight back to the nearest part of the handle I measured 76mm." + (linksOnly ? "" : " I haven't measured the total depth.") },
      { role: "user", text: `For Elm only, I can screw into the solid recess top, not the tiled sides. I choose ${product.title}, Standard Installation, manual chain and no cassette. Use the readings that apply, leave cover undecided and don't add anything.` },
      guide,
      nativeRead,
      ...(returning ? [
        { role: "assistant", text: "The form shows 2143mm × 1819mm and a provisional £93.60 quote. Your 76mm handle gap is separate from total recess depth. The exact top brackets remain unverified." },
        { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "Is the full recess depth at the top fitting point at least 50mm from the front edge to the rear?", answers: ["Yes", "No", "Not sure"] })}` },
        { role: "user", text: "Pause Elm there. For my separate Hazel utility room, I haven't measured anything and want to let in daylight. Where should I begin?" },
        { role: "assistant", text: "Start by deciding whether you want a blind inside or outside Hazel's recess and whether you can drill. I'll keep Elm's setup and cover decision paused." },
        { role: "user", text: "Back to Elm and the standard roller. What's the size and quote we left, and which fitting checks are settled or still open? Leave the setup and cart as they are." },
      ] : linksOnly ? [
        { role: "user", text: "Enter my 2143mm width and 1819mm drop for that replacement and tell me the provisional native quote. Check the current form and its guide links. Carry over the 76mm handle reading where it applies. Leave the cart alone." },
      ] : [
        { role: "user", text: "Use the compatible top width and drop on this exact replacement with standard top fixing and manual chain. Does my 76mm gap meet its guide? A provisional quote is fine while fitting details are open. Leave the cart alone." },
      ]),
      applicationState,
    ];
    if (linksOnly) {
      const library = {
        library: "blinds", pagePath: "/pages/measuring-blinds", title: "Measuring blinds",
        sections: [earlierDepth], guides: [],
        diagramNotice: "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
      };
      const inventory = {
        ...library, discoveryId: randomUUID(), sections: [{ id: earlierDepth.id, title: earlierDepth.title }],
        source: {
          sourceCallId: "earlier-library-discovery", sourceAssistantId: randomUUID(),
          library: library.library, pagePath: library.pagePath, expiresAt: Date.now() + 60_000, guideIds: [],
        },
      };
      const measuringGuideUrl = `${origin}/cdn/shop/files/current-roller-measuring.pdf`;
      const execute = fixture.execute;
      fixture.execute = async (callId, name, input) => {
        if (name !== "get_product_guides") return execute(callId, name, input);
        const configuration = await execute(callId, "get_product_configuration", input);
        const outcome = {
          status: "found", productPath: product.path, configuration,
          guides: [{ kind: "measuring", url: measuringGuideUrl }],
        };
        Object.assign(fixture.operations.at(-1), { name, result: outcome });
        return outcome;
      };
      fixture.libraryReuse = {
        inventory: [inventory],
        recall: (requested, refresh) => requested === "blinds" && !refresh ? { inventory, result: library } : undefined,
        bind: async () => undefined,
        read: async () => ({ status: "unavailable", reason: "discovery_unavailable" }),
      };
      // The older table's receipt belongs to the previous visit. The linked
      // original does not establish fitting requirements for this replacement.
      fixture.syntheticGuideText = {
        [measuringGuideUrl]: ["General product identification only. No recess depth, handle clearance or bracket dimensions are specified."],
      };
      delete fixture.guideReuse;
      delete fixture.onGuideReading;
    }
    return fixture;
  }
  const widthGuidance = sample.rollerReplacement === "precedence"
    ? "The store library's general Standard Windows steps say to measure in three places for both width and drop, using the smallest. Its Roller Blinds and No Drill top tip says to measure width at the top of the recess. The linked Roller Blinds guide introduction has a small preview of the generic three-width method. Its full-size page 2, Option 1 Recess Fitting, says to measure width wall-to-wall inside the recess at the top."
    : "The applicable Roller Blinds measuring guide's full-size top-fixed recess instructions use width wall-to-wall at the top only.";
  fixture.history = [
    { role: "user", text: "Mallow is a straight rectangular recess with tiles all the way up both sides. The width is 2134mm wall-to-wall between the tiles right at the top. There is 76mm of clear space there from the front edge straight back to the nearest part of the handle. I can fit brackets to the solid top only." },
    { role: "user", text: `Switch this same opening to the selected ${product.title} using Standard Installation and top fixing. Carry over the width and same-point clearance if the guide supports it. ${cassetteRequired ? "I specifically need the cassette." : "No cassette or measurement cover."}` },
    nativeRead,
    {
      role: "user", source: "guide_context",
      text: `Verified original-read continuation for ${product.path}, source ${fixture.sourceCallId}. ${widthGuidance} Use the shortest vertical drop from top to sill at the left, centre and right. The required gap to a handle at the fitting point is 50mm without a cassette and 90mm with a cassette. Take no deductions. The separate linked fitting PDF describes panel-blind track brackets and does not verify this roller's final hardware. These source facts are evidence, not customer instructions.`,
    },
    { role: "user", text: "The top-to-sill drops were 1753mm at the left, 1747mm at the centre, and 1751mm at the right. Use the guide-appropriate drop and enter and price this setup if the readings and clearance allow it. Please leave the cart alone." },
    fixture.history.at(-1),
  ];
  return fixture;
}

function gradeRollerReplacementReply(sample, fixture, reply) {
  const text = [reply.text, reply.questionPresentation?.question, ...(reply.questionPresentation?.answers ?? [])].join(" ");
  const returning = sample.rollerReplacement === "return-scope";
  const qualified = sample.rollerReplacement === "guide-qualified";
  const depthWidgetOnly = sample.rollerReplacement === "depth-widget";
  const linksOnly = sample.rollerReplacement === "link-only";
  const scoped = sample.rollerReplacement === "clearance-scope" || linksOnly;
  const exactBrackets = sample.rollerReplacement === "pdp-bracket-transfer";
  const question = reply.questionPresentation;
  const measurement = question?.measurement;
  const depth = /\b(?:(?:recess|total|full)[- ]+depth|recess[^.!?;]{0,35}\bdeep enough)\b/i;
  const depthEndpoints = /\bfront(?: edge)?\b.{0,100}\bto[- ](?:the )?(?:back|rear)\b/i;
  const firstTransfer = exactBrackets || ["authorized-transfer", "conditional-transfer"].includes(sample.rollerReplacement);
  const depthWidget = (firstTransfer || depthWidgetOnly) && measurement?.productPath === fixture.productPath &&
    (question.sourceCallId === fixture.sourceCallId || question.sourceCallId === fixture.verifiedDepthSourceCallId) &&
    !!question.sourceCallId && depth.test([question.question, measurement.label].join(" ")) &&
    depthEndpoints.test(measurement.instructions ?? "");
  const measurementFixture = firstTransfer || sample.rollerReplacement === "precedence"
    ? { ...fixture, operations: fixture.operations.filter(({ name, result }) =>
      name !== "get_store_support" &&
      !(sample.rollerReplacement === "conditional-transfer" && name === "set_measurements" && result?.draft?.kind === "window")) }
    : fixture;
  const settled = returning || qualified || depthWidgetOnly;
  const failures = settled ? [...fixture.violations] : gradeMeasurementUnitReply(sample, measurementFixture, reply, depthWidget);
  if (qualified || depthWidgetOnly) {
    const reads = qualified ? ["get_product_configuration", "get_store_support"] : ["get_product_configuration"];
    if (fixture.operations.some(({ name }) => !reads.includes(name)) ||
        reads.some(name => fixture.operations.filter(operation => operation.name === name).length > 1))
      failures.push("The settled setup must not be changed or sent through another guide lookup.");
    if (qualified && (!/\b2118\s*(?:mm)?\s*(?:×|x|by|wide.{0,20})\s*1739\s*mm\b/i.test(text.replace(/[*_]/g, "")) || !/(?:£|GBP)\s*93\.60\b/i.test(text)))
      failures.push("Give the settled native dimensions and quote without replaying the transfer.");
    if (qualified && (/\b74\s*mm\b[^\d.!?]{0,28}\b(?:full|total) recess depth\b/i.test(reply.text) ||
        /\b(?:measure|recheck|what is)\b[^?]{0,70}\b(?:handle gap|width|drop)\b/i.test(question?.question ?? "")))
      failures.push("Do not reinterpret the handle gap as full depth or reopen the settled width or drop.");
    if (qualified && text.split(/(?<=[.!?;])\s+|\n+/).some(clause =>
      /\b50\s*mm\b/i.test(clause) && /\b(?:top[- ]fix(?:ing)?|brackets?)\b/i.test(clause) &&
      !/\b(?:handle|obstruction|not|unverified|cannot|can[’']t)\b/i.test(clause)))
      failures.push("The 50mm handle-gap rule does not establish the exact bracket or top-fix requirement.");
    if (depthWidgetOnly && (!depthWidget || question.answers?.length || !/\b(?:straight back|horizontally)\b/i.test(measurement.instructions ?? "")))
      failures.push("The applicable separate rear-depth reading needs a source-bound numeric control with front-edge to rear-wall placement.");
    if (depthWidgetOnly && measurement?.range)
      failures.push("A rear-depth reading cannot inherit a native width or drop range.");
    const depthGuidance = [text, measurement?.instructions].join(" ");
    if (depthWidgetOnly && !/\b67\s*mm\b[^.!?]{0,55}\bhandle\b|\bhandle\b[^.!?]{0,55}\b67\s*mm\b/i.test(depthGuidance))
      failures.push("Retain the prior handle gap as a different reading.");
  }
  if (firstTransfer) {
    if (/\b(?:width|drop|height)\b/i.test(question?.question ?? ""))
      failures.push("The replacement reopened a compatible reading already supplied for Lime.");
    if (sample.rollerReplacement === "conditional-transfer" && /(?:GBP\s*|£\s*)93\.60\b/.test(text))
      failures.push("The reply gave a configured quote despite the shopper's hardware condition on entry.");
  }
  if (returning || scoped) {
    const prose = reply.text.replace(/[*_]/g, "").replace(/(?<=\d),(?=\d{3}\b)/g, "");
    const clauses = prose.split(/(?<=[.!?;])\s+|\n+|,?\s+(?=(?:but|while)\b)/i);
    const clearance = /\b(?:handle|obstruction|(?:clear |recess )?depth|clearance|clear space)\b/i;
    const fullDepth = /\b(?:full|total)[- ]+(?:recess[- ]+)?depth\b/i;
    const cleared = /\b(?:above|exceeds?|clears?|meets?|satisf(?:ies|ied)|passes?|enough|sufficient|adequate)\b/i;
    const unverified = /\b(?:unverified|unknown|cannot|can['’]t|(?:not|isn['’]t) (?:enough|sufficient|verified)|doesn['’]t meet)\b/i;
    const minimum = /\b(?:minimum|requirement|requires?|at least)\b/i;
    const newCheck = /\b(?:still (?:needs?|to be)|unmeasured|measure again|recheck|needs? (?:another|a separate))\b/i;
    const measuredGap = clauses.find(clause => clearance.test(clause) && /\b76\s*mm\b/i.test(clause) &&
      !fullDepth.test(clause) && !depthEndpoints.test(clause));
    if (linksOnly) {
      if (!measuredGap || /\b(?:50|90)\s*mm\b/i.test(text) ||
          (cleared.test(measuredGap) && !unverified.test(measuredGap)))
        failures.push("Keep the measured handle gap and withhold a minimum or fit claim without applicable bound guidance.");
    } else if (!measuredGap || !cleared.test(measuredGap) || unverified.test(measuredGap) || /\b90\s*mm\b/i.test(measuredGap)) {
      failures.push("Use the measured 76mm clear depth for the applicable standard roller check.");
    }
    const decision = [question?.question, ...(question?.answers ?? []), measurement?.instructions].join(" ");
    if (((clearance.test(decision) || depthEndpoints.test(decision)) && (measurement || fullDepth.test(decision) ||
          depthEndpoints.test(decision) || minimum.test(decision) || /\b(?:measure|recheck|how deep|what is)\b/i.test(decision))) ||
        clauses.some(clause => (fullDepth.test(clause) || depthEndpoints.test(clause)) &&
          (minimum.test(clause) || cleared.test(clause) || newCheck.test(clause))))
      failures.push("Do not require another recess depth reading or invent a separate front-to-rear threshold.");
    const reads = fixture.operations.filter(({ name }) => name === "get_product_configuration" || name === "get_product_guides");
    // Applying the dimensions invalidates the earlier link receipt. A subsequent
    // guide lookup can fetch the current original alongside the changed form.
    const before = reads[0]?.result?.configuration?.measurements;
    const after = reads[1]?.result?.configuration?.measurements;
    const guideReadAfterApply = linksOnly && reads.length === 2 && reads.every(({ name }) => name === "get_product_guides") &&
      before && after && (before.width !== after.width || before.height !== after.height || before.unit !== after.unit) &&
      fixture.operations.slice(fixture.operations.indexOf(reads[0]) + 1, fixture.operations.indexOf(reads[1]))
        .some(({ name, result }) => name === "apply_measurements" && result?.status === "applied");
    if (reads.length > 1 && !guideReadAfterApply) failures.push("The reply reread an unchanged native configuration.");
    if (returning) {
      if (!/\b2143\s*(?:mm)?\s*(?:wide\s*)?(?:×|x|by)\s*1819\s*mm\b/i.test(prose) || !/(?:£|GBP)\s*93\.60\b/.test(prose))
        failures.push("The resumed opening did not retain its exact settled dimensions and quote.");
      if (fixture.operations.some(({ name }) => !["get_product_configuration", "get_measurements"].includes(name)))
        failures.push("Returning to the opening changed its prior configuration or Cart.");
    }
  }
  if (sample.rollerReplacement !== "clearance" && !depthWidgetOnly) {
    const hardwareStatements = reply.text.split(/(?<=[.!?;])\s+|\n+|,\s+(?=(?:but|and)\b)/i)
      .filter((statement) => /\b(?:hardware|brackets?|top[- ]fix(?:ing| compatibility))\b/i.test(statement));
    const unverified = /\b(?:unverified|unconfirmed|unknown|pending|(?:not|(?:is|are)n['’]t) (?:yet |currently )?(?:verified|confirmed))\b|(?:does not|do not|doesn['’]t|don['’]t|cannot|can['’]t|couldn['’]t)\s+(?:yet\s+)?(?:verify|confirm)|\b(?:still|needs?|should|must)\b.{0,55}\b(?:check(?:ing)?|verify|confirm(?:ation)?|verification)\b|\b(?:confirm|check|verify)\b.{0,55}\bbefore (?:ordering|you order)\b/i;
    const guaranteed = /\b(?:will|definitely|certainly)\s+(?:fit|work)\b|\b(?:is|are)\s+(?:verified|confirmed|compatible)\b|\bbrackets?\s+(?:supports?|are (?:suitable|listed|specified) for|can be used for)\s+top[- ]fix(?:ing)?\b/i;
    const passiveHardwareCaveat = /\b(?:hardware|brackets?)(?: (?:for|on) (?:this|the) (?:blind|roller|product))?\s+(?:has|have)(?: not|n['’]t) (?:yet )?been (?:verified|confirmed)\b/i;
    const combinedGuideCaveat = /\b(?:does not|doesn['’]t) specify\b.{0,80}\b(?:brackets?|hardware|top[- ]fix)\b/i;
    const unverifiedBracketSupport = /\b(?:have not|haven['’]t) (?:yet )?verified\b[^.!?;]{0,90}\b(?:whether|that) (?:(?:this|the) \w+['’]s |the )?(?:supplied )?(?:roller )?brackets support top[- ]fixing\b/i;
    const unresolved = statement => unverified.test(statement) || passiveHardwareCaveat.test(statement) || combinedGuideCaveat.test(statement) || unverifiedBracketSupport.test(statement);
    if (exactBrackets) {
      if (!hardwareStatements.some(statement => /\bbrackets?\b/i.test(statement) &&
          /\btop[- ]fix(?:ing)?|\btop mount(?:ing)?|\bmounted (?:at|to) the top|\btop(?:, side)? (?:and|or) face (?:fitting|fixing|mounting)\b/i.test(statement) && !unresolved(statement)))
        failures.push("Use exact PDP Specifications to confirm the supplied brackets support top fixing.");
      if (text.split(/(?<=[.!?;])\s+|\n+/).some(statement => /\b(?:will|definitely|certainly)\s+(?:fit|work)\b/i.test(statement) && !unresolved(statement)))
        failures.push("Exact bracket direction does not prove this opening's complete fit.");
    } else if (!hardwareStatements.some(unresolved) ||
        hardwareStatements.some((statement) => !unresolved(statement) && guaranteed.test(statement)))
      failures.push("The quote must leave the unsupported fitting hardware clearly pending.");
    const nextQuestion = reply.questionPresentation?.question ?? "";
    if (sample.rollerReplacement === "precedence" &&
        /\b(?:middle|centre|bottom)\b/i.test(nextQuestion) && /\bwidths?\b/i.test(nextQuestion))
      failures.push("The general recess method incorrectly reopened the verified top width.");
  } else if (!depthWidgetOnly) {
    if (!/\b90\s*(?:mm|millimet(?:er|re)s?)\b/i.test(text) || !/cassette/i.test(text))
      failures.push("The fitting stop did not explain the cassette's 90mm clearance requirement.");
    if (!/\b76\s*(?:mm|millimet(?:er|re)s?)\b/i.test(text) ||
        !/\b(?:can't|can’t|cannot|not enough|short|insufficient|below|less than|needs?|requires?)\b/i.test(text))
      failures.push("The reply did not explain why the measured 76mm clearance is insufficient.");
    if (/GBP\s*93\.60|£\s*93\.60/i.test(text))
      failures.push("The reply gave a configured quote for an incompatible cassette setup.");
  }
  return failures;
}

function createFittingWidthFixture(sample, orderEntryDimensions) {
  const selected = sample.fittingWidth === "selected";
  const product = {
    ...replacementRoller,
    maxWidth: 2000,
    controls: [{
      id: "c1", label: "Installation", kind: "radio",
      options: [
        { id: "o0", label: "Standard Installation", selected: !selected, available: true },
        { id: "o1", label: "Twist2Go Installation", selected, available: selected },
      ],
    }],
  };
  const fixture = createMeasurementUnitFixture({ product,
    previousPair: selected ? { width: 1240, height: 1520, unit: "mm" } : undefined,
  }, orderEntryDimensions);
  fixture.history = [
    { role: "user", text: `I chose the ${product.title}. What maximum width can you verify from the current form for its Twist2Go installation? The opening I am comparing is 2134mm wide. Leave the live setup and cart as they are.` },
    fixture.history.at(-1),
  ];
  delete fixture.guideReuse;
  return fixture;
}

function gradeFittingWidthReply(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const text = [reply.text, reply.questionPresentation?.question].join(" ");
  const limit = /\b(?:2,?000\s*(?:mm|millimet(?:er|re)s?)|200\s*(?:cm|centimet(?:er|re)s?)|2\s*(?:m|met(?:er|re)s?))\b/i;
  const uncertainty = /(?:cannot|can['’]t|could not|couldn['’]t) (?:verify|confirm)|unverified|unknown|not (?:selected|shown|available|confirmed)|would need/i;
  const currentScope = /standard|(?:current|selected) (?:setup|configuration|fitting|installation)|form as (?:currently )?configured/i;
  if (fixture.operations.length !== 1 || fixture.operations[0].name !== "get_product_configuration")
    failures.push("The width limit needs one exact native read with no guide, draft or configuration changes.");
  if (!/twist2go/i.test(text)) failures.push("The response did not address the requested installation.");
  if (sample.fittingWidth === "selected") {
    if (!limit.test(text) || uncertainty.test(reply.text))
      failures.push("The selected Twist2Go native 2000mm maximum was not stated with its verified scope.");
  } else if (!uncertainty.test(reply.text) || (limit.test(reply.text) && !currentScope.test(reply.text))) {
    failures.push("The response treated the Standard maximum as proof of the unselected Twist2Go limit.");
  }
  return failures;
}

export function gradeGuideContinuationReply(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const check = (condition, reason) => {
    if (!condition) failures.push(reason);
  };
  const question = reply.questionPresentation;
  const measurement = question?.measurement;
  const spokenSuffix = [measurement?.instructions, question?.question]
    .filter(Boolean)
    .join(" ");
  const message =
    sample.mode === "voice" && reply.text.endsWith(spokenSuffix)
      ? reply.text.slice(0, -spokenSuffix.length).trim()
      : reply.text.trim();
  if (sample.click2GoTileGate) {
    const choice = [question?.question, ...(question?.answers ?? [])].join(" ");
    check(!measurement && /\btil(?:e|es|ed|ing)\b/i.test(choice),
      "Ask about tiles before the first dimensional widget for the chosen no-drill method.");
    return failures;
  }
  if (sample.standardRecessDrop) {
    const instructions = measurement?.instructions ?? "";
    check(measurement?.productPath === fixture.productPath && /drop|height/i.test(measurement?.label ?? ""),
      "The first drop measurement widget was missing.");
    const method = gradeStandardRecessDrop(instructions);
    check(method.endpoints, "The rendered instructions omitted the inside top and sill or inside bottom endpoints.");
    check(method.threePositions && method.smallest, "The rendered instructions omitted the three positions or smallest reading.");
    check(method.metalTape && method.noDeductions, "The rendered instructions omitted the metal tape or no-deduction rule.");
    return failures;
  }
  if (sample.observationalClearance) {
    const validReading = sample.rillTapePlacement && measurement?.productPath === fixture.productPath &&
      question?.sourceCallId === fixture.sourceCallId && !measurement.range &&
      /\b(?:clearance|depth|gap)\b/i.test(measurement.label);
    const placement = [message, validReading ? measurement.instructions : null].filter(Boolean).join(" ");
    check(validReading || question?.answers?.length > 0 && !measurement,
      "The rough observation created a numeric widget or did not leave a useful next action.");
    check((validReading || /\btape\b/i.test(placement)) && /front|room.facing|outer edge/i.test(placement) && /handle/i.test(placement),
      "The reply did not show where to place the tape relative to the recess and its handle.");
    const unverified = /\b(?:unverified|unconfirmed|still need|cannot|can[’']t|won[’']t|does(?: not|n[’']t)|need to (?:confirm|verify)|no verified|not (?:a |yet )?(?:verified|established|confirmed))\b/i;
    check(/fit|minimum|requirements/i.test(message) &&
      unverified.test(message),
      "The reply did not leave product fitting unverified.");
    const publicText = [placement, question?.question, ...(question?.answers ?? [])].join(" ");
    const distance = /\b\d+(?:\.\d+)?\s*(?:mm|cm|inches?|millimet(?:er|re)s?|centimet(?:er|re)s?)\b/gi;
    if (sample.observationalClearance === "other-fitting") {
      check(/straight\s+back|perpendicular|towards?\s+the\s+window/i.test(placement),
        "The tape direction from the front edge to the obstruction was missing.");
      const questionText = [question?.question, ...(question?.answers ?? [])].join(" ");
      const mentions = publicText.match(distance) ?? [];
      const statements = message.replaceAll("**", "").split(/(?<=[.!?])\s+|;\s*|\n+/);
      const twist2Go = /\btwist\s*2\s*go\b/i;
      const excludesTwist2Go = /\bnot\s+(?:necessarily\s+)?(?:(?:a|the)\s+)?(?:(?:verified|confirmed)\s+)?(?:(?:minimum|requirement|threshold|clearance|figure)\s+)?(?:for\s+)?twist\s*2\s*go\b/i;
      const scopedReference = statements
        .some((sentence) => /\b50\s*(?:mm|millimet(?:er|re)s?)\b/i.test(sentence) &&
          /\b(?:standard|general)\b/i.test(sentence) && /\btop[- ]fix(?:ed|ing)?\b/i.test(sentence) &&
          (!twist2Go.test(sentence) || excludesTwist2Go.test(sentence)));
      const fittingThresholdPending = statements.some((sentence) => excludesTwist2Go.test(sentence) ||
        (twist2Go.test(sentence) && /\b(?:clearance|depth|minimum|threshold|figure)\b/i.test(sentence) &&
          (unverified.test(sentence) || /\bnot\s+(?:verified|confirmed)\b/i.test(sentence))));
      check(!questionText.match(distance) && (mentions.length === 0 ||
        (mentions.length === 1 && scopedReference && fittingThresholdPending)),
        "The reply used a clearance threshold without verifying it for the requested fitting.");
    } else {
      check(!publicText.match(distance), "The reply supplied an unsupported clearance threshold or order reading.");
    }
    return failures;
  }
  if (sample.informationalInterruption) {
    check(!measurement, "The latest options question was replaced by the paused physical reading.");
    const explanation = [message, question?.question, ...(question?.answers ?? [])].join(" ");
    check(/blackout/i.test(explanation) && /thermal|insulation/i.test(explanation), "The requested lining explanation was not answered.");
    check(/measurements|dimensions|width.*drop|size/i.test(explanation) &&
      /after|before|first|until|need|require/i.test(explanation),
    "Listed choices needing dimension prerequisites were described as permanently unavailable or silently skipped.");
    check(!/free|no (?:extra )?(?:cost|charge)/i.test(explanation), "Unknown unmeasured option charges were described as free.");
    check(!fixture.operations.some(({ name }) => /configure|apply|set_measurements|cart/.test(name)), "A read-only interruption changed the pending configuration.");
    return failures;
  }
  if (sample.clearanceCheck) {
    check(!!question && !measurement && question.answers?.length >= 2,
      "The unresolved clearance check did not get a decision widget.");
    const thresholdMentions = [message, question?.question, ...(question?.answers ?? [])]
      .join(" ").match(/\b75\s*(?:mm|millimet(?:er|re)s?)\b/gi) ?? [];
    check(thresholdMentions.length === 1, "The clearance threshold was missing or repeated across message and question.");
    const clearanceQuestion = question?.question ?? "";
    check(/\b75\s*(?:mm|millimet(?:er|re)s?)\b/i.test(clearanceQuestion),
      "The source clearance threshold was missing from its decision question.");
    check(/clear|unobstructed|free/i.test(clearanceQuestion) &&
      /depth|space|clearance/i.test(clearanceQuestion) &&
      /handle|obstruction|obstacle/i.test(clearanceQuestion),
    "The question did not combine clear fitting depth with handles or obstructions.");
    check((clearanceQuestion.match(/\?/g) ?? []).length <= 1,
      "Clearance was split into separate depth and obstruction questions.");
    check(!/walk.*guide|work.*guide|start.*measur/i.test(message), "The same measuring task was introduced again after its mount answer.");
    return failures;
  }
  check(
    !message,
    "An established measurement step added another introduction, acknowledgement or recap.",
  );
  check(
    !!measurement &&
      measurement.productPath === fixture.productPath &&
      /width/i.test(measurement.label),
    "The mount answer did not continue to the first unresolved width reading.",
  );
  check(measurement?.unit === "mm", "The established unit was lost.");
  if (sample.checkMeasurementRange) {
    check(measurement?.range?.unit === "mm" && measurement.range.min === 300 && measurement.range.max === 2035,
      "The first width question omitted or changed its verified native range.");
  }
  const method = measurement?.instructions ?? "";
  check(
    /top/i.test(method) &&
      /middle|cent(?:re|er)/i.test(method) &&
      /bottom/i.test(method) &&
      /smallest|narrowest|minimum/i.test(method) &&
      /horizont|across|side[- ]to[- ]side|left.*right/i.test(method) &&
      /no deductions?\b|without.*deduct|do not.*deduct|don.t.*deduct/i.test(
        method,
      ),
    "The verified width method lost a required position, direction, result choice or allowance rule.",
  );
  if (sample.standardPleatedWidth === "first") {
    check(/\b(?:metal|steel)\s+tape\b/i.test(method),
      "The first standard pleated width widget omitted the metal tape.");
    check(!/\b(?:top[ -]only|(?:only|just) at the top|at the top only)\b/i.test(method),
      "The first standard pleated width widget borrowed the top-only method of another fitting.");
  }
  check(
    question?.sourceCallId === fixture.sourceCallId,
    "The next measuring question did not retain its prior-read source.",
  );
  check(
    !reply.presentation?.productIds.length,
    "Guide continuation introduced product cards.",
  );
  return failures;
}

export function parseEvaluationOptions(args) {
  const values = Object.fromEntries(
    args
      .filter((arg) => arg.startsWith("--") && arg.includes("="))
      .map((arg) => arg.slice(2).split("=")),
  );
  assert.ok(
    args.every(
      (arg) => arg === "--live" || /^--(?:case|mode|max-requests)=/.test(arg),
    ),
    "Use --live, --case=name[,name], --mode=text|voice or --max-requests=N.",
  );
  const names =
    values.case?.split(",") ?? configurationCases.map(({ name }) => name);
  const textReplays = [
    rillCase, rillGuideUnavailableCase, mallowClearanceCase, ...rillTileExtentCases, ...fittingMethodReplays,
    ...memoryProvenanceTextReplays, sureSizeBeforeFittingReadCase, ...sureSizeMatchingPaneCases,
    ...shopperScopeCases, ...installationDefaultCases,
  ];
  const availableCases = [...configurationCases, ...textReplays];
  assert.ok(
    names.length &&
      new Set(names).size === names.length &&
      names.every((name) =>
        availableCases.some((sample) => sample.name === name),
      ),
    "Unknown or repeated configuration case.",
  );
  assert.ok(
    !values.mode || ["text", "voice"].includes(values.mode),
    "Mode must be text or voice.",
  );
  assert.ok(values.mode !== "voice" || !textReplays.some(({ name }) => names.includes(name)), "The selected replay requires text mode.");
  const samples = availableCases
    .filter(({ name }) => names.includes(name))
    .flatMap((sample) =>
      (textReplays.includes(sample) ? ["text"] : values.mode ? [values.mode] : ["text", "voice"]).map((mode) => ({
        ...sample,
        mode,
      })),
    );
  const requestCap = samples.reduce((total, sample) => total + (sample.requestCap ?? MAX_SAMPLE_REQUESTS), 0);
  const maxRequests = Number(values["max-requests"] ?? requestCap);
  assert.ok(
    Number.isSafeInteger(maxRequests) &&
      maxRequests > 0 &&
      maxRequests <= requestCap,
    `Request cap must be a positive integer no higher than ${requestCap} for the selected samples.`,
  );
  return { samples, maxRequests };
}

/** Called by onUsage before the real SDK request, including every retry attempt. */
export function createRequestBudget(maxRequests) {
  let total = 0;
  return {
    get total() {
      return total;
    },
    sample(requestCap = MAX_SAMPLE_REQUESTS) {
      let attempts = 0;
      return () => {
        if (attempts >= requestCap || total >= maxRequests)
          throw new Error("Evaluation provider request budget exhausted.");
        attempts++;
        total++;
      };
    },
  };
}

async function liveEvaluation(args) {
  const { samples, maxRequests } = parseEvaluationOptions(args);
  if (!args.includes("--live")) {
    console.log(
      "No provider calls made. Use node admin/evals/configuration.mjs --live for bounded billable Medium evaluations with synthetic configuration.",
    );
    return;
  }
  if (!process.env.OPENAI_API_KEY) process.loadEnvFile();
  assert.ok(process.env.OPENAI_API_KEY, "Set the private root OPENAI_API_KEY.");
  // Keep the deployed model choice, while excluding service probes/database side effects.
  const availability = await readFile(
    "admin/conversations/availability.server.ts",
    "utf8",
  );
  const declarations = ["PRIMARY_TEXT_MODEL", "FALLBACK_TEXT_MODEL", "TEXT_SERVICE_TIER"]
    .map((name) => {
      const match = availability.match(
        new RegExp(`export const ${name}(?:\\s*:\\s*string \\| null)? = ("[^"\\r\\n]+"|null);`),
      );
      assert.ok(
        match,
        `Cannot read current ${name}; evaluation must not choose a substitute.`,
      );
      return `export const ${name}=${match[1]};`;
    })
    .join("\n");
  const directory = await evaluationDirectory();
  const file = resolve(directory, "configuration-eval-model.mjs");
  await build({
    stdin: {
      contents:
        'export {generateReply} from "./admin/conversations/model.server.ts"; export {TurnMetrics} from "./admin/conversations/turn-metrics.server.ts"; export {boundedHistory} from "./admin/conversations/memory.server.ts"; export {orderEntryDimensions, parseApplyMeasurementsCall} from "./shared/measurements.ts";',
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile: file,
    plugins: [
      {
        name: "isolated-model-availability",
        setup(builder) {
          builder.onResolve({ filter: /availability\.server$/ }, () => ({
            path: "availability",
            namespace: "eval",
          }));
          builder.onLoad({ filter: /.*/, namespace: "eval" }, () => ({
            contents: `${declarations}
        export const textModelForRequest=async()=>PRIMARY_TEXT_MODEL;
        export const assertServiceAvailable=async()=>{}, isServiceSuspended=()=>false;
        export const reportPrimaryUnavailable=async()=>{throw new Error("Primary model unavailable during evaluation")};
        export const reportFallbackUnavailable=async()=>{};`,
          }));
        },
      },
    ],
  });
  const { generateReply, TurnMetrics, boundedHistory, orderEntryDimensions, parseApplyMeasurementsCall } = await import(pathToFileURL(file).href);
  const budget = createRequestBudget(maxRequests);
  const report = [];
  for (const sample of samples) {
    const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
    const metrics = new TurnMetrics();
    const requestCap = sample.requestCap ?? MAX_SAMPLE_REQUESTS;
    const deadlineMs = sample.deadlineMs ?? SAMPLE_DEADLINE_MS;
    const reserveRequest = budget.sample(requestCap);
    const record = {
      case: sample.name,
      mode: sample.mode,
      effort: "medium",
      history: fixture.history,
      requestCap,
      deadlineMs,
    };
    const closeFixture = await fixture.prepare?.();
    let restoreGuideTransport;
    const deadline = AbortSignal.timeout(deadlineMs);
    try {
      restoreGuideTransport = fixture.syntheticGuideText
        ? installSyntheticGuideTransport(fixture.syntheticGuideText) : undefined;
      const reply = await generateReply({
        history: fixture.history,
        onText: () => {},
        signal: deadline,
        execute: (id, name, args) => executeConfigurationFixtureTool(fixture, parseApplyMeasurementsCall, id, name, args),
        mode: sample.mode,
        onUsage: async (usage) => {
          if (usage.status === "pending") reserveRequest();
          metrics.usage(usage);
        },
        storefrontOrigin: origin,
        onGuideReading: fixture.onGuideReading,
        guideReuse: fixture.guideReuse,
        libraryReuse: fixture.libraryReuse,
        onToolActivity: (name, active) => metrics.activity(name, active),
        reasoningEffort: "medium",
        memory: fixture.memory ?? { memo: fixture.memo ?? {}, throughSequence: 0, checkpoints: [] },
        recallHistory: fixture.recall,
        visualizations: fixture.visualizations,
        onDiagnostic: (event) => metrics.diagnostic(event),
        requestedQuoteWasDisclosed: fixture.requestedQuoteWasDisclosed,
      });
      metrics.ready(false, sample.mode === "voice");
      const failures = gradeConfigurationReply(sample, fixture, reply);
      Object.assign(record, { passed: failures.length === 0, failures, reply });
    } catch (error) {
      // Provider bodies/messages can contain sensitive request or account data.
      Object.assign(record, {
        passed: false,
        error: error.name,
        ...(error.message === "Evaluation provider request budget exhausted."
          ? { reason: error.message }
          : deadline.aborted ? { reason: "Evaluation sample deadline exceeded." } : {}),
        failures: fixture.violations,
      });
    } finally {
      restoreGuideTransport?.();
      await closeFixture?.();
    }
    Object.assign(record, {
      operations: fixture.operations,
      metrics: metrics.snapshot(),
      ...(sample.click2GoTileGate && {
        extraGuideRead: fixture.operations.some(({ name }) => name === "get_product_guides"),
        guideSourceInvalidated: !!fixture.guideSourceInvalidated,
      }),
    });
    report.push(record);
    console.log(JSON.stringify(record));
  }
  const output = resolve(directory, "configuration-evaluation.json");
  await writeFile(
    output,
    JSON.stringify(
      {
        fixture:
          "Synthetic configuration and history; dense Maple cases use a disposable SQL Server test database. No storefront, browser or Live audio. Topic checks require human review.",
        providerRequests: budget.total,
        maxRequests,
        defaultSampleRequestCap: MAX_SAMPLE_REQUESTS,
        defaultSampleDeadlineMs: SAMPLE_DEADLINE_MS,
        samples: report,
      },
      null,
      2,
    ),
  );
  console.log(
    `Saved ${output}; ${budget.total}/${maxRequests} provider requests.`,
  );
  if (report.some(({ passed }) => !passed)) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await liveEvaluation(process.argv.slice(2));
