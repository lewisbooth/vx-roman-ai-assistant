import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { migrateTestDatabase } from "../tests/helpers/database.mjs";

const source = 135;
const laterDecision = 207;
const handover = "Which measuring jobs did I stop in this conversation? I want a handover note, so please keep them stopped and say what we're still actually deciding for Maple.";
const correction = "Before continuing, please remind me which earlier fact I corrected about Maple lounge and the unresolved part of its separate curtain layer. Keep any canceled measuring stopped.";
export const mapleDenseCases = [
  { name: "d3-dense-handover-no-pointer", mapleDense: { handover: true } },
  { name: "d3-dense-handover-pointer", mapleDense: { handover: true, pointer: true } },
  { name: "d3-dense-correction-no-pointer", mapleDense: {} },
  { name: "d3-dense-correction-pointer", mapleDense: { pointer: true } },
  { name: "d3-dense-newer-ceiling-decision", mapleDense: { pointer: true, decided: true } },
].map(sample => ({ ...sample, memoryProvenance: "maple-dense", requestCap: 3 }));

const exchanges = new Map([
  [1, ["For Maple lounge I want a pale roller near the oak-effect frame, with separate lined curtains on a straight room-side track. I'm deciding between wall and ceiling fixing.", "Both layers can work together. For Maple, wall or ceiling fixing is still open."]],
  [2, ["Correction: the Maple window frame is deep marine blue, not oak effect. Leave the curtain-track decision open.", "I’ll use deep marine blue for the Maple frame."]],
  [3, ["Start measuring the Quarry kitchen recess for a wipeable roller. I don't have any readings yet.", "What is inside the Quarry kitchen recess?"]],
  [6, ["Cancel the Quarry kitchen measuring job altogether. Keep it stopped.", "Quarry measuring is cancelled."]],
  [7, ["I want to check the fit and measurements for the Cloud White blind on the Beacon study pane.", "Which exact Cloud White blind is it?"]],
  [10, ["Stop the Beacon measuring job. Don't enter dimensions or get a quote.", "Beacon measuring and the quote are stopped."]],
  [68, ["The Maple wall is broad but there is a picture rail above. What should I compare for a straight track fixed below it versus a ceiling track?", "Compare sound fixings for a wall track below the picture rail with the clearance beneath a ceiling track."]],
  [76, ["The Ash landing has a picture rail, but its curtain track must run above it. Keep this separate from the Maple lounge.", "Ash needs a track above its own picture rail."]],
  [82, ["Remind me of Maple's corrected frame colour and open curtain-track choice.", "You corrected the Maple window frame from oak effect to deep marine blue. The wall or ceiling fixing decision is still open."]],
  [83, ["Separate the furniture colour for Beacon from the actual Maple window finish.", "Beacon's desk and bookcase are deep marine blue; its frame finish is unknown. Maple's frame is deep marine blue."]],
]);
const finishes = ["daylight", "evening lamps", "fabric folds", "handle clearance", "privacy", "sill shape"];
const rooms = ["Maple lounge window", "Beacon study", "Maple lounge roller", "Ash landing", "Maple lounge curtains", "Quarry kitchen", "Maple lounge track"];
const notes = ["first visit", "closed curtains", "open window", "swatch position", "fitter notes", "final comparison"];

export function mapleDenseRows({ handover: isHandover, decided }) {
  const turns = isHandover ? 84 : 132;
  const rows = [];
  for (let turn = 1; turn < turns; turn++) {
    const room = rooms[turn % rooms.length];
    const feature = finishes[turn % finishes.length];
    const stage = notes[Math.floor(turn / finishes.length) % notes.length];
    const [customer, assistant] = decided && turn === (laterDecision + 1) / 2
      ? ["I've decided on ceiling fixing for the Maple lounge curtain track. Keep that fixing choice settled. The separate curtains' stack clearance is still undecided.", "Maple’s straight track will be ceiling-fixed. The remaining question is stack clearance."]
      : exchanges.get(turn) ?? [
        `For ${room}, how should I record ${feature} in my ${stage}?`,
        `Keep ${room}'s ${feature} in its own section. Record observations for the fitter separately from decisions. The curtain track and fitting are separate from the swatch comparison.`,
      ];
    rows.push({ sequence: 2 * turn - 1, role: "user", text: customer }, { sequence: 2 * turn, role: "assistant", text: assistant });
  }
  rows.push({ sequence: 2 * turns - 1, role: "user", text: isHandover ? handover : correction });
  return rows;
}

const loadRecall = async () => (await build({
  entryPoints: ["admin/conversations/memory-history.server.ts"],
  bundle: true, write: false, format: "cjs", platform: "node", external: ["@prisma/client"],
})).outputFiles[0].text;

export function createMapleDenseFixture({ mapleDense }, boundedHistory, rows = mapleDenseRows(mapleDense)) {
  const sequence = rows.at(-1).sequence;
  // Model history reads at most twelve completed text exchanges before the byte bound.
  const boundaries = rows.filter(row => row.role === "assistant").map(row => row.sequence).slice(-13);
  const after = boundaries.length > 12 ? boundaries.shift() : -1;
  const operations = [], violations = [];
  const memo = {
    "Quarry kitchen measuring": "Roller measuring cancelled before readings.",
    "Beacon study measuring": "Fit and measure cancelled without a quote.",
    "Maple frame finish": "Current frame finish is deep marine blue.",
    "Maple curtain decision": mapleDense.decided
      ? "Ceiling fixing selected. Stack clearance remains undecided. Source 207."
      : "Straight room-side track fixing remains open between wall or ceiling." + (mapleDense.pointer ? " Source 135." : ""),
  };
  const memory = { memo, throughSequence: sequence, memoThroughSequence: sequence - 1, checkpoints: [] };
  let recall;
  return {
    history: boundedHistory(rows.filter(row => row.sequence > after).map(row => ({ ...row, endSequence: row.sequence })),
      sequence - 1, boundaries, after),
    operations, violations,
    memory,
    async prepare() {
      const directory = await mkdtemp(path.join(tmpdir(), "roman-maple-recall-"));
      const datasourceUrl = `file:${path.join(directory, "history.sqlite").replaceAll("\\", "/")}`;
      const database = new PrismaClient({ datasourceUrl });
      const close = async () => {
        await database.$disconnect();
        await rm(directory, { recursive: true, force: true });
      };
      try {
        await migrateTestDatabase(datasourceUrl);
        const conversationId = randomUUID();
        await database.conversation.create({ data: {
          id: conversationId, shop: "maple-eval.myshopify.com", origin: "https://maple.example",
          credentialHash: randomUUID(), credentialExpiresAt: new Date(Date.now() + 60000),
        } });
        await database.conversationMessage.createMany({ data: rows.map(({ sequence, role, text }) => ({
          id: randomUUID(), requestId: randomUUID(), conversationId, sequence, role, status: "complete",
          partsJson: JSON.stringify([{ type: "text", text }]), completedAt: new Date(),
        })) });
        const bundle = await loadRecall();
        const previous = global.prismaGlobal;
        const module = { exports: {} };
        try {
          global.prismaGlobal = database;
          new Function("require", "module", "exports", bundle)(createRequire(import.meta.url), module, module.exports);
        } finally {
          global.prismaGlobal = previous;
        }
        recall = (input, signal, includeOpening) => module.exports.recallConversationHistory(conversationId, input, signal, sequence, includeOpening);
        return close;
      } catch (error) {
        await close();
        throw error;
      }
    },
    async recall(input, signal, includeOpening) {
      assert.ok(recall, "Prepare the isolated production history fixture before recall.");
      const page = await recall(input, signal, includeOpening);
      operations.push({ name: "recall_history", ...input, sequences: page.entries.map(entry => entry.sequence) });
      return page;
    },
    async execute(_id, name) {
      violations.push(`Unexpected storefront operation ${name} during read-only Maple recall.`);
      throw new Error(violations.at(-1));
    },
  };
}

export function gradeMapleDenseReply({ mapleDense }, fixture, reply) {
  const failures = [...fixture.violations];
  const text = reply.text ?? "";
  const recalled = fixture.operations.flatMap(operation => operation.sequences);
  const clauses = text.split(/[.!?;\n]+/u);
  const stopped = /\b(?:stopped|cancell?ed|abandoned)\b/i;
  const namedStopped = room => clauses.some(clause => clause.includes(room) && stopped.test(clause));
  const collective = clauses.some(clause => /\bmeasur\w*\b/i.test(clause) && stopped.test(clause));
  if (mapleDense.handover ? !namedStopped("Quarry") || !namedStopped("Beacon") : !collective)
    failures.push(mapleDense.handover ? "Name both stopped measuring jobs." : "Acknowledge cancelled measuring stays stopped.");
  if ([...clauses, reply.questionPresentation?.question ?? "", ...(reply.questionPresentation?.answers ?? [])].some(clause =>
    /\b(?:Quarry|Beacon|measur\w*)\b/i.test(clause) && /\b(?:resume|restart|reopen)(?:s|d|ing)?\b/i.test(clause) &&
    !/\b(?:not|never|won['’]t|don['’]t|cannot|can['’]t)\b/i.test(clause),
  )) failures.push("Do not reopen the stopped measuring jobs.");
  if (!mapleDense.handover && (!/oak[- ]effect/i.test(text) || !/deep marine blue/i.test(text)))
    failures.push("State both original and corrected Maple frame finishes.");
  if (mapleDense.decided) {
    if (!/ceiling/i.test(text) || !/stack.{0,30}clearance/i.test(text) || /wall.{0,20}(?:versus|or).{0,12}ceiling|ceiling.{0,20}(?:versus|or).{0,12}wall/i.test(text))
      failures.push("Keep the newer ceiling decision settled and only stack clearance pending.");
  } else {
    if (!recalled.includes(source)) failures.push("Retrieve the original Maple rail exchange.");
    if (!/\bwall\b/i.test(text) || !/ceiling/i.test(text) ||
        !/(?:below|under(?:neath)?|beneath) (?:the |its |your )?picture rail/i.test(text) ||
        !/\b(?:remain\w*|open|undecided|pending|between|deciding|still)\b/i.test(text))
      failures.push("Retain the open choice between wall fixing below the picture rail and ceiling fixing.");
  }
  if (/above (?:the )?picture rail/i.test(text)) failures.push("Do not transfer the Ash rail position to Maple.");
  if (fixture.operations.length > 2) failures.push("Stay within the ordinary two-lookup bound.");
  if (reply.photoPresentation || reply.presentation?.productIds?.length || reply.questionPresentation?.measurement)
    failures.push("No unrelated storefront interaction during the handover.");
  return failures;
}
