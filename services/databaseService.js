const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const DB_PATH = path.join(__dirname, '../data/telegram_messages.db');

const db = new sqlite3.Database(DB_PATH, err => {
    if (err) {
        console.error('[Database] connection failed:', err.message);
        return;
    }
    initializeDatabase();
});

function initializeDatabase() {
    db.serialize(() => {
        db.run(`
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL,
                chat_id TEXT NOT NULL,
                chat_username TEXT,
                original_text TEXT,
                translated_text TEXT,
                summary TEXT,
                timestamp DATETIME NOT NULL
            )
        `);

        db.run(`
            CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                summary,
                translated_text,
                original_text,
                content='messages',
                content_rowid='id',
                tokenize='unicode61 remove_diacritics 1'
            )
        `);

        db.run(`
            CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
                INSERT INTO messages_fts(rowid, summary, translated_text, original_text)
                VALUES (new.id, new.summary, new.translated_text, new.original_text);
            END
        `);

        db.run(`
            CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
                INSERT INTO messages_fts(messages_fts, rowid, summary, translated_text, original_text)
                VALUES ('delete', old.id, old.summary, old.translated_text, old.original_text);
                INSERT INTO messages_fts(rowid, summary, translated_text, original_text)
                VALUES (new.id, new.summary, new.translated_text, new.original_text);
            END
        `);

        db.run(`
            CREATE TABLE IF NOT EXISTS fact_checks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                news_summary TEXT NOT NULL,
                credibility_score INTEGER NOT NULL,
                source_info TEXT,
                check_date TEXT NOT NULL,
                timestamp DATETIME NOT NULL
            )
        `);

        db.run(`
            CREATE TABLE IF NOT EXISTS translation_quality_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_date TEXT NOT NULL,
                timezone TEXT NOT NULL,
                sample_size INTEGER NOT NULL,
                started_at DATETIME NOT NULL,
                finished_at DATETIME,
                status TEXT NOT NULL,
                notes TEXT
            )
        `);

        db.run(`
            CREATE TABLE IF NOT EXISTS translation_quality_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id INTEGER NOT NULL,
                message_row_id INTEGER NOT NULL,
                message_id TEXT,
                chat_username TEXT,
                original_text TEXT NOT NULL,
                initial_summary TEXT,
                initial_translation TEXT,
                final_summary TEXT,
                final_translation TEXT,
                final_status TEXT NOT NULL,
                retry_count INTEGER NOT NULL DEFAULT 0,
                escalated_model TEXT,
                human_review_required INTEGER NOT NULL DEFAULT 0,
                failure_reason TEXT,
                created_at DATETIME NOT NULL,
                updated_at DATETIME NOT NULL
            )
        `);

        db.run(`
            CREATE TABLE IF NOT EXISTS translation_quality_attempts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                quality_item_id INTEGER NOT NULL,
                attempt_no INTEGER NOT NULL,
                attempt_type TEXT NOT NULL,
                model_name TEXT,
                thinking_level TEXT,
                rule_score INTEGER,
                fidelity_score INTEGER,
                naturalness_score INTEGER,
                summary_score INTEGER,
                total_score INTEGER,
                hard_fail INTEGER NOT NULL DEFAULT 0,
                fail_codes TEXT,
                evaluator_model TEXT,
                evaluator_payload TEXT,
                candidate_summary TEXT,
                candidate_translation TEXT,
                created_at DATETIME NOT NULL
            )
        `);

        db.run(`
            CREATE TABLE IF NOT EXISTS translation_review_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                quality_item_id INTEGER NOT NULL,
                priority TEXT NOT NULL,
                reason TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open',
                assigned_to TEXT,
                created_at DATETIME NOT NULL,
                resolved_at DATETIME
            )
        `);

        db.run(`
            CREATE TABLE IF NOT EXISTS llm_request_state (
                key_name TEXT NOT NULL,
                model_name TEXT NOT NULL,
                rpm INTEGER NOT NULL DEFAULT 0,
                rpd INTEGER NOT NULL DEFAULT 0,
                minute_start TEXT,
                day_start TEXT,
                cooldown_until TEXT,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (key_name, model_name)
            )
        `);
    });
}

function runDatabase(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function onRun(err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function queryFromDatabase(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

function getOne(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row || null);
        });
    });
}

function saveTelegramMessage(messageData) {
    const timestamp = messageData.timestamp instanceof Date
        ? messageData.timestamp.toISOString()
        : (messageData.timestamp || new Date().toISOString());

    return runDatabase(`
        INSERT INTO messages (message_id, chat_id, chat_username, original_text, translated_text, summary, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [
        String(messageData.messageId),
        String(messageData.chatId),
        messageData.chatUsername || null,
        messageData.originalText || null,
        messageData.translatedText || null,
        messageData.summary || null,
        timestamp,
    ]).then(result => result.lastID);
}

function updateTelegramMessageTranslation(id, data) {
    return runDatabase(`
        UPDATE messages
        SET translated_text = COALESCE(?, translated_text),
            summary = COALESCE(?, summary)
        WHERE id = ?
    `, [data.translatedText ?? null, data.summary ?? null, id]).then(result => result.changes);
}

function updateTelegramMessageTranslationByMessage(messageId, chatId, data) {
    return runDatabase(`
        UPDATE messages
        SET translated_text = COALESCE(?, translated_text),
            summary = COALESCE(?, summary)
        WHERE message_id = ? AND chat_id = ?
    `, [data.translatedText ?? null, data.summary ?? null, String(messageId), String(chatId)]).then(result => result.changes);
}

function saveFactCheckResults(newsSummary, credibilityScore, sourceInfo, checkDate) {
    return runDatabase(`
        INSERT INTO fact_checks (news_summary, credibility_score, source_info, check_date, timestamp)
        VALUES (?, ?, ?, ?, ?)
    `, [newsSummary, credibilityScore, sourceInfo || null, checkDate, new Date().toISOString()]);
}

function getHighCredibilityResults(minScore = 7, checkDate) {
    return queryFromDatabase(`
        SELECT news_summary, credibility_score, source_info
        FROM fact_checks
        WHERE credibility_score >= ? AND check_date = ?
        ORDER BY credibility_score DESC
    `, [minScore, checkDate]);
}

function createTranslationQualityRun(data) {
    return runDatabase(`
        INSERT INTO translation_quality_runs (run_date, timezone, sample_size, started_at, status, notes)
        VALUES (?, ?, ?, ?, ?, ?)
    `, [
        data.runDate,
        data.timezone,
        data.sampleSize,
        new Date().toISOString(),
        data.status || 'running',
        data.notes || null,
    ]).then(result => result.lastID);
}

function finalizeTranslationQualityRun(runId, data) {
    return runDatabase(`
        UPDATE translation_quality_runs
        SET finished_at = ?, status = ?, notes = COALESCE(?, notes)
        WHERE id = ?
    `, [new Date().toISOString(), data.status, data.notes ?? null, runId]);
}

function getTranslationSamplesForAudit({ sinceHours = 24, limit = 30 } = {}) {
    return queryFromDatabase(`
        SELECT id, message_id, chat_username, original_text, summary, translated_text
        FROM messages
        WHERE original_text IS NOT NULL
          AND translated_text IS NOT NULL
          AND timestamp >= datetime('now', ?)
        ORDER BY RANDOM()
        LIMIT ?
    `, [`-${sinceHours} hours`, limit]);
}

function createTranslationQualityItem(data) {
    const now = new Date().toISOString();
    return runDatabase(`
        INSERT INTO translation_quality_items (
            run_id, message_row_id, message_id, chat_username, original_text,
            initial_summary, initial_translation, final_status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
        data.runId,
        data.messageRowId,
        data.messageId || null,
        data.chatUsername || null,
        data.originalText,
        data.initialSummary || null,
        data.initialTranslation || null,
        data.finalStatus || 'pending',
        now,
        now,
    ]).then(result => result.lastID);
}

function saveTranslationQualityAttempt(data) {
    return runDatabase(`
        INSERT INTO translation_quality_attempts (
            quality_item_id, attempt_no, attempt_type, model_name, thinking_level,
            rule_score, fidelity_score, naturalness_score, summary_score, total_score,
            hard_fail, fail_codes, evaluator_model, evaluator_payload,
            candidate_summary, candidate_translation, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
        data.qualityItemId,
        data.attemptNo,
        data.attemptType,
        data.modelName || null,
        data.thinkingLevel || null,
        data.ruleScore ?? null,
        data.fidelityScore ?? null,
        data.naturalnessScore ?? null,
        data.summaryScore ?? null,
        data.totalScore ?? null,
        data.hardFail ? 1 : 0,
        data.failCodes ? JSON.stringify(data.failCodes) : null,
        data.evaluatorModel || null,
        data.evaluatorPayload ? JSON.stringify(data.evaluatorPayload) : null,
        data.candidateSummary || null,
        data.candidateTranslation || null,
        new Date().toISOString(),
    ]).then(result => result.lastID);
}

function finalizeTranslationQualityItem(itemId, data) {
    return runDatabase(`
        UPDATE translation_quality_items
        SET final_summary = COALESCE(?, final_summary),
            final_translation = COALESCE(?, final_translation),
            final_status = ?,
            retry_count = COALESCE(?, retry_count),
            escalated_model = COALESCE(?, escalated_model),
            human_review_required = ?,
            failure_reason = COALESCE(?, failure_reason),
            updated_at = ?
        WHERE id = ?
    `, [
        data.finalSummary ?? null,
        data.finalTranslation ?? null,
        data.finalStatus,
        data.retryCount ?? null,
        data.escalatedModel ?? null,
        data.humanReviewRequired ? 1 : 0,
        data.failureReason ?? null,
        new Date().toISOString(),
        itemId,
    ]);
}

function enqueueTranslationHumanReview(data) {
    return runDatabase(`
        INSERT INTO translation_review_queue (quality_item_id, priority, reason, created_at)
        VALUES (?, ?, ?, ?)
    `, [
        data.qualityItemId,
        data.priority || 'normal',
        data.reason || 'translation_quality',
        new Date().toISOString(),
    ]);
}

function upsertLlmRequestState(keyName, modelName, state) {
    return runDatabase(`
        INSERT INTO llm_request_state (
            key_name, model_name, rpm, rpd, minute_start, day_start, cooldown_until, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key_name, model_name) DO UPDATE SET
            rpm = excluded.rpm,
            rpd = excluded.rpd,
            minute_start = excluded.minute_start,
            day_start = excluded.day_start,
            cooldown_until = excluded.cooldown_until,
            updated_at = excluded.updated_at
    `, [
        keyName,
        modelName,
        state.rpm || 0,
        state.rpd || 0,
        state.minuteStart || null,
        state.dayStart || null,
        state.cooldownUntil || null,
        new Date().toISOString(),
    ]);
}

function loadAllLlmRequestStates() {
    return queryFromDatabase('SELECT * FROM llm_request_state');
}

function tokenizeForFts(text, limit = 12) {
    return String(text || '')
        .replace(/[^\p{L}\p{N}_\s-]/gu, ' ')
        .split(/\s+/)
        .filter(token => token.length >= 2)
        .slice(0, limit)
        .join(' OR ');
}

function searchRecentContext(text, hoursBack = 48, limit = 6) {
    const tokens = tokenizeForFts(text, 12);
    if (!tokens) return Promise.resolve([]);

    return queryFromDatabase(`
        SELECT m.original_text, m.chat_username, m.timestamp
        FROM messages_fts f
        JOIN messages m ON m.id = f.rowid
        WHERE messages_fts MATCH ?
          AND m.original_text IS NOT NULL
          AND m.timestamp >= datetime('now', ?)
        ORDER BY f.rank
        LIMIT ?
    `, [tokens, `-${hoursBack} hours`, limit]).catch(() => []);
}

function searchSimilarTranslations(chatUsername, queryText, limit = 3) {
    const tokens = tokenizeForFts(queryText, 8);
    if (!tokens) return Promise.resolve([]);

    return queryFromDatabase(`
        SELECT m.original_text, m.translated_text, m.summary
        FROM messages_fts f
        JOIN messages m ON m.id = f.rowid
        WHERE messages_fts MATCH ?
          AND m.chat_username = ?
          AND m.translated_text IS NOT NULL
          AND m.timestamp >= datetime('now', '-72 hours')
        ORDER BY f.rank
        LIMIT ?
    `, [tokens, chatUsername, limit]).catch(() => []);
}

function saveConversationMessage() {
    return Promise.resolve(null);
}

function saveConversationMemoryChunk() {
    return Promise.resolve(null);
}

function getRecentConversationMessages() {
    return Promise.resolve([]);
}

function searchConversationMemories() {
    return Promise.resolve([]);
}

function touchConversationMemories() {
    return Promise.resolve(0);
}

module.exports = {
    saveTelegramMessage,
    updateTelegramMessageTranslation,
    updateTelegramMessageTranslationByMessage,
    queryFromDatabase,
    runDatabase,
    saveConversationMessage,
    saveConversationMemoryChunk,
    getRecentConversationMessages,
    searchConversationMemories,
    touchConversationMemories,
    saveFactCheckResults,
    getHighCredibilityResults,
    createTranslationQualityRun,
    finalizeTranslationQualityRun,
    getTranslationSamplesForAudit,
    createTranslationQualityItem,
    saveTranslationQualityAttempt,
    finalizeTranslationQualityItem,
    enqueueTranslationHumanReview,
    upsertLlmRequestState,
    loadAllLlmRequestStates,
    searchRecentContext,
    searchSimilarTranslations,
};
