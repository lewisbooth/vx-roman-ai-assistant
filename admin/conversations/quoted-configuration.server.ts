import {
  displayedAmountPattern, parseProductConfigurationCall, parseProductConfigurationResult,
  type ProductConfiguration,
} from "../../shared/product-configuration";
import { parseQuestionPart } from "../../shared/questions";
import { sameQuotedConfiguration } from "./quoted-configuration";

function publiclyMentions(partsJson: string, amount: RegExp, shopper: boolean): boolean {
  try {
    const parts = JSON.parse(partsJson);
    if (!Array.isArray(parts) || !parts.length || parts.length > 32 || (shopper && parts.length !== 1)) return false;
    return parts.some(part => {
      if (part?.type === "text" && Object.keys(part).length === 2 && typeof part.text === "string")
        return amount.test(part.text);
      return !shopper && part?.type === "question" && !part.voiceReply && amount.test(parseQuestionPart(part).question);
    });
  } catch {
    return false;
  }
}

/** Evidence that this exact price and native setup were disclosed. Purchase consent is separate. */
export async function wasRequestedQuoteDisclosed(
  conversationId: string, assistantId: string, configuration: ProductConfiguration,
): Promise<boolean> {
  const price = configuration.configuredPrice;
  if (!price || !displayedAmountPattern.test(price)) return false;
  const { default: prisma } = await import("../db.server");
  const escaped = price.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  // Exact display currency and digits. A partial price, discount or differently prefixed currency is insufficient.
  const amount = new RegExp("(?<![\\p{L}\\p{N}\\p{Sc}+−-])(?<!\\d[.,])" + escaped +
    "(?![\\p{L}\\p{N}\\p{Sc}]|[.,]\\d)", "u");
  const reply = await prisma.conversationMessage.findFirst({
    where: { id: assistantId, conversationId, role: "assistant", status: { in: ["pending", "complete"] } },
    select: { requestId: true, sequence: true },
  });
  if (!reply) return false;
  const shopper = await prisma.conversationMessage.findFirst({
    where: { conversationId, requestId: reply.requestId, sequence: reply.sequence - 1, role: "user", status: "complete" },
    select: { partsJson: true },
  });
  if (!shopper || !publiclyMentions(shopper.partsJson, amount, true)) return false;

  const receipts = await prisma.toolInvocation.findMany({
    where: {
      conversationId, name: "configure_product", status: "complete", error: null,
      argumentsJson: { contains: '"productPath":' + JSON.stringify(configuration.productPath) },
      resultJson: { contains: '"priceReviewRequired":true' },
      assistant: { conversationId, role: "assistant", status: "complete", sequence: { lt: reply.sequence - 1 } },
    },
    orderBy: { createdAt: "desc" }, take: 16,
    select: {
      id: true, argumentsJson: true, resultJson: true,
      assistant: { select: {
        partsJson: true,
        toolInvocations: {
          where: { name: { in: ["configure_product", "apply_measurements", "navigate"] } },
          orderBy: { createdAt: "desc" }, take: 1, select: { id: true },
        },
      } },
    },
  });
  return receipts.some(receipt => {
    if (!receipt.resultJson || receipt.assistant.toolInvocations[0]?.id !== receipt.id ||
        !publiclyMentions(receipt.assistant.partsJson, amount, false)) return false;
    try {
      const call = parseProductConfigurationCall("configure_product", JSON.parse(receipt.argumentsJson));
      const result = parseProductConfigurationResult("configure_product", JSON.parse(receipt.resultJson));
      return call.arguments.productPath === configuration.productPath && result.status === "applied" &&
        result.priceReviewRequired === true && !!result.configuration && sameQuotedConfiguration(configuration, result.configuration);
    } catch {
      return false;
    }
  });
}
