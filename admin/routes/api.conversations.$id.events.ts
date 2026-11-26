import type { LoaderFunctionArgs } from "react-router";
import { authenticateConversation } from "../conversations/auth.server";
import { handleEventStreamRequest } from "../conversations/http.server";
import { openReplyEvents } from "../conversations/runner.server";

function handle({ request, params }: LoaderFunctionArgs) {
  return handleEventStreamRequest(request, async () => {
    const conversation = await authenticateConversation(request, params.id);
    return openReplyEvents(conversation.id, request.signal);
  });
}

export { handle as loader, handle as action };
