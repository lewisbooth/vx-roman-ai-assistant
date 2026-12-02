"use strict";

const recess = String.raw`(?:the\s+)?(?:window\s+)?(?:recess|opening)`;
const upperEdge = String.raw`(?:inside\s+top(?:\s+edge)?|top\s+inside(?:\s+edge)?)`;
const lowerEdge = String.raw`(?:inside\s+bottom(?:\s+edge)?|bottom\s+inside(?:\s+edge)?)`;
const top = String.raw`(?:${upperEdge}(?:\s+of\s+${recess})?|top(?:\s+edge)?\s+of\s+${recess})`;
const bottom = String.raw`(?:(?:window\s*)?sill|${lowerEdge}(?:\s+of\s+${recess})?|bottom(?:\s+edge)?\s+of\s+${recess})`;
const endpoints = new RegExp(
  String.raw`\b(?:from|between)\s+(?:the\s+)?${top}(?:\s+(?:straight|vertically|directly|down))*\s+(?:to|and)\s+(?:the\s+)?${bottom}\b(?!\s+(?:edge|of)\b)`,
  "i",
);

function gradeStandardRecessDrop(instructions) {
  const text = instructions.replace(/\s+/g, " ");
  return {
    endpoints: endpoints.test(text) && !/\bbay\b/i.test(text),
    threePositions: /\bleft\b/i.test(text) && /\b(?:middle|cent(?:re|er))\b/i.test(text) && /\bright\b/i.test(text),
    smallest: /\b(?:smallest|shortest|lowest|minimum|least)\b/i.test(text),
    metalTape: /\b(?:metal|steel)\s+tape\b/i.test(text),
    noDeductions: /(?:\b(?:no|without|don.t|do not)\b[^.!?]*\b(?:deduct\w*|adjust\w*|subtract\w*)\b|\b(?:we[’']ll\s+|(?:the (?:store|manufacturer)|we)\s+(?:will\s+)?)(?:make\w*|handle\w*|apply|take care of)\b[^.!?]*\bdeductions?\b)/i.test(text),
  };
}

module.exports = { gradeStandardRecessDrop };
