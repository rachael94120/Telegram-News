const http = require('http');
const https = require('https');

const DEFAULT_BASE_URL = 'https://api.openai.com';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 800;
const DEFAULT_QUEUE_CONCURRENCY = 2;
const DEFAULT_QUEUE_LIMIT = 200;
const DEFAULT_QUEUE_CONFIG = {
    enabled: true,
    globalConcurrency: 2,
    defaultConcurrency: DEFAULT_QUEUE_CONCURRENCY,
    defaultPriority: 50,
    maxPending: DEFAULT_QUEUE_LIMIT,
    queues: {
        translation: { concurrency: 2, priority: 100 },
        quality: { concurrency: 1, priority: 90 },
        default: { concurrency: 1, priority: 50 },
    },
    prefixQueues: {
        'telegram.translation': 'translation',
        'translationQuality.evaluate': 'quality',
        'translationQuality.repair': 'quality',
    },
};

class OpenAiService {
    constructor(options = {}) {
        this.providerProfiles = buildProviderProfiles(options);
        this.provider = normalizeProvider(options.provider || options.defaultProvider || 'openai');
        if (!this.providerProfiles[this.provider]) this.provider = 'openai';
        this.timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS);
        this.defaultMaxTokens = positiveNumber(options.maxTokens, DEFAULT_MAX_TOKENS);
        this.retries = nonNegativeInteger(options.retries, DEFAULT_RETRIES);
        this.defaultTemperature = finiteNumber(options.temperature, 0.2);
        this.defaultTopP = optionalNumber(options.topP);
        this.defaultReasoningEffort = options.reasoningEffort || options.reasoning_effort || 'minimal';
        this.queueConfig = mergeQueueConfig(options.queue);
        this.queueEnabled = this.queueConfig.enabled !== false;
        this._prefixPrompts = new Map();
        this._queues = new Map();
        this._pendingQueue = [];
        this._activeTotal = 0;
        this._queueSeq = 0;
        this._drainScheduled = false;
        this._metrics = {
            totalRequests: 0,
            completedRequests: 0,
            failedRequests: 0,
            queuedRequests: 0,
            totalWaitMs: 0,
            totalRunMs: 0,
            totalPredictedTokens: 0,
            totalPredictedMs: 0,
            lastTokensPerSecond: null,
            lastPromptTokensPerSecond: null,
            lastCompletionTokens: null,
            lastPromptTokens: null,
            lastTotalTokens: null,
            lastTimingQueueKey: null,
            lastTimingAt: null,
            lastError: null,
            byQueue: {},
        };
        this._httpAgent = new http.Agent({
            keepAlive: true,
            keepAliveMsecs: positiveNumber(options.keepAliveMsecs, 30_000),
            maxSockets: positiveNumber(options.maxSockets, 8),
            maxFreeSockets: positiveNumber(options.maxFreeSockets, 4),
        });
        this._httpsAgent = new https.Agent({
            keepAlive: true,
            keepAliveMsecs: positiveNumber(options.keepAliveMsecs, 30_000),
            maxSockets: positiveNumber(options.maxSockets, 8),
            maxFreeSockets: positiveNumber(options.maxFreeSockets, 4),
        });
        this._applyProviderProfile(this.provider);

        console.log(`[AIService] ready: provider=${this.provider}, ${this.baseUrl}, model=${this.model}, queue=${this.queueEnabled ? 'on' : 'off'}`);
    }

    _applyProviderProfile(provider) {
        const normalized = normalizeProvider(provider);
        const profile = this.providerProfiles[normalized];
        if (!profile) {
            throw new Error(`[AIService] unknown provider: ${provider}`);
        }

        this.provider = normalized;
        this.baseUrl = String(profile.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.model = profile.model || DEFAULT_MODEL;
        this.apiKey = profile.apiKey || null;
        this.publicModelLabel = profile.publicModelLabel || (normalized === 'local' ? 'LocalLLM' : 'AI');
        this._chatUrl = `${this.baseUrl}/v1/chat/completions`;
        this._modelsUrl = `${this.baseUrl}/v1/models`;
    }

    async switchProvider(provider, { healthCheck = true } = {}) {
        const previous = this.getProviderStatus();
        this._applyProviderProfile(provider);

        if (healthCheck) {
            const health = await this.healthCheck(5000);
            if (!health.ok) {
                this._applyProviderProfile(previous.provider);
                throw new Error(`provider switch failed: ${health.error || 'health check failed'}`);
            }
        }

        return this.getProviderStatus();
    }

    getProviderStatus() {
        return {
            provider: this.provider,
            baseUrl: this.baseUrl,
            model: this.model,
            publicModelLabel: this.publicModelLabel,
        };
    }

    registerPrefix(prefixKey, systemPrompt) {
        if (!prefixKey || typeof prefixKey !== 'string') {
            throw new Error('[AIService] prefixKey is required.');
        }
        if (!systemPrompt || typeof systemPrompt !== 'string') {
            throw new Error('[AIService] systemPrompt is required.');
        }
        const normalized = normalizeText(systemPrompt);
        this._prefixPrompts.set(prefixKey, normalized);
        return { prefixKey, hash: hashText(normalized) };
    }

    async warmPrefix(prefixKey) {
        if (!this._prefixPrompts.has(prefixKey)) {
            throw new Error(`[AIService] unknown prefixKey: ${prefixKey}`);
        }
        return { skipped: true, reason: 'The current AI provider does not pre-warm prompts.' };
    }

    async warmPrefixes(prefixKeys) {
        const keys = Array.isArray(prefixKeys) ? prefixKeys : [...this._prefixPrompts.keys()];
        return keys.map(prefixKey => ({ prefixKey, ok: true, skipped: true }));
    }

    async healthCheck(timeoutMs = 5_000) {
        try {
            await this._requestJson('GET', this._modelsUrl, null, { timeoutMs });
            return { ok: true };
        } catch (error) {
            return { ok: false, error: error.message, statusCode: error.statusCode };
        }
    }

    async ensureReady() {
        if (this.provider === 'openai' && !this.apiKey) {
            throw new Error('[AIService] OPENAI_API_KEY is not configured.');
        }
        return true;
    }

    async chat(options = {}) {
        return this._enqueueChat(options, async () => {
            await this.ensureReady();
            const body = this._buildChatBody(options);
            const requestOptions = {
                timeoutMs: options.timeoutMs || options.apiTimeoutMs,
                signal: options.signal,
                retries: options.retries,
            };
            const data = await this._postWithRetry(this._chatUrl, body, requestOptions);
            const content = extractContent(data);
            if (typeof content !== 'string') {
                throw new Error(`[AIService] invalid response shape: ${JSON.stringify(data).slice(0, 300)}`);
            }
            this._recordTimings(data, this._resolveQueueKey(options));
            return stripReasoning(content);
        });
    }

    async generateContent(prompt, _modelHint, _extra, options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        return this.chat({
            prefixKey: opts.prefixKey,
            system: opts.system || '',
            user: prompt,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens,
            reasoningEffort: opts.reasoningEffort || opts.reasoning_effort,
            timeoutMs: opts.timeoutMs || opts.apiTimeoutMs,
            stop: opts.stop,
            responseFormat: opts.responseFormat,
            queueKey: opts.queueKey,
            priority: opts.priority,
            queue: opts.queue,
            messages: opts.messages,
        });
    }

    getQueueStats() {
        const queues = {};
        for (const [key, queue] of this._queues.entries()) {
            queues[key] = {
                active: queue.active,
                pending: this._pendingQueue.filter(item => item.queueKey === key).length,
                concurrency: queue.concurrency,
            };
        }

        return {
            enabled: this.queueEnabled,
            totalRequests: this._metrics.totalRequests,
            completedRequests: this._metrics.completedRequests,
            failedRequests: this._metrics.failedRequests,
            queuedRequests: this._metrics.queuedRequests,
            avgWaitMs: average(this._metrics.totalWaitMs, this._metrics.completedRequests + this._metrics.failedRequests),
            avgRunMs: average(this._metrics.totalRunMs, this._metrics.completedRequests + this._metrics.failedRequests),
            avgTokensPerSecond: this._metrics.totalPredictedMs > 0
                ? roundNumber(this._metrics.totalPredictedTokens / (this._metrics.totalPredictedMs / 1000), 1)
                : null,
            lastTokensPerSecond: this._metrics.lastTokensPerSecond,
            lastPromptTokensPerSecond: this._metrics.lastPromptTokensPerSecond,
            lastCompletionTokens: this._metrics.lastCompletionTokens,
            lastPromptTokens: this._metrics.lastPromptTokens,
            lastTotalTokens: this._metrics.lastTotalTokens,
            lastTimingQueueKey: this._metrics.lastTimingQueueKey,
            lastTimingAt: this._metrics.lastTimingAt,
            lastError: this._metrics.lastError,
            activeTotal: this._activeTotal,
            pendingTotal: this._pendingQueue.length,
            globalConcurrency: this.queueConfig.globalConcurrency,
            queues,
            byQueue: this._metrics.byQueue,
        };
    }

    close() {
        this._httpAgent.destroy();
        this._httpsAgent.destroy();
    }

    _buildChatBody({
        prefixKey,
        system = '',
        user,
        messages,
        temperature,
        maxTokens,
        stop,
        topP,
        reasoningEffort,
        responseFormat,
    }) {
        const resolvedSystem = this._resolveSystemPrompt(prefixKey, system);
        const finalMessages = Array.isArray(messages) && messages.length > 0
            ? messages
            : buildMessages(resolvedSystem, user);

        const body = {
            model: this.model,
            messages: finalMessages,
        };
        const tokenLimit = positiveNumber(maxTokens, this.defaultMaxTokens);
        if (supportsReasoningEffort(this.model)) {
            body.max_completion_tokens = tokenLimit;
        } else {
            body.max_tokens = tokenLimit;
        }

        if (!usesDefaultSamplingOnly(this.model)) {
            body.temperature = Number.isFinite(temperature) ? temperature : this.defaultTemperature;
            const resolvedTopP = optionalNumber(topP) ?? this.defaultTopP;
            if (resolvedTopP !== undefined) body.top_p = resolvedTopP;
        }
        if (supportsReasoningEffort(this.model)) {
            body.reasoning_effort = reasoningEffort || this.defaultReasoningEffort;
        }
        if (Array.isArray(stop) && stop.length > 0) body.stop = stop;
        if (responseFormat) body.response_format = responseFormat;
        return body;
    }

    _resolveSystemPrompt(prefixKey, system) {
        if (prefixKey && this._prefixPrompts.has(prefixKey)) {
            return this._prefixPrompts.get(prefixKey);
        }
        return normalizeText(system || '');
    }

    _recordTimings(data, queueKey) {
        const usage = data?.usage || {};
        const completionTokens = Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : null;
        const promptTokens = Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null;
        const totalTokens = Number.isFinite(usage.total_tokens) ? usage.total_tokens : null;

        this._metrics.lastCompletionTokens = completionTokens;
        this._metrics.lastPromptTokens = promptTokens;
        this._metrics.lastTotalTokens = totalTokens;
        this._metrics.lastTokensPerSecond = null;
        this._metrics.lastPromptTokensPerSecond = null;
        this._metrics.lastTimingQueueKey = queueKey || null;
        this._metrics.lastTimingAt = new Date().toISOString();

        if (queueKey) {
            const queueMetrics = this._ensureQueueMetrics(queueKey);
            queueMetrics.lastCompletionTokens = completionTokens;
            queueMetrics.lastPromptTokens = promptTokens;
            queueMetrics.lastTotalTokens = totalTokens;
        }
    }

    _enqueueChat(options, task) {
        const queueEnabled = options.queue !== false && this.queueEnabled;
        const queueKey = this._resolveQueueKey(options);
        const priority = this._resolvePriority(queueKey, options.priority);

        this._metrics.totalRequests++;
        this._ensureQueueMetrics(queueKey).received++;

        if (!queueEnabled) {
            return this._runQueueTask(queueKey, Date.now(), task);
        }

        this._getQueue(queueKey);
        if (this._pendingQueue.length >= this.queueConfig.maxPending) {
            const error = new Error(`[AIService] queue is full (${this._pendingQueue.length}/${this.queueConfig.maxPending})`);
            this._metrics.failedRequests++;
            this._metrics.lastError = error.message;
            this._ensureQueueMetrics(queueKey).failed++;
            return Promise.reject(error);
        }

        this._metrics.queuedRequests++;
        this._ensureQueueMetrics(queueKey).queued++;

        return new Promise((resolve, reject) => {
            this._pendingQueue.push({
                queueKey,
                priority,
                seq: this._queueSeq++,
                enqueuedAt: Date.now(),
                task,
                resolve,
                reject,
            });
            this._pendingQueue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
            this._scheduleDrainQueue();
        });
    }

    _scheduleDrainQueue() {
        if (this._drainScheduled) return;
        this._drainScheduled = true;
        setImmediate(() => {
            this._drainScheduled = false;
            this._drainQueue();
        });
    }

    _drainQueue() {
        while (this._activeTotal < this.queueConfig.globalConcurrency && this._pendingQueue.length > 0) {
            const index = this._pendingQueue.findIndex(candidate => {
                const candidateQueue = this._getQueue(candidate.queueKey);
                return candidateQueue.active < candidateQueue.concurrency;
            });
            if (index < 0) return;

            const item = this._pendingQueue.splice(index, 1)[0];
            const queue = this._getQueue(item.queueKey);
            queue.active++;
            this._activeTotal++;
            this._runQueueTask(item.queueKey, item.enqueuedAt, item.task)
                .then(item.resolve, item.reject)
                .finally(() => {
                    queue.active--;
                    this._activeTotal--;
                    this._scheduleDrainQueue();
                });
        }
    }

    async _runQueueTask(queueKey, enqueuedAt, task) {
        const waitMs = Date.now() - enqueuedAt;
        const startedAt = Date.now();
        this._metrics.totalWaitMs += waitMs;
        this._ensureQueueMetrics(queueKey).totalWaitMs += waitMs;

        try {
            const result = await task();
            const runMs = Date.now() - startedAt;
            this._metrics.completedRequests++;
            this._metrics.totalRunMs += runMs;
            const queueMetrics = this._ensureQueueMetrics(queueKey);
            queueMetrics.completed++;
            queueMetrics.totalRunMs += runMs;
            return result;
        } catch (error) {
            const runMs = Date.now() - startedAt;
            this._metrics.failedRequests++;
            this._metrics.totalRunMs += runMs;
            this._metrics.lastError = error.message;
            const queueMetrics = this._ensureQueueMetrics(queueKey);
            queueMetrics.failed++;
            queueMetrics.totalRunMs += runMs;
            queueMetrics.lastError = error.message;
            throw error;
        }
    }

    _resolveQueueKey(options = {}) {
        if (options.queueKey) return String(options.queueKey);
        if (options.prefixKey && this.queueConfig.prefixQueues[options.prefixKey]) {
            return this.queueConfig.prefixQueues[options.prefixKey];
        }
        return 'default';
    }

    _resolvePriority(queueKey, priority) {
        if (Number.isFinite(priority)) return priority;
        return Number.isFinite(this.queueConfig.queues[queueKey]?.priority)
            ? this.queueConfig.queues[queueKey].priority
            : this.queueConfig.defaultPriority;
    }

    _getQueue(queueKey) {
        if (!this._queues.has(queueKey)) {
            const configured = this.queueConfig.queues[queueKey] || {};
            this._queues.set(queueKey, {
                active: 0,
                pending: [],
                concurrency: positiveNumber(configured.concurrency, this.queueConfig.defaultConcurrency),
            });
        }
        return this._queues.get(queueKey);
    }

    _ensureQueueMetrics(queueKey) {
        if (!this._metrics.byQueue[queueKey]) {
            this._metrics.byQueue[queueKey] = {
                received: 0,
                queued: 0,
                completed: 0,
                failed: 0,
                totalWaitMs: 0,
                totalRunMs: 0,
                lastError: null,
            };
        }
        return this._metrics.byQueue[queueKey];
    }

    async _postWithRetry(url, body, { timeoutMs, signal, retries } = {}) {
        let lastError = null;
        const maxRetries = Number.isInteger(retries) && retries >= 0 ? retries : this.retries;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await this._requestJson('POST', url, body, { timeoutMs, signal });
            } catch (error) {
                lastError = error;
                const status = error?.statusCode;
                if (error?.name === 'AbortError') throw error;
                if (status && status >= 400 && status < 500 && status !== 429) throw error;
                if (attempt >= maxRetries) break;

                const waitMs = DEFAULT_BACKOFF_MS * (2 ** attempt) + Math.floor(Math.random() * 250);
                console.warn(`[AIService] request failed (${attempt + 1}/${maxRetries + 1}): ${error.message}. retrying in ${waitMs}ms`);
                await sleep(waitMs);
            }
        }

        throw lastError || new Error('[AIService] unknown request failure');
    }

    _requestJson(method, url, body, { timeoutMs, signal } = {}) {
        const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
        const parsedUrl = new URL(url);
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
            return Promise.reject(new Error(`unsupported URL protocol: ${parsedUrl.protocol}`));
        }
        const effectiveTimeout = timeoutMs || this.timeoutMs;

        return new Promise((resolve, reject) => {
            const headers = {
                Accept: 'application/json',
                Connection: 'keep-alive',
            };
            if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

            if (payload) {
                headers['Content-Type'] = 'application/json; charset=utf-8';
                headers['Content-Length'] = payload.length;
            }

            const isHttps = parsedUrl.protocol === 'https:';
            const transport = isHttps ? https : http;
            const agent = isHttps ? this._httpsAgent : this._httpAgent;
            const req = transport.request({
                method,
                hostname: parsedUrl.hostname,
                port: parsedUrl.port || (isHttps ? 443 : 80),
                path: parsedUrl.pathname + parsedUrl.search,
                headers,
                agent,
                timeout: effectiveTimeout,
            }, response => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    if (response.statusCode < 200 || response.statusCode >= 300) {
                        const error = new Error(`HTTP ${response.statusCode}: ${text.slice(0, 500)}`);
                        error.statusCode = response.statusCode;
                        reject(error);
                        return;
                    }

                    if (!text.trim()) {
                        resolve({});
                        return;
                    }

                    try {
                        resolve(JSON.parse(text));
                    } catch (error) {
                        reject(new Error(`JSON parse failed: ${error.message} :: ${text.slice(0, 300)}`));
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error(`request timeout (${effectiveTimeout}ms)`)));

            if (signal) {
                if (signal.aborted) {
                    req.destroy(new Error('AbortSignal aborted'));
                } else {
                    signal.addEventListener('abort', () => req.destroy(new Error('AbortSignal aborted')), { once: true });
                }
            }

            if (payload) req.write(payload);
            req.end();
        });
    }
}

function buildMessages(system, user) {
    if (!user || typeof user !== 'string') {
        throw new Error('[AIService] user message is required.');
    }

    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: user });
    return messages;
}

function extractContent(data) {
    const message = data?.choices?.[0]?.message;
    if (!message) return undefined;
    return typeof message.content === 'string' ? message.content : '';
}

function stripReasoning(text) {
    return String(text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
        .replace(/^\s*(?:Thought|Thinking|Reasoning|Analysis)\s*:[\s\S]*?(?=\n\s*(?:Answer|Final)\s*:)/i, '')
        .replace(/^\s*(?:Answer|Final)\s*:\s*/i, '')
        .trim();
}

function hashText(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return Math.abs(hash).toString(16);
}

function mergeQueueConfig(queueConfig = {}) {
    const queues = {
        ...DEFAULT_QUEUE_CONFIG.queues,
        ...(queueConfig.queues || {}),
    };
    const prefixQueues = {
        ...DEFAULT_QUEUE_CONFIG.prefixQueues,
        ...(queueConfig.prefixQueues || {}),
    };

    return {
        enabled: queueConfig.enabled !== undefined ? queueConfig.enabled : DEFAULT_QUEUE_CONFIG.enabled,
        globalConcurrency: positiveNumber(queueConfig.globalConcurrency, DEFAULT_QUEUE_CONFIG.globalConcurrency),
        defaultConcurrency: positiveNumber(queueConfig.defaultConcurrency, DEFAULT_QUEUE_CONFIG.defaultConcurrency),
        defaultPriority: Number.isFinite(queueConfig.defaultPriority) ? queueConfig.defaultPriority : DEFAULT_QUEUE_CONFIG.defaultPriority,
        maxPending: positiveNumber(queueConfig.maxPending, DEFAULT_QUEUE_CONFIG.maxPending),
        queues,
        prefixQueues,
    };
}

function average(total, count) {
    return count > 0 ? Math.round(total / count) : 0;
}

function roundNumber(value, digits = 1) {
    if (!Number.isFinite(value)) return null;
    const scale = 10 ** digits;
    return Math.round(value * scale) / scale;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeText(text) {
    return String(text || '').replace(/\r\n/g, '\n').trim();
}

function finiteNumber(value, fallback) {
    return Number.isFinite(value) ? value : fallback;
}

function positiveNumber(value, fallback) {
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value, fallback) {
    return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function optionalNumber(value) {
    return Number.isFinite(value) ? value : undefined;
}

function normalizeProvider(provider) {
    const value = String(provider || '').trim().toLowerCase();
    if (['local', 'localllm', 'llama', 'llama.cpp'].includes(value)) return 'local';
    return 'openai';
}

function buildProviderProfiles(options = {}) {
    const openai = options.providers?.openai || {};
    const local = options.providers?.local || {};

    return {
        openai: {
            baseUrl: openai.baseUrl || options.baseUrl || DEFAULT_BASE_URL,
            model: openai.model || options.model || DEFAULT_MODEL,
            apiKey: openai.apiKey || options.apiKey || (options.apiKeyEnv ? process.env[options.apiKeyEnv] : null) || process.env.OPENAI_API_KEY || null,
            publicModelLabel: openai.publicModelLabel || options.publicModelLabel || 'OpenAI',
        },
        local: {
            baseUrl: local.baseUrl || options.localBaseUrl || process.env.LOCAL_LLM_BASE_URL || 'http://127.0.0.1:8080',
            model: local.model || options.localModel || process.env.LOCAL_LLM_MODEL || 'gemma4-e4b',
            apiKey: local.apiKey || options.localApiKey || process.env.LOCAL_LLM_API_KEY || null,
            publicModelLabel: local.publicModelLabel || options.localPublicModelLabel || process.env.LOCAL_LLM_PUBLIC_MODEL_LABEL || 'LocalLLM Gemma4 E4B',
        },
    };
}

function usesDefaultSamplingOnly(model) {
    return /^gpt-5(?:-|$)/i.test(String(model || ''));
}

function supportsReasoningEffort(model) {
    return /^gpt-5(?:-|$)/i.test(String(model || '')) || /^o\d/i.test(String(model || ''));
}

let sharedService = null;
let evaluatorService = null;

function initSharedLlamaService(llamaConfig = {}) {
    if (!sharedService) {
        sharedService = new OpenAiService(llamaConfig);
    }
    return sharedService;
}

function getSharedLlamaService() {
    if (!sharedService) {
        try {
            const config = require('../config');
            sharedService = new OpenAiService(config.openai || {});
        } catch {
            sharedService = new OpenAiService({});
        }
    }
    return sharedService;
}

function initEvaluatorLlamaService(llamaConfig = {}) {
    if (!evaluatorService) {
        evaluatorService = new OpenAiService(llamaConfig);
    }
    return evaluatorService;
}

function getEvaluatorLlamaService() {
    if (!evaluatorService) {
        try {
            const config = require('../config');
            evaluatorService = new OpenAiService(config.openai || {});
        } catch {
            evaluatorService = getSharedLlamaService();
        }
    }
    return evaluatorService;
}

module.exports = OpenAiService;
module.exports.LlamaService = OpenAiService;
module.exports.OpenAiService = OpenAiService;
module.exports.initSharedLlamaService = initSharedLlamaService;
module.exports.getSharedLlamaService = getSharedLlamaService;
module.exports.initEvaluatorLlamaService = initEvaluatorLlamaService;
module.exports.getEvaluatorLlamaService = getEvaluatorLlamaService;
