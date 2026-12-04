import type { LoaderFunctionArgs } from "react-router";
import { authenticateConversation } from "../conversations/auth.server";
import {
  handleJsonRequest,
  journeyInput,
  readJsonObject,
} from "../conversations/http.server";
import { appendJourney } from "../conversations/repository.server";
import { noteVoicePageView } from "../voice/service.server";

function handle({ request, params }: LoaderFunctionArgs) {
  return handleJsonRequest(request, "POST", async () => {
    const conversation = await authenticateConversation(request, params.id);
    const input = journeyInput(await readJsonObject(request));
    const { snapshot, observation } = await appendJourney(conversation.id, input);
    if (observation && snapshot.voice?.status === "active")
      await noteVoicePageView(conversation.id, observation);
    return snapshot;
  });
}

export { handle as loader, handle as action };
