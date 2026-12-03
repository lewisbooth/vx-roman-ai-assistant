import type { LoaderFunctionArgs } from "react-router";
import { authenticateConversation, UUID_PATTERN } from "../conversations/auth.server";
import { conversationRevisionParam, handleJsonRequest } from "../conversations/http.server";
import { readConversation } from "../conversations/runner.server";
import { ConversationError } from "../conversations/errors.server";
import type { ConversationReadVersion } from "../../shared/conversation";

function readVersion(query: URLSearchParams): ConversationReadVersion | undefined {
  const revision = conversationRevisionParam(query, "revision");
  const streamRevision = conversationRevisionParam(query, "streamRevision");
  if (revision === undefined && streamRevision === undefined) return;
  if (revision === undefined || streamRevision === undefined)
    throw new ConversationError(400, "Send a valid conversation read version.");
  return { revision, streamRevision };
}

function readReply(query: URLSearchParams, version?: ConversationReadVersion) {
  const [assistantId, ...assistantDuplicates] = query.getAll("replyId");
  const [requestId, ...requestDuplicates] = query.getAll("replyRequestId");
  if (assistantId === undefined && requestId === undefined) return;
  if (!version || version.streamRevision !== 0 ||
    !assistantId || !requestId || assistantDuplicates.length || requestDuplicates.length ||
    !UUID_PATTERN.test(assistantId) || !UUID_PATTERN.test(requestId))
    throw new ConversationError(400, "Send a valid conversation reply version.");
  return { assistantId, requestId };
}

function handle({ request, params }: LoaderFunctionArgs) {
  return handleJsonRequest(request, "GET", async () => {
    const conversation = await authenticateConversation(request, params.id);
    const query = new URL(request.url).searchParams;
    const version = readVersion(query);
    return readConversation(conversation.id, version, readReply(query, version));
  });
}

export { handle as loader, handle as action };
