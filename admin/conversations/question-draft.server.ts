import { askQuestionToolDefinition, parseQuestionCall, questionMessage } from "../../shared/questions";
import type { ReplyDraftContent } from "../../shared/reply-stream";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";

// Upper bounds include JSON escaping. Oversized or differently ordered arguments
// simply use the normal completed-call path.
const maxHeaderChars = 16_384;
const maxMessageChars = askQuestionToolDefinition.parameters.properties.message.maxLength * 6;
const headerKeys = askQuestionToolDefinition.parameters.required.filter((key) => key !== "message");
const stringPrefix = /^(?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/u;

/** Decodes the public message of one strict ask_question call, never its trailing private memory. */
export class QuestionDraftDecoder {
  callId?: string;
  private item?: { id: string; index: number };
  private sawFunction = false;
  private buffer = "";
  private decoded = "";
  private header?: Omit<ReplyDraftContent, "text">;
  private text?: string;
  private finished = false;

  constructor(private verifyProductIds: (ids: string[]) => string[]) {}

  read(event: ResponseStreamEvent): ReplyDraftContent | null | undefined {
    if (event.type === "response.output_item.added" && event.item.type === "function_call") {
      const item = event.item;
      if (this.sawFunction || item.name !== "ask_question" || !item.id || !item.call_id || item.call_id.length > 200)
        return this.discard();
      this.sawFunction = true;
      this.callId = item.call_id;
      this.item = { id: item.id, index: event.output_index };
      return this.push(item.arguments);
    }
    if (event.type === "response.function_call_arguments.delta" && this.item &&
        event.item_id === this.item.id && event.output_index === this.item.index)
      return this.push(event.delta);
  }

  private push(delta: string): ReplyDraftContent | null | undefined {
    if (this.finished || !delta) return;
    const limit = (this.header ? 0 : maxHeaderChars) + maxMessageChars + 1;
    this.buffer += delta.slice(0, limit - this.buffer.length);
    try {
      if (!this.header) {
        // A nested member cannot finish the outer header. JSON.parse requires
        // the prefix plus its closing brace to be a complete object.
        for (const marker of this.buffer.matchAll(/,\s*"message"\s*:\s*"/gu)) {
          if (marker.index > maxHeaderChars) break;
          let fields: Record<string, unknown>;
          try {
            fields = JSON.parse(this.buffer.slice(0, marker.index) + "}");
          } catch {
            continue;
          }
          const keys = Object.keys(fields);
          if (keys.length !== headerKeys.length || headerKeys.some((key, index) => keys[index] !== key))
            return this.discard();
          const { productIds, question, answers } = parseQuestionCall({ ...fields, message: "" });
          this.header = { productIds: this.verifyProductIds(productIds), question, answers };
          this.buffer = this.buffer.slice(marker.index + marker[0].length);
          break;
        }
        if (!this.header) return this.buffer.length > maxHeaderChars ? this.discard() : undefined;
      }
      const encoded = stringPrefix.exec(this.buffer)![0];
      const remaining = this.buffer.slice(encoded.length);
      if (encoded.length > maxMessageChars) return this.discard();
      if (remaining.startsWith('"')) {
        this.finished = true;
        this.buffer = "";
      } else if (remaining && !/^\\(?:u[\da-fA-F]{0,3})?$/u.test(remaining)) {
        return this.discard();
      } else if (this.buffer.length >= maxMessageChars + 1) {
        return this.discard();
      } else {
        // Only an incomplete escape needs to be decoded alongside the next delta.
        this.buffer = remaining;
      }
      this.decoded += JSON.parse('"' + encoded + '"');
      // A provider can split the two halves of an emoji across argument deltas.
      const text = questionMessage(this.decoded.replace(/[\uD800-\uDBFF]$/u, ""), this.header.question);
      if (text === this.text) return;
      this.text = text;
      return { ...this.header, text };
    } catch {
      return this.discard();
    }
  }

  private discard(): null {
    this.buffer = "";
    this.finished = true;
    return null;
  }
}
