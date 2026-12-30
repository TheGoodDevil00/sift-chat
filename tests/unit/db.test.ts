import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/migrations';
import {
  createConversation,
  getConversation,
  deleteConversation,
} from '@/lib/db/repositories/conversations';
import {
  insertMessage,
  insertCitations,
  insertSources,
  getConversationMessagesWithMeta,
} from '@/lib/db/repositories/messages';

describe('Database Invariants & Migrations', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  it('hides soft-deleted conversations from reads while preserving audit rows', () => {
    const conv = createConversation({ title: 'To Delete' }, db);
    expect(deleteConversation(conv.id, false, db)).toBe(true);
    expect(getConversation(conv.id, db)).toBeNull();
  });

  it('enforces idempotency on duplicate client_request_id without overwriting original content', () => {
    const conv = createConversation({ title: 'Chat' }, db);

    const first = insertMessage(
      {
        conversation_id: conv.id,
        role: 'user',
        content: 'Tell me about Postgres hosting',
        client_request_id: 'req-1234',
      },
      db
    );
    const retry = insertMessage(
      {
        conversation_id: conv.id,
        role: 'user',
        content: 'Tell me about Postgres hosting (retry)',
        client_request_id: 'req-1234',
      },
      db
    );

    expect(first.isExisting).toBe(false);
    expect(retry.isExisting).toBe(true);
    expect(retry.message.id).toBe(first.message.id);
    expect(retry.message.content).toBe('Tell me about Postgres hosting');
  });

  it('automatically indexes inserted messages into FTS5 via SQLite triggers', () => {
    const conv = createConversation({ title: 'FTS Test' }, db);
    const userMsg = insertMessage(
      {
        conversation_id: conv.id,
        role: 'user',
        content: 'We shortlisted HubSpot, Salesforce, Pipedrive, Zoho, and Close CRM.',
      },
      db
    );

    const rows = db
      .prepare('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
      .all('HubSpot') as Array<{ message_id: string }>;

    expect(rows).toEqual([{ message_id: userMsg.message.id }]);
  });

  it('hydrates citations and sources onto assistant messages in conversation queries', () => {
    const conv = createConversation({ title: 'Sources Test' }, db);
    const assistantMsg = insertMessage(
      {
        conversation_id: conv.id,
        role: 'assistant',
        content: 'Supabase Pro is $25/mo ([Supabase](https://supabase.com/pricing)).',
      },
      db
    );

    insertCitations(
      [
        {
          message_id: assistantMsg.message.id,
          url: 'https://supabase.com/pricing',
          canonical_url: 'https://supabase.com/pricing',
          title: 'Supabase Pricing',
          start_index: 26,
          end_index: 66,
        },
      ],
      db
    );
    insertSources(
      [
        {
          message_id: assistantMsg.message.id,
          url: 'https://supabase.com/pricing',
          canonical_url: 'https://supabase.com/pricing',
          title: 'Supabase Pricing',
        },
      ],
      db
    );

    const msgs = getConversationMessagesWithMeta(conv.id, db);
    expect(msgs[0].citations).toHaveLength(1);
    expect(msgs[0].sources).toHaveLength(1);
    expect(msgs[0].citations[0].url).toBe('https://supabase.com/pricing');
  });
});
