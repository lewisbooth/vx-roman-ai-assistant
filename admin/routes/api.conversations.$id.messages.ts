import type { LoaderFunctionArgs } from "react-router";
import { authenticateConversation } from "../conversations/auth.server";
import {
  conversationRevisionParam,
  handleJsonRequest,
  messageInput,
  readJsonObject,
} from "../conversations/http.server";
import { startTurn } from "../conversations/runner.server";

function handle({ request, params }: LoaderFunctionArgs) {
  return handleJsonRequest(
    request,
    "POST",
    async () => {
      const conversation = await authenticateConversation(request, params.id);
      const input = messageInput(await readJsonObject(request));
      const fromRevision = conversationRevisionParam(new URL(request.url).searchParams, "fromRevision");
      return startTurn(conversation.id, input, fromRevision);
    },
    202,
  );
}

export { handle as loader, handle as action };
