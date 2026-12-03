import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyLegacyMigrations, legacyMigrations } from "./helpers/legacy-sqlite.mjs";

test("the archived SQLite migrations prepare old messages and credentials for import", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    await applyLegacyMigrations(database, [
      "20240530213853_create_session_table",
      "20260915120000_add_conversations",
    ]);
    const id = randomUUID();
    const messageId = randomUUID();
    const originalText = 'A "quoted" blind\nwith café and 🪟';
    const now = Date.now();
    database.prepare(`
      INSERT INTO Conversation (id, shop, origin, credentialHash, credentialExpiresAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, "my-store.myshopify.com", "https://my-store.myshopify.com", "a".repeat(64), now + 100_000, now);
    database.prepare(`
      INSERT INTO ConversationMessage
        (id, conversationId, requestId, sequence, role, status, text, model, serviceTier, completedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(messageId, id, randomUUID(), 7, "assistant", "complete", originalText, "fixture-model", "priority", now);
    const migrations = await legacyMigrations();
    await applyLegacyMigrations(database, migrations.filter((name) => name >= "20260915150000_conversation_catalog_journey"));

    const row = database.prepare("SELECT * FROM Conversation WHERE id = ?").get(id);
    const message = database.prepare("SELECT * FROM ConversationMessage WHERE conversationId = ?").get(id);
    assert.equal(row.credentialHash, "a".repeat(64));
    assert.equal(row.nextSequence, 8);
    assert.equal(row.status, "active");
    assert.equal(row.memoJson, "{}");
    assert.equal(database.prepare("SELECT count(*) AS n FROM ConversationContext").get().n, 0);
    assert.deepEqual(JSON.parse(message.partsJson), [{ type: "text", text: originalText }]);
    assert.equal(message.id, messageId);
    assert.equal(message.sequence, 7);
    assert.equal(message.model, "fixture-model");
    assert.equal(message.serviceTier, "priority");
    assert.equal(message.completedAt, now);
    assert.ok(!database.prepare('PRAGMA table_info("ConversationMessage")').all().some(({ name }) => name === "text"));
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
  }
});
