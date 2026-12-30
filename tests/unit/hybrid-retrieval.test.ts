import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/migrations';
import { createConversation } from '@/lib/db/repositories/conversations';
import { insertMessage } from '@/lib/db/repositories/messages';
import { retrieveRelevantHistory } from '@/lib/history/retrieve';

describe('Hybrid Conversation Retrieval (FTS5 + Dense Semantic RRF)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  it('recovers zero-lexical-overlap paraphrases that lexical FTS5 misses', () => {
    const conv = createConversation({ title: 'Vendor Shortlist' }, db);
    insertMessage(
      {
        conversation_id: conv.id,
        role: 'user',
        content: 'Shortlisted HubSpot, Pipedrive, Close, Zoho, and Freshsales for our 20-person team.',
        created_at: '2026-11-02T16:30:00.000Z',
      },
      db
    );
    insertMessage(
      {
        conversation_id: conv.id,
        role: 'user',
        content: 'Order ergonomic standing desks for the third floor.',
        created_at: '2026-11-04T09:00:00.000Z',
      },
      db
    );

    const query = 'Which customer relationship management platforms for our sales pipeline did we review?';
    const refDate = new Date('2026-11-10T12:00:00.000Z');

    const lexical = retrieveRelevantHistory(query, 'UTC', null, null, refDate, db, {
      mode: 'lexical',
    });
    const hybrid = retrieveRelevantHistory(query, 'UTC', null, null, refDate, db, {
      mode: 'hybrid',
    });

    expect(lexical.hasMatch).toBe(false);
    expect(hybrid.hasMatch).toBe(true);
    expect(hybrid.retrievalMode).toBe('hybrid');
    expect(hybrid.excerpts.some((e) => e.content.includes('HubSpot'))).toBe(true);
    expect(hybrid.excerpts.some((e) => e.content.includes('standing desks'))).toBe(false);
  });

  it('deduplicates near-identical messages across conversations to preserve token budget', () => {
    const c1 = createConversation({ title: 'DB Chat 1' }, db);
    const c2 = createConversation({ title: 'DB Chat 2' }, db);

    insertMessage(
      {
        conversation_id: c1.id,
        role: 'assistant',
        content: 'Supabase Pro is $25/month base and Neon Scale is $69/month plus compute hours.',
        created_at: '2026-11-03T15:00:00.000Z',
      },
      db
    );
    insertMessage(
      {
        conversation_id: c2.id,
        role: 'assistant',
        content: 'Supabase Pro is $25/month base and Neon Scale is $69/month plus compute hours!',
        created_at: '2026-11-04T15:00:00.000Z',
      },
      db
    );

    const hybrid = retrieveRelevantHistory(
      'What did we note about Supabase Pro and Neon Scale pricing?',
      'UTC',
      null,
      null,
      new Date('2026-11-10T12:00:00.000Z'),
      db,
      { mode: 'hybrid' }
    );

    expect(hybrid.hasMatch).toBe(true);
    expect(hybrid.excerpts).toHaveLength(1);
  });

  it('preserves strict calendar-day primacy when a specific date is referenced', () => {
    const tuesday = createConversation({ title: 'Tuesday DB' }, db);
    const sept = createConversation({ title: 'September DB' }, db);

    insertMessage(
      {
        conversation_id: tuesday.id,
        role: 'assistant',
        content: 'Compare Neon and Supabase Pro for backend persistence.',
        created_at: '2026-11-03T15:00:00.000Z',
      },
      db
    );
    insertMessage(
      {
        conversation_id: sept.id,
        role: 'assistant',
        content: 'Postgres hosting supports ACID transactions and MVCC.',
        created_at: '2026-09-10T10:00:00.000Z',
      },
      db
    );

    const res = retrieveRelevantHistory(
      'Last Tuesday I asked about Postgres hosting. Any changes?',
      'UTC',
      null,
      null,
      new Date('2026-11-10T12:00:00.000Z'),
      db,
      { mode: 'hybrid' }
    );

    expect(res.hasMatch).toBe(true);
    expect(res.excerpts.some((e) => e.content.includes('Neon'))).toBe(true);
    expect(res.excerpts.some((e) => e.content.includes('ACID'))).toBe(false);
  });
});
