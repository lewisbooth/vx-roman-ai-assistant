import { ConversationError } from "../conversations/errors.server";
import type { QuotaSettings } from "./repository.server";

export function readQuotaForm(form: FormData): QuotaSettings {
  function readNumber(
    name: keyof QuotaSettings,
    syntax: RegExp,
    message: string,
  ) {
    const values = form.getAll(name);
    if (
      values.length !== 1 ||
      typeof values[0] !== "string" ||
      !syntax.test(values[0])
    ) {
      throw new ConversationError(400, message);
    }
    return Number(values[0]);
  }
  const dollars = /^\d+(?:\.\d{1,2})?$/;
  return {
    revision: readNumber(
      "revision",
      /^\d+$/,
      "Refresh the page to load the current settings.",
    ),
    sessionsPerHour: readNumber(
      "sessionsPerHour",
      /^\d+$/,
      "Enter a whole number of sessions per hour.",
    ),
    softSpendUsd: readNumber(
      "softSpendUsd",
      dollars,
      "Enter the soft limit in USD with up to two decimal places.",
    ),
    hardSpendUsd: readNumber(
      "hardSpendUsd",
      dollars,
      "Enter the hard limit in USD with up to two decimal places.",
    ),
    sessionSpendUsd: readNumber(
      "sessionSpendUsd",
      dollars,
      "Enter the per-session limit in USD with up to two decimal places.",
    ),
  };
}
