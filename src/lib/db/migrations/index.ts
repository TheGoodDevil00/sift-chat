import type Database from 'better-sqlite3';

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<string>(
    db
      .prepare('SELECT name FROM _migrations')
      .all()
      .map((row: any) => row.name)
  );

  const migrations: Array<{ name: string; up: (db: Database.Database) => void }> = [
    {
      name: '001_initial_schema',
      up: (db) => {
        db.exec(`
          -- Conversations table
          CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            timezone TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT NULL
          );

          -- Messages table
          CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
            content TEXT NOT NULL,
            created_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('complete', 'interrupted', 'failed')),
            client_request_id TEXT NULL UNIQUE,
            model TEXT NULL,
            provider_response_id TEXT NULL,
            usage_json TEXT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_messages_conversation_created ON messages(conversation_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
          CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_request_id ON messages(client_request_id) WHERE client_request_id IS NOT NULL;

          -- Message citations table
          CREATE TABLE IF NOT EXISTS message_citations (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL,
            url TEXT NOT NULL,
            canonical_url TEXT NOT NULL,
            title TEXT NULL,
            start_index INTEGER NULL,
            end_index INTEGER NULL,
            retrieved_at TEXT NOT NULL,
            source_metadata_json TEXT NULL,
            FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_citations_message_id ON message_citations(message_id);

          -- Message sources table (complete set of consulted URLs)
          CREATE TABLE IF NOT EXISTS message_sources (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL,
            url TEXT NOT NULL,
            canonical_url TEXT NOT NULL,
            title TEXT NULL,
            retrieved_at TEXT NOT NULL,
            source_metadata_json TEXT NULL,
            FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_sources_message_id ON message_sources(message_id);

          -- Full-text search on messages
          CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
            message_id UNINDEXED,
            content,
            tokenize = 'unicode61'
          );

          -- Triggers for FTS sync
          CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(message_id, content) VALUES (new.id, new.content);
          END;

          CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
            DELETE FROM messages_fts WHERE message_id = old.id;
          END;

          CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
            DELETE FROM messages_fts WHERE message_id = old.id;
            INSERT INTO messages_fts(message_id, content) VALUES (new.id, new.content);
          END;

          -- Search runs table for debugging & audit
          CREATE TABLE IF NOT EXISTS search_runs (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL,
            model TEXT NULL,
            started_at TEXT NOT NULL,
            completed_at TEXT NULL,
            status TEXT NOT NULL,
            search_queries_json TEXT NULL,
            sources_count INTEGER DEFAULT 0,
            error_code TEXT NULL,
            FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
          );
        `);
      },
    },
    {
      name: '002_add_thinking_to_messages',
      up: (db) => {
        // Safe column addition: check if column already exists
        const columns = db
          .prepare(`PRAGMA table_info(messages)`)
          .all() as Array<{ name: string }>;
        const hasThinking = columns.some((col) => col.name === 'thinking');
        if (!hasThinking) {
          db.exec(`ALTER TABLE messages ADD COLUMN thinking TEXT NULL;`);
        }
      },
    },
    {
      name: '003_engineering_platform',
      up: (db) => {
        db.exec(`
          -- Execution traces (OpenTelemetry-compatible, scrubbed of secrets & raw transcripts)
          CREATE TABLE IF NOT EXISTS execution_traces (
            trace_id TEXT PRIMARY KEY,
            correlation_id TEXT NOT NULL,
            request_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            user_message_id TEXT NULL,
            assistant_message_id TEXT NULL,
            status TEXT NOT NULL,
            provider TEXT NULL,
            model TEXT NULL,
            prompt_version TEXT NOT NULL,
            input_tokens INTEGER DEFAULT 0,
            output_tokens INTEGER DEFAULT 0,
            total_tokens INTEGER DEFAULT 0,
            total_duration_ms INTEGER DEFAULT 0,
            retry_count INTEGER DEFAULT 0,
            error_code TEXT NULL,
            trace_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_traces_conversation ON execution_traces(conversation_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_traces_assistant_message ON execution_traces(assistant_message_id);

          -- Durable background run state & checkpoints
          CREATE TABLE IF NOT EXISTS durable_runs (
            run_id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            user_message_id TEXT NOT NULL,
            assistant_message_id TEXT NOT NULL,
            client_request_id TEXT NULL,
            owner_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'aborted', 'interrupted_recoverable')),
            phase TEXT NULL,
            timezone TEXT NOT NULL,
            checkpoint_stage TEXT NOT NULL DEFAULT 'initialized',
            checkpoint_json TEXT NULL,
            accumulated_text TEXT NOT NULL DEFAULT '',
            events_json TEXT NOT NULL DEFAULT '[]',
            retry_count INTEGER NOT NULL DEFAULT 0,
            cancel_requested INTEGER NOT NULL DEFAULT 0,
            error_json TEXT NULL,
            heartbeat_at TEXT NOT NULL,
            started_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_durable_runs_conversation ON durable_runs(conversation_id, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_durable_runs_status ON durable_runs(status, heartbeat_at);
          CREATE INDEX IF NOT EXISTS idx_durable_runs_client_req ON durable_runs(client_request_id);

          -- Claim-level citation verification reports (post-generation, independent)
          CREATE TABLE IF NOT EXISTS claim_verifications (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL UNIQUE,
            verifier_version TEXT NOT NULL,
            status TEXT NOT NULL,
            summary_json TEXT NOT NULL,
            claims_json TEXT NOT NULL,
            verified_at TEXT NOT NULL,
            FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
          );

          CREATE INDEX IF NOT EXISTS idx_claim_verifications_message ON claim_verifications(message_id);

          -- Lightweight dense vector embeddings for hybrid conversation retrieval
          CREATE TABLE IF NOT EXISTS message_embeddings (
            message_id TEXT PRIMARY KEY,
            model TEXT NOT NULL,
            dimensions INTEGER NOT NULL,
            vector_json TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
          );
        `);
      },
    },
  ];

  for (const m of migrations) {
    if (!applied.has(m.name)) {
      const applyTx = db.transaction(() => {
        m.up(db);
        db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
          m.name,
          new Date().toISOString()
        );
      });
      applyTx();
    }
  }
}
