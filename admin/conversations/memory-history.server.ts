import prisma from "../db.server";
import { parseRecallHistory } from "./memory.server";

/** Private, conversation-scoped evidence retrieval. Never a customer API/tool. */
export async function recallConversationHistory(conversationId: string, input: unknown, signal: AbortSignal, requestSequence: number, includeOpening: boolean) {
  const { query, beforeSequence } = parseRecallHistory(input);
  const terms = query.split(/\s+/u).filter(Boolean).slice(0, 8);
  signal.throwIfAborted();
  const ceiling = Math.min(beforeSequence ?? requestSequence, requestSequence);
  const sequence = { sequence: { lt: ceiling } };
  const messageWhere = { conversationId, status: { not: "pending" }, ...sequence };
  const matchWhere = { ...messageWhere, AND: terms.map((term) => ({ partsJson: { contains: term } })) };
  const messageSelect = { id: true, sequence: true, role: true, partsJson: true, createdAt: true } as const;
  const toolWhere = {
    conversationId, status: { in: ["complete", "failed"] },
    assistant: sequence,
    name: { notIn: ["ask_question", "ask_measurement", "present_photos", "show_products"] },
  };
  const toolSelect = { id: true, name: true, status: true, argumentsJson: true, resultJson: true, error: true, completedAt: true, assistant: { select: { sequence: true } } } as const;
  const [matches, firstCustomer, captions, directTools] = await Promise.all([
    prisma.conversationMessage.findMany({
      where: matchWhere, orderBy: { sequence: "desc" }, take: 12, select: messageSelect,
    }),
    terms.length && includeOpening ? prisma.conversationMessage.findFirst({
      where: { ...matchWhere, role: "user" }, orderBy: { sequence: "asc" }, select: { sequence: true },
    }) : null,
    prisma.voiceTranscript.findMany({
      where: { conversationId, ...sequence,
        ...(terms.length ? { OR: terms.map((term) => ({ text: { contains: term } })) } : {}),
      }, orderBy: { sequence: "desc" }, take: 6,
      select: { sequence: true, voiceId: true },
    }),
    prisma.toolInvocation.findMany({
      where: { ...toolWhere,
        ...(terms.length ? { AND: terms.map((term) => ({ OR: [
          { resultJson: { contains: term } }, { argumentsJson: { contains: term } }, { name: { contains: term } },
        ] })) } : {}),
      }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 8,
      select: toolSelect,
    }),
  ]);
  signal.throwIfAborted();
  // Names often appear in the introduction, while corrections and open decisions
  // follow as "it" or "the bay". Reserve up to four customer messages around
  // that first mention, leaving the rest of the page for the latest matches.
  const targetedFirstPage = terms.length > 1 && beforeSequence === null && matches.length === 12;
  const recentCustomerMatches = matches.filter(message => message.role === "user").slice(0, 2);
  const [opening, customerMatches] = await Promise.all([
    firstCustomer ? prisma.conversationMessage.findMany({
      where: { ...messageWhere, role: "user", sequence: {
        gte: firstCustomer.sequence, lte: firstCustomer.sequence + 6, lt: ceiling,
      } },
      orderBy: { sequence: "asc" }, take: 4, select: messageSelect,
    }) : [],
    targetedFirstPage && recentCustomerMatches.length < 2 ? prisma.conversationMessage.findMany({
      where: { ...matchWhere, role: "user" },
      orderBy: { sequence: "desc" }, take: 2, select: messageSelect,
    }) : targetedFirstPage ? recentCustomerMatches : [],
  ]);
  signal.throwIfAborted();
  // Targeted queries can otherwise return a page of advisor recaps while
  // omitting the customer's original wording. Reserve at most two slots from
  // the same twelve-message budget. The cursor only follows the contiguous
  // ordinary match prefix, so adding an older shopper row cannot skip a gap.
  const usualMatches = matches.slice(0, 12 - opening.length);
  const usualIds = new Set([...opening, ...usualMatches].map(message => message.id));
  const extraOriginals = customerMatches.filter(message => !usualIds.has(message.id));
  const pinned = extraOriginals.length ? [...opening, ...customerMatches] : opening;
  const messages = new Map(pinned.map((message) => [message.id, message]));
  const recent: typeof matches = [];
  for (const message of extraOriginals.length ? matches : usualMatches) {
    if (messages.size >= 12 && !messages.has(message.id)) break;
    recent.push(message);
    messages.set(message.id, message);
  }
  const nearbyCustomerIds = new Set(opening.slice(1).map((message) => message.id));
  // Customer window/layer names usually occur in prose, not native arguments.
  // Only a matching assistant turn can contribute linked proof. Nearby customer
  // statements do not establish a relationship to any receipt.
  // Voice advisor turns are stored as context messages, but own the same
  // confirmed tool receipts as text assistant turns.
  const assistantIds = usualMatches.filter((message) =>
    message.role === "assistant" || message.role === "context").map((message) => message.id);
  const linkedTools = terms.length && assistantIds.length ? await prisma.toolInvocation.findMany({
    where: { ...toolWhere, assistantId: { in: assistantIds } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 8, select: toolSelect,
  }) : [];
  signal.throwIfAborted();
  const tools = [...new Map([...linkedTools, ...directTools].map((tool) => [tool.id, tool])).values()].slice(0, 8);
  const fragments = captions.length ? await prisma.voiceTranscript.findMany({
    where: { conversationId, ...sequence, OR: captions.map((caption) => ({
      voiceId: caption.voiceId, sequence: { gte: Math.max(0, caption.sequence - 12), lte: caption.sequence + 12, lt: ceiling },
    })) }, orderBy: { sequence: "asc" }, take: 150,
    select: { sequence: true, role: true, text: true, createdAt: true },
  }) : [];
  signal.throwIfAborted();
  const entries: { source: string; sequence: number; text: string }[] = [];
  let bytes = 0;
  const append = (source: string, sequence: number, content: unknown) => {
    const text = JSON.stringify(content);
    if (bytes + Buffer.byteLength(text, "utf8") > 24_000) return;
    bytes += Buffer.byteLength(text, "utf8");
    entries.push({ source, sequence, text });
  };
  const appendTool = (tool: (typeof tools)[number]) =>
    append(`tool:${tool.id}`, tool.assistant.sequence, { name: tool.name, status: tool.status, at: tool.completedAt, arguments: JSON.parse(tool.argumentsJson), result: tool.resultJson ? JSON.parse(tool.resultJson) : null, error: tool.error });
  // Matched-turn receipts have first claim on the existing result byte budget;
  // later generic matches must not crowd out evidence for the requested event.
  const linkedIds = new Set(linkedTools.map((tool) => tool.id));
  for (const tool of tools.filter((tool) => linkedIds.has(tool.id))) appendTool(tool);
  for (const message of messages.values())
    append(`message:${message.sequence}`, message.sequence, {
      role: message.role, at: message.createdAt, parts: JSON.parse(message.partsJson),
      ...(nearbyCustomerIds.has(message.id) ? { nearby: true } : {}),
    });
  for (const tool of tools.filter((tool) => !linkedIds.has(tool.id))) appendTool(tool);
  if (fragments.length) append(`voice:${fragments[0].sequence}`, fragments[0].sequence, fragments);
  const sequences = [...recent.map((row) => row.sequence), ...tools.map((row) => row.assistant.sequence), ...captions.map((row) => row.sequence)];
  // An early opening must not skip the middle of a full match page.
  const nextBeforeSequence = matches.length > recent.length ? recent[recent.length - 1].sequence :
    sequences.length ? Math.min(...sequences) : null;
  return {
    referenceOnly: true,
    entries: entries.sort((a, b) => a.sequence - b.sequence),
    nextBeforeSequence,
    note: "Historical reference, not live state or fresh consent. Results are bounded; narrow the query or use nextBeforeSequence to look further back. Raw records remain stored.",
  };
}
