
'use strict';

const {
    searchRecentContext,
    searchSimilarTranslations,
} = require('./databaseService');

const SEARCH_TIMEOUT_MS = 300;
const MAX_CONTEXT_CHARS = 700;
const MAX_SNIPPET_CHARS = 140;

async function buildRagContext(text, { hoursBack = 48, limit = 6 } = {}) {
    try {
        const rows = await Promise.race([
            searchRecentContext(text, hoursBack, limit),
            new Promise(resolve => setTimeout(() => resolve([]), SEARCH_TIMEOUT_MS)),
        ]);

        const snippets = (rows || [])
            .map(row => String(row.original_text || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .map(snippet => snippet.length > MAX_SNIPPET_CHARS
                ? `${snippet.slice(0, MAX_SNIPPET_CHARS - 3)}...`
                : snippet)
            .slice(0, limit);

        if (snippets.length === 0) return '';

        const context = `RECENT_CONTEXT:\n${snippets.map(item => `- ${item}`).join('\n')}\n`;
        return context.length > MAX_CONTEXT_CHARS
            ? `${context.slice(0, MAX_CONTEXT_CHARS - 4)}...\n`
            : context;
    } catch {
        return '';
    }
}

async function fetchSimilarTranslations(chatUsername, originalText, { limit = 3 } = {}) {
    try {
        const rows = await Promise.race([
            searchSimilarTranslations(chatUsername, originalText, limit),
            new Promise(resolve => setTimeout(() => resolve([]), 150)),
        ]);
        return rows || [];
    } catch {
        return [];
    }
}

module.exports = { buildRagContext, fetchSimilarTranslations };
