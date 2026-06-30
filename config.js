const fs = require('fs');
const path = require('path');

loadDotEnv(path.join(__dirname, '.env'));

const config = {
    telegramApiId: env('TELEGRAM_API_ID'),
    telegramApiHash: env('TELEGRAM_API_HASH'),
    telegramPhoneNumber: env('TELEGRAM_PHONE_NUMBER'),

    statusBotToken: env('STATUS_BOT_TOKEN'),

    aiFeatures: {
        telegramTranslation: envBool('FEATURE_TELEGRAM_TRANSLATION', true),
    },

    telegramBridge: {
        startupBackfillLimit: envInt('TELEGRAM_STARTUP_BACKFILL_LIMIT', 50),
        startupBackfillHours: envInt('TELEGRAM_STARTUP_BACKFILL_HOURS', 10),
    },

    openai: {
        provider: env('AI_PROVIDER', 'openai'),
        baseUrl: env('OPENAI_BASE_URL', 'https://api.openai.com'),
        model: env('OPENAI_MODEL', 'gpt-4o-mini'),
        apiKey: env('OPENAI_API_KEY'),
        publicModelLabel: env('OPENAI_PUBLIC_MODEL_LABEL', 'AI'),
        providers: {
            openai: {
                baseUrl: env('OPENAI_BASE_URL', 'https://api.openai.com'),
                model: env('OPENAI_MODEL', 'gpt-4o-mini'),
                apiKey: env('OPENAI_API_KEY'),
                publicModelLabel: env('OPENAI_PUBLIC_MODEL_LABEL', 'OpenAI'),
            },
            local: {
                baseUrl: env('LOCAL_LLM_BASE_URL', 'http://127.0.0.1:8080'),
                model: env('LOCAL_LLM_MODEL', 'gemma4-e4b'),
                apiKey: env('LOCAL_LLM_API_KEY'),
                publicModelLabel: env('LOCAL_LLM_PUBLIC_MODEL_LABEL', 'LocalLLM Gemma4 E4B'),
            },
        },
        timeoutMs: envInt('OPENAI_TIMEOUT_MS', 90000),
        maxTokens: envInt('OPENAI_MAX_TOKENS', 2048),
        retries: envInt('OPENAI_RETRIES', 0),
        temperature: envFloat('OPENAI_TEMPERATURE', 0.2),
        topP: envFloat('OPENAI_TOP_P', 0.9),
        keepAliveMsecs: envInt('OPENAI_KEEP_ALIVE_MSECS', 30000),
        maxSockets: envInt('OPENAI_MAX_SOCKETS', 8),
        maxFreeSockets: envInt('OPENAI_MAX_FREE_SOCKETS', 4),
        queue: {
            enabled: envBool('OPENAI_QUEUE_ENABLED', true),
            globalConcurrency: envInt('OPENAI_QUEUE_GLOBAL_CONCURRENCY', 4),
            defaultConcurrency: envInt('OPENAI_QUEUE_DEFAULT_CONCURRENCY', 2),
            maxPending: envInt('OPENAI_QUEUE_MAX_PENDING', 200),
            queues: {
                translation: { concurrency: 4, priority: 100 },
                quality: { concurrency: 1, priority: 90 },
                default: { concurrency: 2, priority: 10 },
            },
        },
    },
};

module.exports = config;

function loadDotEnv(filePath) {
    if (!fs.existsSync(filePath)) return;

    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const index = trimmed.indexOf('=');
        if (index === -1) continue;

        const key = trimmed.slice(0, index).trim();
        let value = trimmed.slice(index + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        }

        if (process.env[key] === undefined) process.env[key] = value;
    }
}

function env(key, fallback = undefined) {
    return process.env[key] ?? fallback;
}

function envInt(key, fallback) {
    const value = process.env[key];
    if (value === undefined || value === '') return fallback;
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function envFloat(key, fallback) {
    const value = process.env[key];
    if (value === undefined || value === '') return fallback;
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(key, fallback) {
    const value = process.env[key];
    if (value === undefined || value === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}
