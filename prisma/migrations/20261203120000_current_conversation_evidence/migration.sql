-- Sparse lookups for the latest timeline evidence. SQLite keeps these indexes
-- current with the original rows, including edits and deletions, without a
-- second set of application-maintained pointers.
CREATE INDEX "ConversationMessage_current_navigation_idx"
ON "ConversationMessage"("conversationId", "sequence", "id")
WHERE "status" = 'complete' AND "partsJson" LIKE '%"type":"navigation"%';

CREATE INDEX "ConversationMessage_current_page_idx"
ON "ConversationMessage"("conversationId", "sequence", "id")
WHERE "status" = 'complete'
  AND ("partsJson" LIKE '%"type":"navigation"%' OR "partsJson" LIKE '%"type":"page_view"%');

CREATE INDEX "ConversationMessage_current_question_idx"
ON "ConversationMessage"("conversationId", "sequence", "id")
WHERE "status" = 'complete' AND "partsJson" LIKE '%"type":"question"%';

CREATE INDEX "ConversationMessage_current_speech_idx"
ON "ConversationMessage"("conversationId", "sequence", "id")
WHERE "role" = 'context' AND "partsJson" LIKE '%"type":"voice_turn"%';

CREATE INDEX "ConversationMessage_current_media_intent_idx"
ON "ConversationMessage"("conversationId", "sequence", "id")
WHERE "status" = 'complete' AND "partsJson" LIKE '%"customerIntent":true%';
