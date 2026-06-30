const { getEvaluatorLlamaService } = require('./llamaService');
const {
    createTranslationQualityRun,
    finalizeTranslationQualityRun,
    getTranslationSamplesForAudit,
    createTranslationQualityItem,
    saveTranslationQualityAttempt,
    finalizeTranslationQualityItem,
    enqueueTranslationHumanReview,
    updateTelegramMessageTranslation,
} = require('./databaseService');

const PRIMARY_MODEL = 'AI';
const ESCALATION_MODEL = 'AI';
const EVALUATOR_MODEL = 'AI';
const THINKING_LEVEL = 'minimal';
const MAX_RETRIES = 2;
const DEFAULT_SAMPLE_SIZE = 30;

const llamaService = getEvaluatorLlamaService();
const EVALUATOR_PREFIX_KEY = 'translationQuality.evaluate';
const REPAIR_PREFIX_KEY = 'translationQuality.repair';

const EVALUATOR_SYSTEM_PROMPT = `Strictly grade Korean news translation against SOURCE only. Do not rewrite. Return JSON only: {"fidelity":0..30,"omission":0..20,"addition":0..10,"naturalness":0..10,"summary_groundedness":0..10,"summary_coverage":0..10,"critical_issues":[codes]}. Codes: FIDELITY_LOW,OMISSION_HIGH,ADDITION_DETECTED,NATURALNESS_LOW,SUMMARY_NOT_GROUNDED,SUMMARY_MISSES_KEY_POINT.`;

const REPAIR_SYSTEM_PROMPT = `Correct Korean news translation using SOURCE only. Preserve numbers/dates/entities/tickers; no added facts/inference.`;

llamaService.registerPrefix(EVALUATOR_PREFIX_KEY, EVALUATOR_SYSTEM_PROMPT);
llamaService.registerPrefix(REPAIR_PREFIX_KEY, REPAIR_SYSTEM_PROMPT);

async function runDailyTranslationQualityAudit(options = {}) {
    const sampleSize = options.sampleSize || DEFAULT_SAMPLE_SIZE;
    const sinceHours = options.sinceHours || 24;
    const runId = await createTranslationQualityRun({
        runDate: getKstDateString(),
        timezone: 'Asia/Seoul',
        sampleSize,
        status: 'running',
        notes: `sinceHours=${sinceHours}`,
    });

    try {
        const samples = await getTranslationSamplesForAudit({ sinceHours, limit: sampleSize });
        let passCount = 0;
        let reviewCount = 0;

        for (const sample of samples) {
            const result = await auditOneItem(runId, sample);
            if (result.status === 'pass') passCount++;
            if (result.status === 'human_review') reviewCount++;
        }

        await finalizeTranslationQualityRun(runId, {
            status: 'completed',
            notes: `processed=${samples.length}, pass=${passCount}, review=${reviewCount}`,
        });
        return { runId, processed: samples.length, passCount, reviewCount };
    } catch (error) {
        await finalizeTranslationQualityRun(runId, {
            status: 'failed',
            notes: error.message,
        });
        throw error;
    }
}

async function auditOneItem(runId, sample) {
    const itemId = await createTranslationQualityItem({
        runId,
        messageRowId: sample.id,
        messageId: sample.message_id,
        chatUsername: sample.chat_username,
        originalText: sample.original_text,
        initialSummary: sample.summary,
        initialTranslation: sample.translated_text,
        finalStatus: 'pending',
    });

    let candidate = {
        summary: sample.summary || '',
        translation: sample.translated_text || '',
        modelName: PRIMARY_MODEL,
        thinkingLevel: THINKING_LEVEL,
        escalatedModel: null,
    };

    for (let attemptNo = 0; attemptNo <= MAX_RETRIES; attemptNo++) {
        const ruleEval = evaluateRules(sample.original_text, candidate.summary, candidate.translation);
        const llmEval = ruleEval.hardFail
            ? null
            : await evaluateWithLlm(sample.original_text, candidate.summary, candidate.translation);

        const decision = decideNextAction(ruleEval, llmEval, attemptNo);
        const totalScore = computeTotalScore(ruleEval, llmEval);
        const failCodes = [...new Set([
            ...ruleEval.failCodes,
            ...(llmEval?.critical_issues || []),
        ])];

        await saveTranslationQualityAttempt({
            qualityItemId: itemId,
            attemptNo,
            attemptType: decision.attemptType,
            modelName: candidate.modelName,
            thinkingLevel: candidate.thinkingLevel,
            ruleScore: ruleEval.ruleScore,
            fidelityScore: llmEval?.fidelity ?? null,
            naturalnessScore: llmEval?.naturalness ?? null,
            summaryScore: llmEval
                ? (llmEval.summary_groundedness || 0) + (llmEval.summary_coverage || 0)
                : null,
            totalScore,
            hardFail: ruleEval.hardFail,
            failCodes: JSON.stringify(failCodes),
            evaluatorModel: llmEval ? EVALUATOR_MODEL : null,
            evaluatorPayload: llmEval ? JSON.stringify(llmEval) : null,
            candidateSummary: candidate.summary,
            candidateTranslation: candidate.translation,
        });

        if (decision.status === 'pass') {
            if (
                candidate.summary !== (sample.summary || '') ||
                candidate.translation !== (sample.translated_text || '')
            ) {
                await updateTelegramMessageTranslation(sample.id, {
                    summary: candidate.summary,
                    translatedText: candidate.translation,
                });
            }
            await finalizeTranslationQualityItem({
                itemId,
                finalSummary: candidate.summary,
                finalTranslation: candidate.translation,
                finalStatus: 'pass',
                retryCount: attemptNo,
                escalatedModel: candidate.escalatedModel,
            });
            return { status: 'pass', itemId };
        }

        if (decision.status === 'human_review') {
            await finalizeTranslationQualityItem({
                itemId,
                finalSummary: candidate.summary,
                finalTranslation: candidate.translation,
                finalStatus: 'human_review',
                retryCount: attemptNo,
                escalatedModel: candidate.escalatedModel,
                humanReviewRequired: true,
                failureReason: decision.reason,
            });
            await enqueueTranslationHumanReview({
                qualityItemId: itemId,
                priority: decision.priority || 'normal',
                reason: decision.reason,
            });
            return { status: 'human_review', itemId };
        }

        candidate = await repairCandidate({
            originalText: sample.original_text,
            currentSummary: candidate.summary,
            currentTranslation: candidate.translation,
            action: decision.action,
            failCodes,
            modelName: decision.modelName,
        });
        candidate.escalatedModel = decision.modelName === ESCALATION_MODEL ? ESCALATION_MODEL : candidate.escalatedModel;
    }

    return { status: 'human_review', itemId };
}

const STALE_TITLE_PATTERNS = [
    /트럼프[^\n]{0,12}(전\s*(?:미\s*|미국\s*)?대통령|전임\s*(?:미\s*|미국\s*)?대통령)/,
    /(전\s*(?:미\s*|미국\s*)?대통령|전임\s*(?:미\s*|미국\s*)?대통령)[^\n]{0,12}트럼프/,
    /\bformer\s+(?:u\.?s\.?\s+)?president\s+trump\b/i,
    /\bex-?president\s+trump\b/i,
    /밴스[^\n]{0,12}전\s*부통령/,
    /루비오[^\n]{0,12}전\s*(?:미\s*|미국\s*)?국무장관/,
    /베센트[^\n]{0,12}전\s*(?:미\s*|미국\s*)?재무장관/,
];

function hasStaleTitle(text) {
    if (!text) return false;
    for (const re of STALE_TITLE_PATTERNS) {
        if (re.test(text)) return true;
    }
    return false;
}

function evaluateRules(originalText, summary, translation) {
    const failCodes = [];
    const penalties = [];
    let ruleScore = 100;
    let hardFail = false;

    const addPenalty = (code, amount, severity, meta = {}) => {
        failCodes.push(code);
        penalties.push({ code, severity, amount, ...meta });
        ruleScore -= amount;
    };
    const addHardFail = (code, meta = {}) => {
        hardFail = true;
        failCodes.push(code);
        penalties.push({ code, severity: 'hard', amount: 100, ...meta });
        ruleScore = 0;
    };

    if (!summary || !translation) {
        return {
            hardFail: true,
            failCodes: ['FORMAT_INVALID'],
            ruleScore: 0,
            penalties: [{ code: 'FORMAT_INVALID', severity: 'hard', amount: 100 }],
        };
    }

    const hangulRe = /[\uAC00-\uD7A3]/g;
    const latinRe = /[A-Za-z]/g;
    const srcHangul = (originalText.match(hangulRe) || []).length;
    const sourceKoreanRatio = srcHangul / Math.max(originalText.length, 1);
    if (sourceKoreanRatio <= 0.4) {
        const tgtHangul = (translation.match(hangulRe) || []).length;
        const tgtLatin = (translation.match(latinRe) || []).length;
        const letters = tgtHangul + tgtLatin;
        const untranslatedLine = findUntranslatedEnglishLine(translation);
        if (untranslatedLine) {
            addHardFail('UNTRANSLATED', { line: untranslatedLine.slice(0, 160), reason: 'english_sentence_left_in_translation' });
        }
        if (!hardFail && letters >= 10) {
            const koreanRatio = tgtHangul / letters;
            if (koreanRatio < 0.15) {
                addPenalty('UNTRANSLATED', 40, 'major', { koreanRatio: +koreanRatio.toFixed(2), hangul: tgtHangul, latin: tgtLatin });
            } else if (koreanRatio < 0.30) {
                addPenalty('UNTRANSLATED', 25, 'moderate', { koreanRatio: +koreanRatio.toFixed(2), hangul: tgtHangul, latin: tgtLatin });
            }
        }
    }

    if (summary.length > 50) {
        const over = summary.length - 50;
        const amount = Math.min(20, over);
        const severity = over >= 20 ? 'major' : over >= 10 ? 'moderate' : 'minor';
        addPenalty('SUMMARY_TOO_LONG', amount, severity, { length: summary.length });
    }

    const periodCount = countSentencePeriods(summary);
    if (periodCount > 0) {
        const amount = Math.min(15, periodCount * 5);
        const severity = periodCount >= 3 ? 'major' : periodCount >= 2 ? 'moderate' : 'minor';
        addPenalty('SUMMARY_HAS_PERIOD', amount, severity, { count: periodCount });
    }

    const staleSummary = hasStaleTitle(summary);
    const staleTranslation = hasStaleTitle(translation);
    if (staleSummary || staleTranslation) {
        const both = staleSummary && staleTranslation;
        const amount = both ? 35 : 25;
        const severity = both ? 'major' : 'moderate';
        const locations = [staleSummary && 'summary', staleTranslation && 'translation'].filter(Boolean);
        addPenalty('STALE_TITLE', amount, severity, { locations });
    }

    const sourceNumbers = extractNumbers(originalText);
    const translatedNumbers = extractNumbers(translation);
    const missingNumbers = sourceNumbers.filter((value) =>
        !translatedNumbers.includes(value) &&
        !isIgnorableMissingNumber(value, originalText, translation)
    );
    if (missingNumbers.length > 0) {
        const n = missingNumbers.length;
        const amount = n === 1 ? 10 : n === 2 ? 18 : n === 3 ? 24 : 30;
        const severity = n >= 3 ? 'major' : n >= 2 ? 'moderate' : 'minor';
        addPenalty('NUMBER_MISMATCH', amount, severity, { missing: n, values: missingNumbers });
    }

    const extraNumericClaims = findExtraNumericClaims(originalText, translation);
    if (extraNumericClaims.length > 0) {
        const hardExtraClaims = extraNumericClaims.filter((value) => !isSoftExtraNumericClaim(value, originalText, translation));
        if (hardExtraClaims.length > 0) {
            addHardFail('EXTRA_NUMBER', { values: hardExtraClaims });
        }
    }

    const sourceMagCount = countSourceMagnitudeNumbers(originalText);
    const targetMagCount = countTargetMagnitudeTokens(translation);
    if (sourceMagCount > 0 && targetMagCount < sourceMagCount) {
        const missing = sourceMagCount - targetMagCount;
        const amount = missing === 1 ? 12 : missing === 2 ? 20 : 28;
        const severity = missing >= 3 ? 'major' : missing >= 2 ? 'moderate' : 'minor';
        addPenalty('MAGNITUDE_DROPPED', amount, severity, { missing, sourceMagCount, targetMagCount });
    }

    const movementMismatch = detectMovementMismatch(originalText, translation);
    if (movementMismatch) {
        addHardFail('MOVEMENT_MISMATCH', movementMismatch);
    }

    const uncertainty = detectUncertaintyDropped(originalText, translation);
    if (uncertainty) {
        addPenalty('UNCERTAINTY_DROPPED', 35, 'major', uncertainty);
    }

    const termIssues = detectFinancialTermIssues(originalText, translation);
    if (termIssues.hard.length > 0) {
        addHardFail('FIN_TERM_MISTRANSLATED', { terms: termIssues.hard });
    }
    if (termIssues.missing.length > 0) {
        const amount = Math.min(45, termIssues.missing.length * 18);
        addPenalty('FIN_TERM_MISMATCH', amount, 'major', { terms: termIssues.missing });
    }

    const sourceDates = extractDates(originalText);
    const translatedDates = extractDates(translation);
    const missingDates = sourceDates.filter((value) => !translatedDates.includes(value));
    if (missingDates.length > 0) {
        const n = missingDates.length;
        const amount = n === 1 ? 8 : n === 2 ? 15 : 22;
        const severity = n >= 3 ? 'major' : n >= 2 ? 'moderate' : 'minor';
        addPenalty('DATE_MISMATCH', amount, severity, { missing: n, values: missingDates });
    }

    const sourceTickers = extractTickers(originalText);
    const translatedTickers = extractTickers(translation);
    const missingTickers = sourceTickers.filter((value) =>
        !translatedTickers.includes(value) &&
        !hasTickerInText(translation, value) &&
        !isTickerRepresentedByCompanyName(value, originalText, translation)
    );
    if (missingTickers.length > 0) {
        const n = missingTickers.length;
        const amount = n === 1 ? 8 : n === 2 ? 14 : 20;
        const severity = n >= 3 ? 'major' : n >= 2 ? 'moderate' : 'minor';
        addPenalty('ENTITY_MISMATCH', amount, severity, { missing: n, values: missingTickers });
    }

    const ratio = translation.length / Math.max(originalText.length, 1);
    const rounded = +ratio.toFixed(2);
    const lengthPenalty = getLengthOutlierPenalty(originalText, translation, ratio);
    if (lengthPenalty) {
        addPenalty('LENGTH_OUTLIER', lengthPenalty.amount, lengthPenalty.severity, {
            ratio: rounded,
            direction: lengthPenalty.direction,
        });
    }

    const omissionPenalty = getSentenceOmissionPenalty(originalText, translation);
    if (omissionPenalty) {
        addPenalty('OMISSION_HIGH', omissionPenalty.amount, omissionPenalty.severity, {
            sourceUnits: omissionPenalty.sourceUnits,
            targetUnits: omissionPenalty.targetUnits,
        });
    }

    const lineOmissionPenalty = getLineOmissionPenalty(originalText, translation);
    if (lineOmissionPenalty) {
        addPenalty('OMISSION_HIGH', lineOmissionPenalty.amount, lineOmissionPenalty.severity, {
            sourceLines: lineOmissionPenalty.sourceLines,
            targetLines: lineOmissionPenalty.targetLines,
            reason: lineOmissionPenalty.reason,
        });
    }

    return {
        hardFail,
        failCodes,
        ruleScore: Math.max(ruleScore, 0),
        penalties,
    };
}

function getSentenceOmissionPenalty(originalText = '', translation = '') {
    const source = String(originalText || '');
    const target = String(translation || '');
    if (source.length < 420) return null;

    const sourceUnits = countClaimUnits(source, 'source');
    const targetUnits = countClaimUnits(target, 'target');
    if (sourceUnits < 4) return null;

    if (targetUnits <= Math.max(1, Math.floor(sourceUnits * 0.35))) {
        return { amount: 35, severity: 'major', sourceUnits, targetUnits };
    }
    if (targetUnits <= Math.max(2, Math.floor(sourceUnits * 0.5))) {
        return { amount: 25, severity: 'major', sourceUnits, targetUnits };
    }
    return null;
}

function getLineOmissionPenalty(originalText = '', translation = '') {
    const sourceLines = getSubstantiveLines(originalText, 'source');
    if (sourceLines.length < 2) return null;

    const targetLines = getSubstantiveLines(translation, 'target');
    if (targetLines.length >= sourceLines.length) return null;

    return {
        amount: sourceLines.length >= 3 ? 30 : 25,
        severity: 'major',
        sourceLines: sourceLines.length,
        targetLines: targetLines.length,
        reason: 'multi_line_source_collapsed_or_omitted',
    };
}

function getSubstantiveLines(text = '', mode = 'source') {
    const minLength = mode === 'source' ? 24 : 10;
    return String(text || '')
        .split(/\r?\n+/)
        .map(line => line.trim())
        .filter(line =>
            line.length >= minLength &&
            !/^(?:source|original|summary|translation)\s*:?\s*$/i.test(line) &&
            !/^[@#][\w_]+$/.test(line) &&
            !/^https?:\/\//i.test(line)
        );
}


function countClaimUnits(text = '', mode = 'source') {
    const value = String(text || '')
        .replace(/\b(?:truthsocial\.com|Translated from \w+)\b/gi, ' ')
        .replace(/[@#][\w_]+/g, ' ')
        .trim();
    if (!value) return 0;

    const minLineLength = mode === 'source' ? 18 : 10;
    const minSentenceLength = mode === 'source' ? 28 : 12;
    const lineUnits = value
        .split(/\r?\n+/)
        .map(line => line.trim())
        .filter(line => line.length >= minLineLength).length;
    const sentenceUnits = value
        .split(/(?<=[.!?])\s+|;\s+|(?:\s+-\s+)/)
        .map(part => part.trim())
        .filter(part => part.length >= minSentenceLength).length;

    return Math.max(lineUnits, sentenceUnits);
}


function findUntranslatedEnglishLine(text = '') {
    const englishCue = /\b(?:the|a|an|has|have|had|said|says|confirms?|confirmed|warned|would|could|should|begins?|began|market|markets|as|if|to|of|in|on|for|with|from|that|which|will|may|according|reopen|respond|explored?|deploy(?:ing|ed|s)?|forces?|strait|passengers|disembarkment)\b/i;
    for (const rawLine of String(text || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^(?:source|original)\s*:/i.test(line)) return line;

        const latin = (line.match(/[A-Za-z]/g) || []).length;
        if (latin < 14 || !englishCue.test(line)) continue;

        const hangul = (line.match(/[\uAC00-\uD7A3]/g) || []).length;
        const latinRatio = latin / Math.max(latin + hangul, 1);
        if (latinRatio >= 0.45) return line;
    }
    return null;
}

async function evaluateWithLlm(originalText, summary, translation) {
    const prompt = `SOURCE:
${originalText}

SUMMARY:
${summary}

TRANSLATION:
${translation}`;

    try {
        const raw = await llamaService.chat({
            prefixKey: EVALUATOR_PREFIX_KEY,
            system: EVALUATOR_SYSTEM_PROMPT,
            user: prompt,
            temperature: 0.1,
            maxTokens: 700,
            timeoutMs: 60_000,
        });
        return safeParseEvaluatorJson(raw);
    } catch (error) {
        return {
            fidelity: 0,
            omission: 0,
            addition: 0,
            naturalness: 0,
            summary_groundedness: 0,
            summary_coverage: 0,
            critical_issues: ['EVAL_REQUEST_FAILED'],
            notes: error.message,
        };
    }
}

function decideNextAction(ruleEval, llmEval, attemptNo) {
    const failCodes = [...new Set([
        ...ruleEval.failCodes,
        ...(llmEval?.critical_issues || []),
    ])];
    const totalScore = computeTotalScore(ruleEval, llmEval);

    if (
        !ruleEval.hardFail &&
        totalScore >= 85 &&
        (llmEval?.fidelity ?? 30) >= 24 &&
        !failCodes.includes('EVAL_JSON_PARSE_FAIL') &&
        !failCodes.includes('EVAL_REQUEST_FAILED')
    ) {
        return { status: 'pass', attemptType: 'evaluate' };
    }

    if (attemptNo >= MAX_RETRIES) {
        return {
            status: 'human_review',
            attemptType: 'final_fail',
            reason: failCodes.join(', ') || 'score_below_threshold',
            priority: failCodes.some((code) => ['NUMBER_MISMATCH', 'DATE_MISMATCH', 'ENTITY_MISMATCH'].includes(code))
                ? 'high'
                : 'normal',
        };
    }

    const summaryOnlyCodes = new Set([
        'SUMMARY_TOO_LONG',
        'SUMMARY_HAS_PERIOD',
        'SUMMARY_NOT_GROUNDED',
        'SUMMARY_MISSES_KEY_POINT',
    ]);
    const summaryOnlyFail = failCodes.length > 0 && failCodes.every((code) => summaryOnlyCodes.has(code));
    if (summaryOnlyFail) {
        return {
            status: 'retry',
            attemptType: 'repair_summary',
            action: 'repair_summary',
            modelName: PRIMARY_MODEL,
        };
    }

    const needsEscalation = attemptNo >= 1 || failCodes.some((code) =>
        ['NUMBER_MISMATCH', 'DATE_MISMATCH', 'ENTITY_MISMATCH', 'FIDELITY_LOW', 'OMISSION_HIGH', 'ADDITION_DETECTED'].includes(code)
    );

    return {
        status: 'retry',
        attemptType: needsEscalation ? 'retranslate_escalated' : 'retranslate',
        action: 'retranslate',
        modelName: needsEscalation ? ESCALATION_MODEL : PRIMARY_MODEL,
    };
}

async function repairCandidate({ originalText, currentSummary, currentTranslation, action, failCodes, modelName }) {
    if (action === 'repair_summary') {
        const prompt = `Rewrite SUMMARY only: Korean <=50 chars, no period, source-grounded, no added facts. Output summary text only.

SOURCE:
${originalText}

CURRENT_SUMMARY:
${currentSummary}

FAIL_CODES:
${failCodes.join(', ')}`;

        const summary = (await llamaService.chat({
            prefixKey: REPAIR_PREFIX_KEY,
            system: REPAIR_SYSTEM_PROMPT,
            user: prompt,
            temperature: 0.15,
            maxTokens: 120,
            timeoutMs: 45_000,
        })).trim();
        return {
            summary,
            translation: currentTranslation,
            modelName,
            thinkingLevel: THINKING_LEVEL,
        };
    }

    const prompt = `Use SOURCE only; preserve numbers/dates/entities/tickers; no added facts/inference; summary <=50 chars, no period.
Output exactly:
SUMMARY: [summary]
TRANSLATION: [translation]

SOURCE:
${originalText}

CURRENT_SUMMARY:
${currentSummary}

CURRENT_TRANSLATION:
${currentTranslation}

FAIL_CODES:
${failCodes.join(', ')}`;

    const raw = await llamaService.chat({
        prefixKey: REPAIR_PREFIX_KEY,
        system: REPAIR_SYSTEM_PROMPT,
        user: prompt,
        temperature: 0.15,
        maxTokens: 900,
        timeoutMs: 60_000,
    });
    return parseSummaryTranslation(raw, modelName);
}

function computeTotalScore(ruleEval, llmEval) {
    if (!llmEval) {
        return ruleEval.ruleScore;
    }

    const translationScore =
        (llmEval.fidelity || 0) +
        (llmEval.omission || 0) +
        (llmEval.addition || 0) +
        (llmEval.naturalness || 0);
    const summaryScore =
        (llmEval.summary_groundedness || 0) +
        (llmEval.summary_coverage || 0);

    return Math.max(0, Math.round(
        (ruleEval.ruleScore * 0.2) +
        (translationScore * 0.8) +
        summaryScore
    ));
}

function parseSummaryTranslation(raw, modelName) {
    const summaryMatch = raw.match(/SUMMARY:\s*(.+)/);
    const translationMatch = raw.match(/TRANSLATION:\s*([\s\S]+)/);
    return {
        summary: summaryMatch ? summaryMatch[1].trim() : '',
        translation: translationMatch ? translationMatch[1].trim() : '',
        modelName,
        thinkingLevel: THINKING_LEVEL,
    };
}

function safeParseEvaluatorJson(raw) {
    try {
        const match = raw.match(/\{[\s\S]*\}/);
        if (!match) throw new Error('No JSON object found');
        const parsed = JSON.parse(match[0]);
        return {
            fidelity: clampScore(parsed.fidelity, 0, 30),
            omission: clampScore(parsed.omission, 0, 20),
            addition: clampScore(parsed.addition, 0, 10),
            naturalness: clampScore(parsed.naturalness, 0, 10),
            summary_groundedness: clampScore(parsed.summary_groundedness, 0, 10),
            summary_coverage: clampScore(parsed.summary_coverage, 0, 10),
            critical_issues: Array.isArray(parsed.critical_issues) ? parsed.critical_issues : ['EVAL_JSON_PARSE_FAIL'],
            notes: parsed.notes || '',
        };
    } catch (error) {
        return {
            fidelity: 0,
            omission: 0,
            addition: 0,
            naturalness: 0,
            summary_groundedness: 0,
            summary_coverage: 0,
            critical_issues: ['EVAL_JSON_PARSE_FAIL'],
            notes: error.message,
        };
    }
}

function clampScore(value, min, max) {
    const num = Number(value);
    if (!Number.isFinite(num)) return min;
    return Math.min(max, Math.max(min, Math.round(num)));
}

const MAGNITUDE_NUMBER_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?\s*(?:trillion|billion|million|thousand|bn|bln|mn|[BbMmKkTt])\b|\d+(?:\.\d+)?\s*(?:trillion|billion|million|thousand|bn|bln|mn|[BbMmKkTt])\b/gi;
const KOREAN_MAGNITUDE_NUMBER_RE = /(?:\d+(?:\.\d+)?\s*(?:조|억|천만|백만|만|천)\s*)+/g;
const MONTH_NAME_TO_NUMBER = new Map([
    ['jan', '1'], ['january', '1'],
    ['feb', '2'], ['february', '2'],
    ['mar', '3'], ['march', '3'],
    ['apr', '4'], ['april', '4'],
    ['may', '5'],
    ['jun', '6'], ['june', '6'],
    ['jul', '7'], ['july', '7'],
    ['aug', '8'], ['august', '8'],
    ['sep', '9'], ['sept', '9'], ['september', '9'],
    ['oct', '10'], ['october', '10'],
    ['nov', '11'], ['november', '11'],
    ['dec', '12'], ['december', '12'],
]);
const QUARTER_RE = /\bQ([1-4])\b|\b([1-4])Q\b/gi;
const ORDINAL_WORD_TO_NUMBER = new Map([
    ['first', '1'],
    ['second', '2'],
    ['third', '3'],
    ['fourth', '4'],
    ['fifth', '5'],
    ['sixth', '6'],
    ['seventh', '7'],
    ['eighth', '8'],
    ['ninth', '9'],
    ['tenth', '10'],
]);

function extractNumbers(text = '') {
    const stripped = text
        .replace(/#[^\s]+/g, ' ')
        .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, ' ')
        .replace(/\d{4}\s*년\s*\d{1,2}\s*월\s*\d{1,2}\s*일/g, ' ')
        .replace(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sept?|September|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},\s+\d{4}\b/gi, ' ')
        .replace(/\b\d{1,3}(?:,\d{3})*(?:\.\d+)?\s*(?:percent|per cent|percentage|pct)\b/gi, ' ')
        .replace(MAGNITUDE_NUMBER_RE, ' ')
        .replace(KOREAN_MAGNITUDE_NUMBER_RE, ' ');
    const values = new Set((stripped.match(/\d{1,3}(?:,\d{3})*(?:\.\d+)?%?|\d+(?:\.\d+)?%?/g) || []).map(normalizePlainNumberToken));
    for (const claim of normalizeNumericClaims(text)) {
        if (!String(claim).endsWith('%')) values.add(String(claim));
    }
    addMonthNumbers(values, text);
    addQuarterNumbers(values, text);
    addOrdinalNumbers(values, text);
    addCardinalWordNumbers(values, text);
    addKoreanNumberWordClaims(values, text);
    return [...values];
}

function normalizePlainNumberToken(token = '') {
    const raw = String(token || '').replace(/,/g, '');
    const pct = raw.endsWith('%') ? '%' : '';
    const numeric = Number(raw.replace(/%$/, ''));
    if (!Number.isFinite(numeric)) return raw.replace(/%$/, '');
    const normalized = Math.abs(numeric) >= 1000 ? Math.round(numeric) : Number(numeric.toFixed(4));
    return `${normalized}${pct}`;
}

function countSourceMagnitudeNumbers(text = '') {
    return (text.match(MAGNITUDE_NUMBER_RE) || []).length;
}

function countTargetMagnitudeTokens(text = '') {
    const korean = text.match(/\d[\d,\.]*\s{0,2}(?:조|억|천만|백만|만|천)/g) || [];
    const english = text.match(/\d[\d,\.]*\s{0,2}(?:trillion|billion|million|thousand|bn|bln|mn|[BbMmKkTt])\b/gi) || [];
    return korean.length + english.length;
}

function normalizeNumericClaims(text = '') {
    const claims = new Set();
    const value = String(text || '');
    let plainScanText = value.replace(/#[^\s]+/g, ' ');
    const multipliers = {
        k: 1e3,
        thousand: 1e3,
        m: 1e6,
        mn: 1e6,
        million: 1e6,
        b: 1e9,
        bn: 1e9,
        bln: 1e9,
        billion: 1e9,
        t: 1e12,
        trillion: 1e12,
    };

    const add = (num, multiplier = 1, suffix = '') => {
        const parsed = Number(String(num || '').replace(/,/g, ''));
        if (!Number.isFinite(parsed)) return;
        const normalized = parsed * multiplier;
        const key = suffix === '%' ? `${roundNumericClaim(normalized)}%` : String(roundNumericClaim(normalized));
        claims.add(key);
    };

    plainScanText = plainScanText.replace(/\$?\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(trillion|billion|million|thousand|bn|bln|mn|[kmbt])\b/gi, (_m, whole, decimal = '', unit) => {
        add(`${whole}${decimal ? `.${decimal}` : ''}`, multipliers[String(unit).toLowerCase()] || 1);
        return ' ';
    });

    plainScanText = plainScanText.replace(/\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(?:percent|per cent|percentage|pct)\b/gi, (_m, whole, decimal = '') => {
        add(`${whole}${decimal ? `.${decimal}` : ''}`, 1, '%');
        return ' ';
    });

    plainScanText = plainScanText.replace(KOREAN_MAGNITUDE_NUMBER_RE, (match) => {
        let total = 0;
        match.replace(/(\d+(?:\.\d+)?)\s*(조|억|천만|백만|만|천)/g, (_m, num, unit) => {
            const multiplier = {
                조: 1e12,
                억: 1e8,
                천만: 1e7,
                백만: 1e6,
                만: 1e4,
                천: 1e3,
            }[unit] || 1;
            total += Number(num) * multiplier;
            return _m;
        });
        if (total > 0) add(total);
        return ' ';
    });

    plainScanText.replace(/\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%)?/g, (_m, whole, decimal = '', pct = '') => {
        add(`${whole}${decimal ? `.${decimal}` : ''}`, 1, pct);
        return _m;
    });

    addMonthNumbers(claims, value);
    addQuarterNumbers(claims, value);
    addOrdinalNumbers(claims, value);
    addCardinalWordNumbers(claims, value);
    addKoreanNumberWordClaims(claims, value);
    return claims;
}

function addMonthNumbers(targetSet, text = '') {
    String(text || '').replace(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sept?|September|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/gi, (match) => {
        if (match === 'may') return match;
        const value = MONTH_NAME_TO_NUMBER.get(match.toLowerCase());
        if (value) targetSet.add(value);
        return match;
    });
}

function addQuarterNumbers(targetSet, text = '') {
    String(text || '').replace(QUARTER_RE, (_match, qPrefix, qSuffix) => {
        const quarter = qPrefix || qSuffix;
        if (quarter) targetSet.add(String(quarter));
        return _match;
    });
    String(text || '').replace(/([1-4])\s*분기/g, (_match, quarter) => {
        targetSet.add(String(quarter));
        return _match;
    });
}

function addOrdinalNumbers(targetSet, text = '') {
    String(text || '').replace(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/gi, (match) => {
        const value = ORDINAL_WORD_TO_NUMBER.get(match.toLowerCase());
        if (value) targetSet.add(value);
        return match;
    });
}

const CARDINAL_WORD_TO_NUMBER = new Map([
    ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'],
    ['five', '5'], ['six', '6'], ['seven', '7'], ['eight', '8'], ['nine', '9'], ['ten', '10'],
]);

function addCardinalWordNumbers(targetSet, text = '') {
    String(text || '').replace(/\bzero\b/gi, (match) => {
        targetSet.add('0');
        return match;
    });
    String(text || '').replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)(?=(?:[-\s]+[a-z]+){0,3}[-\s]+(?:day|days|year|years|week|weeks|month|months|quarter|quarters|hour|hours|minute|minutes|person|people|individuals|prisoners|ships?|vessels?|tankers?|tranche|phase|term|round|stage|colleges?|universities?))/gi, (match) => {
        const value = CARDINAL_WORD_TO_NUMBER.get(match.toLowerCase());
        if (value) targetSet.add(value);
        return match;
    });
}

function addKoreanNumberWordClaims(targetSet, text = '') {
    const value = String(text || '');
    const patterns = [
        [/없(?:었|다|음)|제로|영\s*(?:명|건|개|원|달러|%)/g, '0'],
        [/하루|최초|첫\s*(?:번째|째|분|차|단계|라운드)|제\s*1/g, '1'],
        [/이틀|둘째|두\s*(?:번째|차|단계|라운드)|제\s*2/g, '2'],
        [/사흘|셋째|세\s*(?:번째|차|단계|라운드)|제\s*3/g, '3'],
        [/나흘|넷째|네\s*(?:번째|차|단계|라운드)|제\s*4/g, '4'],
    ];
    for (const [re, normalized] of patterns) {
        if (re.test(value)) targetSet.add(normalized);
        re.lastIndex = 0;
    }
    if (/상반기|전반기/.test(value)) targetSet.add('1');
    if (/하반기|후반기/.test(value)) targetSet.add('2');
    String(value).replace(/\bH([12])\b/gi, (_match, half) => {
        targetSet.add(String(half));
        return _match;
    });
}

function roundNumericClaim(value) {
    if (Math.abs(value) >= 1000) return Math.round(value);
    return Number(value.toFixed(4));
}

function findExtraNumericClaims(originalText, translation) {
    const source = normalizeNumericClaims(originalText);
    const target = normalizeNumericClaims(translation);
    return [...target].filter(value => !source.has(value));
}

function isIgnorableMissingNumber(value, originalText, translation) {
    const source = String(originalText || '');
    const target = String(translation || '');
    const normalized = String(value);

    if (normalized === '1' && /\bone of\b/i.test(source) && /(중\s*하나|하나)/.test(target)) return true;
    if (normalized === '1' && /\bfirst\s+(?:drop|tranche|phase|round|stage)\b/i.test(source) && /(최초|첫)/.test(target)) return true;
    if (normalized === '2' && /\btwo\b/i.test(source) && /(두|둘|이틀|2)/.test(target)) return true;
    if (/^\d{1,2}$/.test(normalized) && hasDateLikeCueNearNumber(source, normalized)) return true;
    return false;
}

function hasDateLikeCueNearNumber(text, value) {
    const source = String(text || '');
    const escaped = escapeRegex(String(Number(value)));
    return new RegExp(`(?:\\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sept?|September|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\s+${escaped}\\b|\\b${escaped}\\s*-\\s*\\d{1,2}\\s*(?:May|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)?\\b|\\b(?:May|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s*-\\s*${escaped}\\b)`, 'i').test(source);
}

function isSoftExtraNumericClaim(value, originalText, translation) {
    const source = String(originalText || '');
    const target = String(translation || '');
    const normalized = String(value);
    const sourceClaims = normalizeNumericClaims(source);

    if (sourceClaims.has(normalized)) return true;
    if (/^\d{1,2}$/.test(normalized) && hasMonthNumberInTarget(target, normalized)) return true;
    if (
        normalized === '0' &&
        /\b(?:no|never|not|without|none|cannot|can't)\b/i.test(source) &&
        /(?:\uC5C6|\uC544\uB2C8|\uC54A|\uBABB|\uBD80\uC7AC|\uBD88\uAC00)/.test(target)
    ) return true;
    if (normalized === '0' && /영구|영향|운영|영국|영업|영문|영향력/.test(target)) return true;
    if (normalized === '1' && /(최초|첫|하나|한\s*(?:명|건|개|척|대|곳))/.test(target) && /\b(?:first|one)\b/i.test(source)) return true;
    if (normalized === '2' && /(둘|두\s*(?:명|건|개|척|대|곳)|이틀|2)/.test(target) && /\btwo\b/i.test(source)) return true;
    if (/^\d{1,3}$/.test(normalized) && isIndexOrNamedNumber(normalized, source, target)) return true;
    return false;
}

function hasMonthNumberInTarget(text, value) {
    const month = Number(value);
    if (!Number.isInteger(month) || month < 1 || month > 12) return false;
    return new RegExp(`${month}\\s*월`).test(String(text || ''));
}

function isIndexOrNamedNumber(value, originalText, translation) {
    const v = escapeRegex(String(value));
    const source = String(originalText || '');
    const target = String(translation || '');
    return new RegExp(`\\b(?:NASDAQ|Nasdaq|S&P|Russell|Dow|Nikkei|STOXX|FTSE|DAX|KOSPI|KOSDAQ)\\s*${v}\\b`, 'i').test(source) ||
        new RegExp(`(?:나스닥|S&P|러셀|다우|닛케이|스톡스|코스피|코스닥)\\s*${v}`).test(target);
}

function getLengthOutlierPenalty(originalText, translation, ratio) {
    const source = String(originalText || '');
    const target = String(translation || '');
    const sourceLen = source.length;
    const targetHangul = (target.match(/[\uAC00-\uD7A3]/g) || []).length;

    if (targetHangul >= 12 && sourceLen <= 100 && ratio >= 0.32) return null;
    if (targetHangul >= 20 && sourceLen <= 180 && ratio >= 0.35) return null;
    if (ratio < 0.25) return { amount: 14, severity: 'major', direction: 'shrink' };
    if (ratio < 0.35) return { amount: 8, severity: 'moderate', direction: 'shrink' };
    if (ratio < 0.45) return { amount: 5, severity: 'minor', direction: 'shrink' };
    if (ratio > 3.0) return { amount: 14, severity: 'major', direction: 'bloat' };
    if (ratio > 2.3) return { amount: 8, severity: 'moderate', direction: 'bloat' };
    if (ratio > 1.8) return { amount: 5, severity: 'minor', direction: 'bloat' };
    return null;
}

const MOVEMENT_RULES = [
    {
        code: 'beat',
        source: /\b(?:beat|beats|beating|topped|tops|above|exceed(?:s|ed)?|better than expected)\b/i,
        expected: /(상회|웃돌|넘|초과|예상보다\s*(?:좋|높)|호조|beat|above|exceed)/i,
        opposite: /(하회|밑돌|못 미|부진|miss|below)/i,
    },
    {
        code: 'miss',
        source: /\b(?:miss|misses|missed|below|short of|worse than expected)\b/i,
        expected: /(하회|밑돌|못 미|부진|예상보다\s*(?:낮|나쁘)|miss|below)/i,
        opposite: /(상회|웃돌|초과|호조|beat|above|exceed)/i,
    },
    {
        code: 'up',
        source: /\b(?:surge|surges|jump|jumps|rise|rises|rose|rally|rallies|gain|gains|advance|advances|climb|climbs|hike|hikes|raise|raises|increase|increases|boost|boosts|expand|expands|grow|grows)\b/i,
        expected: /(상승|급등|오르|올랐|증가|인상|확대|개선|강세|강화|반등|랠리|surge|rise|gain|hike|increase|boost)/i,
        opposite: /(하락|급락|내렸|감소|인하|둔화|약세|축소|부진|drop|fall|cut|miss)/i,
    },
    {
        code: 'down',
        source: /\b(?:drop|drops|fall|falls|fell|decline|declines|slump|slumps|tumble|tumbles|slide|slides|slip|slips|slipped|cut|cuts|lower|lowers|decrease|decreases|slow|slows|weaken|weakens|contract|contracts)\b/i,
        expected: /(하락|급락|내렸|내리|낮|떨어|감소|줄|삭감|인하|둔화|약세|축소|부진|위축|drop|fall|cut|decrease|slow|weaken)/i,
        opposite: /(상승|급등|오르|증가|인상|확대|개선|강세|surge|rise|gain|hike|beat)/i,
    },
];
const MOVEMENT_IGNORE_PATTERNS = [
    /\bcut(?:s|ting)?\s+(?:a\s+)?(?:deal|agreement|pact|accord)\b/i,
    /\brais(?:e|es|ed|ing)\s+(?:funds?|capital|money|financing|debt|cash)\b/i,
    /\brais(?:e|es|ed|ing)\s+[\$€£¥]?\d[\d,\.]*\s*(?:trillion|billion|million|thousand|bn|bln|mn|[kmbt])?\s+in\s+(?:(?:new|additional|fresh)\s+)?(?:funding|financing|capital|debt|cash)\b/i,
    /\brais(?:e|es|ed|ing)\s+(?:concerns?|questions?|issues?|objections?)\b/i,
    /\bgain(?:s|ed|ing)?\s+(?:approval|access|support|control|permission|clearance|license|licence)\b/i,
    /\badvanc(?:e|es|ed|ing)\s+(?:talks|negotiations|bill|proposal|plan)\b/i,
    /\b(?:expand|boost|strengthen|deepen)(?:s|ed|ing)?\s+(?:relations?|ties|cooperation|collaboration|friendship|partnership)\b/i,
    /\b(?:weaken|strengthen)(?:s|ed|ing)?\s+(?:my|his|her|their|our|its)?\s*(?:resolve|commitment|stance|position)\b/i,
    /\breviving?\s+(?:operations?|production|activity|plant|facility)\b/i,
    /\b(?:first|second|third|latest)\s+drop\s+of\b/i,
];

const CLEAN_MOVEMENT_RULES = [
    {
        code: 'beat',
        source: /\b(?:beat|beats|beating|topped|tops|above|exceed(?:s|ed)?|better than expected)\b/i,
        expected: /(상회|웃돌|초과|예상보다\s*(?:좋|높)|beat|above|exceed)/i,
        opposite: /(하회|밑돌|못\s*미|부진|miss|below)/i,
    },
    {
        code: 'miss',
        source: /\b(?:miss|misses|missed|below|short of|worse than expected)\b/i,
        expected: /(하회|밑돌|못\s*미|부진|예상보다\s*(?:나쁘|낮)|miss|below)/i,
        opposite: /(상회|웃돌|초과|예상보다\s*(?:좋|높)|beat|above|exceed)/i,
    },
    {
        code: 'up',
        source: /\b(?:surge|surges|jump|jumps|rise|rises|rose|rally|rallies|gain|gains|advance|advances|climb|climbs|hike|hikes|raise|raises|increase|increases|boost|boosts|expand|expands|grow|grows)\b/i,
        expected: /(상승|급등|오르|올라|증가|인상|확대|성장|개선|강세|강화|반등|랠리|surge|rise|gain|hike|increase|boost|expand|grow)/i,
        opposite: /(하락|급락|내려|감소|인하|둔화|약화|약세|축소|부진|drop|fall|cut|miss|decrease|weaken|contract)/i,
    },
    {
        code: 'down',
        source: /\b(?:drop|drops|fall|falls|fell|decline|declines|slump|slumps|tumble|tumbles|slide|slides|slip|slips|slipped|cut|cuts|lower|lowers|decrease|decreases|slow|slows|weaken|weakens|contract|contracts)\b/i,
        expected: /(하락|급락|내려|내리|떨어|감소|줄|감축|인하|둔화|약화|약세|축소|부진|해고|감원|cut|drop|fall|decrease|slow|weaken|contract)/i,
        opposite: /(상승|급등|오르|올라|증가|인상|확대|성장|개선|강세|강화|surge|rise|gain|hike|beat|increase|boost)/i,
    },
];

function stripNeutralMovementPhrases(text = '') {
    return String(text || '')
        .replace(/\b(?:job|jobs|workforce|staff|headcount)\s+cuts?\b/gi, ' ')
        .replace(/\bcuts?\s+(?:jobs|workforce|staff|headcount)\b/gi, ' ')
        .replace(/\ball\s+job\s+cuts?\b/gi, ' ')
        .replace(/\bfirst\s+drop\s+of\b/gi, ' ')
        .replace(/\bdrop\s+(?:of\s+)?(?:files?|documents?|records?)\b/gi, ' ')
        .replace(/\blayoffs?\b/gi, ' ');
}

const MOVEMENT_TARGET_FALLBACKS = {
    beat: /(\uC0C1\uD68C|\uC6C3\uB3CC|\uCD08\uACFC|\uC608\uC0C1\uBCF4\uB2E4\s*(?:\uC88B|\uB192)|beat|above|exceed)/i,
    miss: /(\uD558\uD68C|\uBC11\uB3CC|\uBABB\s*\uBBF8|\uBD80\uC9C4|\uC608\uC0C1\uBCF4\uB2E4\s*(?:\uB098\uBE60|\uB0AE)|miss|below)/i,
    up: /(\uC0C1\uC2B9|\uC0C1\uD5A5|\uAE09\uB4F1|\uC624\uB974|\uC624\uB97C|\uC62C\uB77C|\uC62C\uB790|\uC624\uB978|\uB192|\uB298|\uC99D\uAC00|\uC778\uC0C1|\uD655\uB300|\uC131\uC7A5|\uAC15\uD654|\uBC18\uB4F1|\uB7A0\uB9AC|surge|rise|gain|hike|increase|boost|expand|grow)/i,
    down: /(\uD558\uB77D|\uD558\uD5A5|\uAE09\uB77D|\uB0B4\uB824|\uB0B4\uB9AC|\uB0AE|\uB5A8\uC5B4|\uAC10\uC18C|\uC904|\uAC10\uCD95|\uC778\uD558|\uB454\uD654|\uC57D\uD654|\uC57D\uC138|\uCD95\uC18C|\uBD80\uC9C4|\uD574\uACE0|\uAC10\uC6D0|cut|drop|fall|decrease|slow|weaken|contract)/i,
};

const MOVEMENT_OPPOSITE_FALLBACKS = {
    beat: MOVEMENT_TARGET_FALLBACKS.miss,
    miss: MOVEMENT_TARGET_FALLBACKS.beat,
    up: MOVEMENT_TARGET_FALLBACKS.down,
    down: MOVEMENT_TARGET_FALLBACKS.up,
};

function movementExpected(rule, translation) {
    return rule.expected.test(translation) || MOVEMENT_TARGET_FALLBACKS[rule.code]?.test(translation);
}

function movementOpposite(rule, translation) {
    return rule.opposite.test(translation) || MOVEMENT_OPPOSITE_FALLBACKS[rule.code]?.test(translation);
}

function hasOppositeDirectionInSource(sourceDirections, code) {
    if (code === 'up') return sourceDirections.has('down');
    if (code === 'down') return sourceDirections.has('up');
    if (code === 'beat') return sourceDirections.has('miss');
    if (code === 'miss') return sourceDirections.has('beat');
    return false;
}

function hasBeatMissMarketContext(text = '') {
    return /\b(?:expect(?:ed|s|ations?)?|est(?:\.|imate|imates)?|forecast|consensus|EPS|revenue|sales|earnings|profit|guidance|target|results?)\b/i.test(text);
}

function hasMovementValidationContext(text = '') {
    return /\d|%|\$|\b(?:stock|stocks|shares?|market|markets|index|indexes|indices|nasdaq|dow|s&p|russell|nikkei|kospi|kosdaq|yield|yields|rate|rates|inflation|prices?|oil|gold|crypto|bitcoin|sales|revenue|earnings|eps|profit|income|production|consumption|exports?|imports?|trade|gdp|cpi|ppi|pmi|sentiment|jobs?|payrolls?|unemployment|layoffs?|spending|investment|demand|supply)\b/i.test(text);
}

function detectMovementMismatch(originalText, translation) {
    if (MOVEMENT_IGNORE_PATTERNS.some((re) => re.test(originalText))) return null;
    const movementSourceText = stripNeutralMovementPhrases(originalText);
    if (!hasMovementValidationContext(movementSourceText)) return null;
    const sourceDirections = new Set();
    for (const rule of CLEAN_MOVEMENT_RULES) {
        if ((rule.code === 'beat' || rule.code === 'miss') && !hasBeatMissMarketContext(movementSourceText)) continue;
        if (rule.source.test(movementSourceText)) sourceDirections.add(rule.code);
    }
    for (const rule of CLEAN_MOVEMENT_RULES) {
        if ((rule.code === 'beat' || rule.code === 'miss') && !hasBeatMissMarketContext(movementSourceText)) continue;
        if (!rule.source.test(movementSourceText)) continue;
        const hasExpected = movementExpected(rule, translation);
        const hasOpposite = movementOpposite(rule, translation) && !hasOppositeDirectionInSource(sourceDirections, rule.code);
        if (!hasExpected || hasOpposite) return { movement: rule.code, hasExpected, hasOpposite };
    }
    return null;
}

const UNCERTAINTY_SOURCE_RE = /\b(?:expected?|expects?|forecast|forecasted|estimated?|likely|may|might|could|would|considering|weighing|proposed?|proposal|planned?|plans?|aims?|seeks?|set to|poised to|reportedly|said to)\b/i;
const UNCERTAINTY_TARGET_RE = /(예상|전망|추정|가능성|가능|할 수|할 것으로|것으로 보|것으로 예상|고려|검토|제안|계획|예정|목표|모색|보도|전해졌|알려졌)/;

const CLEAN_UNCERTAINTY_TARGET_RE = /(예상|전망|추정|가능성|할\s*수|될\s*수|것으로\s*(?:예상|전망|보임)|고려|검토|제안|계획|예정|목표|모색|보도|알려졌|전해졌)/;

function detectUncertaintyDropped(originalText, translation) {
    if (!hasUncertaintyCue(originalText)) return null;
    if (hasKoreanUncertaintyCue(translation)) return null;
    if (CLEAN_UNCERTAINTY_TARGET_RE.test(translation)) return null;
    return { sourceUncertainty: true };
}

function hasKoreanUncertaintyCue(text = '') {
    return /(\uC608\uC0C1|\uC804\uB9DD|\uCD94\uC815|\uAC00\uB2A5\uC131|\uD560\s*\uC218|\uB420\s*\uC218|\uC774\uC5B4\uC9C8\s*\uC218|\uAC83\uC73C\uB85C\s*(?:\uC608\uC0C1|\uC804\uB9DD|\uBCF4\uC784)|\uACE0\uB824|\uAC80\uD1A0|\uC81C\uC548|\uACC4\uD68D|\uC608\uC815|\uBAA9\uD45C|\uBAA8\uC0C9|\uBCF4\uB3C4|\uC54C\uB824\uC84C|\uC804\uD574\uC84C)/.test(String(text || ''));
}

function hasUncertaintyCue(text = '') {
    const value = String(text || '');
    if (/\bwould\s+be\s+wrong\s+to\s+think\b/i.test(value)) return false;
    if (/\bmay\b/.test(value) && !/\bMay\b/.test(value)) return true;
    const withoutMonthMay = value.replace(/\bMay\b/g, ' ');
    return /\b(?:expected?|expects?|forecast|forecasted|estimated?|likely|might|could|would|considering|weighing|proposed?|proposal|planned?|plans?|aims?|seeks?|set to|poised to|reportedly|said to)\b/i.test(withoutMonthMay);
}

const FINANCIAL_TERM_RULES = [
    { term: 'Fed', source: /\bFed(?:eral Reserve)?\b/i, required: /(연준|Fed|Federal Reserve)/i },
    { term: 'FOMC', source: /\bFOMC\b/i, required: /(FOMC|연방공개시장위원회)/i },
    { term: 'ECB', source: /\bECB\b|European Central Bank/i, required: /(ECB|유럽중앙은행)/i },
    { term: 'BOJ', source: /\bBOJ\b|Bank of Japan/i, required: /(BOJ|일본은행)/i },
    { term: 'BOE', source: /\bBOE\b|Bank of England/i, required: /(BOE|영란은행|잉글랜드은행)/i },
    { term: 'SEC', source: /\bSEC\b|Securities and Exchange Commission/i, required: /(SEC|증권거래위원회)/i },
    { term: 'Treasury Secretary', source: /\b(?:U\.?S\.?\s*)?Treasury\s+Secretary\b/i, required: /(재무장관|재무부\s*장관|Treasury Secretary)/i, forbidden: /국채\s*장관/i },
    { term: 'Treasury', source: /\b(?:U\.?S\.?\s*)?Treasur(?:y|ies)\b/i, required: /(국채|재무부|재무장관|Treasur)/i },
    { term: 'yield', source: /\byields?\b/i, required: /(수익률|금리|yield)/i, forbidden: /(양보|산출)/ },
    { term: 'short', source: /\b(?:short\s+(?:selling|interest|position|positions|seller|sellers|squeeze|stock|stocks|shares?)|shorted\s+(?:stock|stocks|shares?)|shorting\s+(?:stock|stocks|shares?)|shorts\s+(?:stock|stocks|shares?))\b/i, required: /(공매도|숏|short)/i, forbidden: /(짧은|짧게)/ },
    { term: 'long position', source: /\b(?:long\s+(?:position|positions|stock|stocks|shares?)|longs\s+(?:stock|stocks|shares?)?)\b/i, required: /(롱|매수\s*포지션|long)/i, forbidden: /(긴|길게)/ },
    { term: 'put option', source: /\b(?:put\s+(?:option|options|volume|spread|spreads|contract|contracts)|put\s+options?)\b/i, required: /(풋|put|매도\s*옵션)/i, forbidden: /(놓|두|넣|제기)/ },
    { term: 'call option', source: /\b(?:(?:call|covered\s+call|covered\s+calls)\s+(?:option|options|volume|spread|spreads|contract|contracts)|covered\s+calls?)\b/i, required: /(콜|call|매수\s*옵션|커버드\s*콜)/i, forbidden: /(전화|부르|호출)/ },
    { term: 'cover shorts', source: /\b(?:cover(?:s|ed|ing)?\s+shorts?|short\s+cover(?:ing|s|ed)?)\b/i, required: /(숏\s*커버|공매도\s*청산|환매수|cover)/i, forbidden: /(덮|보도|취재)/ },
    { term: 'spread', source: /\b(?:yield|credit|bond|option|swap|cds)\s+spreads?\b|\bspreads?\s+(?:widen|tighten|narrow|over)\b/i, required: /(스프레드|금리차|가산금리|spread)/i, forbidden: /(확산|퍼지)/ },
    { term: 'basis point', source: /\b(?:basis points?|bps?|bp)\b/i, required: /(bp|bps|베이시스\s*포인트|bp\s*포인트)/i },
    { term: 'margin', source: /\b(?:gross|operating|profit|ebitda|net)\s+margin\b|\bmargin\s+(?:expands?|contracts?|rises?|falls?|beats?|misses?)\b/i, required: /(마진|이익률|margin)/i, forbidden: /(여백|가장자리)/ },
    { term: 'default', source: /\b(?:(?:default|defaults|defaulted|defaulting)\b.*\b(?:debt|bond|loan|credit|sovereign|payment|coupon)\b|(?:debt|bond|loan|credit|sovereign|payment|coupon)\b.*\b(?:default|defaults|defaulted|defaulting))\b/i, required: /(디폴트|채무불이행|부도|default)/i, forbidden: /(기본값|기본)/ },
    { term: 'note', source: /\b(?:Treasury|senior|convertible|secured|unsecured)\s+notes?\b|\b\d+\s*-?\s*year\s+notes?\b/i, required: /(채권|국채|노트|note)/i, forbidden: /(메모|쪽지)/ },
    { term: 'bill', source: /\b(?:T-?bill|Treasury\s+bills?|bill\s+auction)\b/i, required: /(단기국채|T-bill|국채|bill)/i, forbidden: /(청구서|계산서)/ },
    { term: 'stake', source: /\b(?:(?:stake|stakes)\b.*\b(?:shares?|equity|company|firm|percent|%)\b|(?:shares?|equity|company|firm|percent|%)\b.*\b(?:stake|stakes))\b/i, required: /(지분|stake)/i, forbidden: /(말뚝|내기)/ },
    { term: 'float', source: /\b(?:free\s+float|public\s+float|float\s+shares?)\b/i, required: /(유통주식|유동주식|float)/i, forbidden: /(떠다니|부유)/ },
    { term: 'hawkish', source: /\bhawkish\b/i, required: /(매파|hawkish)/i, forbidden: /(매 같은|송골매)/ },
    { term: 'dovish', source: /\bdovish\b/i, required: /(비둘기파|dovish)/i, forbidden: /(비둘기)/ },
    { term: 'easing', source: /\b(?:monetary\s+)?easing\b|\beases?\s+(?:policy|rates?|conditions)\b/i, required: /(완화|easing)/i, forbidden: /(쉬운|쉽게)/ },
    { term: 'tightening', source: /\b(?:monetary\s+)?tightening\b|\btightens?\s+(?:policy|conditions)\b/i, required: /(긴축|tightening)/i, forbidden: /(조이는|꽉)/ },
    { term: 'premium', source: /\b(?:risk|term|option|takeover|acquisition)\s+premium\b|\bpremium\s+(?:to|over)\b/i, required: /(프리미엄|premium)/i, forbidden: /(고급|프리미엄급)/ },
    { term: 'discount', source: /\b(?:trades?|trading|priced?)\s+at\s+a\s+discount\b|\bdiscount\s+to\b/i, required: /(할인|discount)/i },
    { term: 'multiple', source: /\b(?:earnings|valuation|sales|revenue|ebitda)\s+multiple\b|\bmultiple\s+(?:expansion|contraction)\b/i, required: /(멀티플|배수|multiple)/i, forbidden: /(여러|다중)/ },
    { term: 'drawdown', source: /\bdrawdown\b/i, required: /(낙폭|하락폭|드로다운|drawdown)/i },
    { term: 'buyback', source: /\b(?:buyback|share repurchase|stock repurchase)\b/i, required: /(자사주\s*매입|바이백|buyback)/i },
    { term: 'offering', source: /\b(?:secondary|public|equity|stock|share)\s+offering\b|\boffering\s+(?:of\s+)?shares?\b/i, required: /(공모|주식\s*발행|오퍼링|offering)/i, forbidden: /(제공|제안)/ },
    { term: 'filing', source: /\b(?:SEC\s+)?filing\b|\bfiles?\s+(?:with\s+)?SEC\b/i, required: /(공시|신고서|제출|filing)/i, forbidden: /(파일|정리)/ },
    { term: 'settlement', source: /\b(?:(?:settlement|settles?|settled)\b.*\b(?:lawsuit|case|fine|violation|probe|privacy|antitrust|sec|cftc|doj)\b|(?:lawsuit|case|fine|violation|probe|privacy|antitrust|sec|cftc|doj)\b.*\b(?:settlement|settles?|settled))\b/i, required: /(합의|settlement)/i, forbidden: /(정착|결제)/ },
    { term: 'rate cut', source: /\brate cuts?\b|\bcut rates?\b/i, required: /(금리\s*인하|인하|rate cut)/i },
    { term: 'rate hike', source: /\brate hikes?\b|\bhike rates?\b/i, required: /(금리\s*인상|인상|rate hike)/i },
    { term: 'CPI', source: /\bCPI\b|Consumer Price Index/i, required: /(CPI|소비자물가)/i },
    { term: 'PPI', source: /\bPPI\b|Producer Price Index/i, required: /(PPI|생산자물가)/i },
    { term: 'GDP', source: /\bGDP\b|Gross Domestic Product/i, required: /(GDP|국내총생산)/i },
    { term: 'EPS', source: /\bEPS\b|earnings per share/i, required: /(EPS|주당순이익)/i },
    { term: 'revenue', source: /\brev(?:enue)?\.?\b/i, required: /(매출|revenue|rev\.)/i },
    { term: 'guidance', source: /\bguidance\b/i, required: /(가이던스|전망|guidance)/i },
    { term: 'tariff', source: /\btariffs?\b/i, required: /(관세|tariff)/i },
    { term: 'sanction', source: /\bsanctions?\b/i, required: /(제재|sanction)/i },
];

const CLEAN_FINANCIAL_TERM_RULES = [
    { term: 'Fed', source: /\bFed(?:eral Reserve)?\b/i, required: /(연준|Fed|Federal Reserve|연방준비제도)/i },
    { term: 'FOMC', source: /\bFOMC\b/i, required: /(FOMC|연방공개시장위원회)/i },
    { term: 'ECB', source: /\bECB\b|European Central Bank/i, required: /(ECB|유럽중앙은행)/i },
    { term: 'BOJ', source: /\bBOJ\b|Bank of Japan/i, required: /(BOJ|일본은행)/i },
    { term: 'BOE', source: /\bBOE\b|Bank of England/i, required: /(BOE|영란은행|영국은행)/i },
    { term: 'South Korea Vice Finance Minister', source: /\bSouth Korea\s+Vice Finance Minister\b/i, required: /(한국\s*)?(재무부\s*차관|재무차관|기획재정부\s*차관|Vice Finance Minister)/i, forbidden: /밴스|Vance|부총리/i },
    { term: 'Treasury Secretary', source: /\b(?:U\.?S\.?\s*)?Treasury\s+Secretary\b/i, required: /(재무장관|재무부\s*장관|Treasury Secretary)/i, forbidden: /국채\s*장관/i },
    { term: 'Treasury', source: /\b(?:U\.?S\.?\s*)?Treasur(?:y|ies)\b/i, required: /(국채|재무부|재무장관|Treasur)/i },
    { term: 'Non-US Treasury bonds', source: /\b(?:South Korea|Korea'?s|Japan|Japan'?s)\b[\s\S]{0,140}\bTreasury\s+bonds?\b|\bTreasury\s+bonds?\b[\s\S]{0,140}\b(?:South Korea|Korea'?s|Japan|Japan'?s)\b/i, required: /(국채|Treasury bond)/i, forbidden: /미\s*국채|미국\s*국채/i },
    { term: 'yield', source: /\byields?\b/i, required: /(수익률|금리|yield)/i, forbidden: /(양보|산출)/ },
    { term: 'short', source: /\b(?:short\s+(?:selling|interest|position|positions|seller|sellers|squeeze|stock|stocks|shares?)|shorted\s+(?:stock|stocks|shares?)|shorting\s+(?:stock|stocks|shares?)|shorts\s+(?:stock|stocks|shares?))\b/i, required: /(공매도|숏|short)/i, forbidden: /(짧은|짧게)/ },
    { term: 'long position', source: /\b(?:long\s+(?:position|positions|stock|stocks|shares?)|longs\s+(?:stock|stocks|shares?)?)\b/i, required: /(롱|매수\s*포지션|long)/i, forbidden: /(긴|길게)/ },
    { term: 'put option', source: /\b(?:put\s+(?:option|options|volume|spread|spreads|contract|contracts)|put\s+options?)\b/i, required: /(풋|put|매도\s*옵션)/i, forbidden: /(두다|놓다|넣다)/ },
    { term: 'call option', source: /\b(?:(?:call|covered\s+call|covered\s+calls)\s+(?:option|options|volume|spread|spreads|contract|contracts)|covered\s+calls?)\b/i, required: /(콜|call|매수\s*옵션|커버드\s*콜)/i, forbidden: /(전화|부르|호출)/ },
    { term: 'spread', source: /\b(?:yield|credit|bond|option|swap|cds)\s+spreads?\b|\bspreads?\s+(?:widen|tighten|narrow|over)\b/i, required: /(스프레드|금리차|가산금리|spread)/i, forbidden: /(확산|퍼지)/ },
    { term: 'basis point', source: /\b(?:basis points?|bps?|bp)\b/i, required: /(bp|bps|베이시스\s*포인트|bp\s*포인트)/i },
    { term: 'margin', source: /\b(?:gross|operating|profit|ebitda|net)\s+margin\b|\bmargin\s+(?:expands?|contracts?|rises?|falls?|beats?|misses?)\b/i, required: /(마진|이익률|margin)/i, forbidden: /(여백|가장자리)/ },
    { term: 'default', source: /\b(?:(?:default|defaults|defaulted|defaulting)\b.*\b(?:debt|bond|loan|credit|sovereign|payment|coupon)\b|(?:debt|bond|loan|credit|sovereign|payment|coupon)\b.*\b(?:default|defaults|defaulted|defaulting))\b/i, required: /(디폴트|채무불이행|부도|default)/i, forbidden: /(기본값|기본)/ },
    { term: 'rate cut', source: /\brate cuts?\b|\bcut rates?\b/i, required: /(금리\s*인하|인하|rate cut)/i },
    { term: 'rate hike', source: /\brate hikes?\b|\bhike rates?\b/i, required: /(금리\s*인상|인상|rate hike)/i },
    { term: 'CPI', source: /\bCPI\b|Consumer Price Index/i, required: /(CPI|소비자물가)/i },
    { term: 'PPI', source: /\bPPI\b|Producer Price Index/i, required: /(PPI|생산자물가)/i },
    { term: 'GDP', source: /\bGDP\b|Gross Domestic Product/i, required: /(GDP|국내총생산)/i },
    { term: 'EPS', source: /\bEPS\b|earnings per share/i, required: /(EPS|주당순이익)/i },
    { term: 'revenue', source: /\brev(?:enue)?\.?\b/i, required: /(매출|revenue|rev\.)/i },
    { term: 'guidance', source: /\bguidance\b/i, required: /(가이던스|전망|guidance)/i },
    { term: 'tariff', source: /\btariffs?\b/i, required: /(관세|tariff)/i },
    { term: 'sanction', source: /\bsanctions?\b/i, required: /(제재|sanction)/i },
];

function detectFinancialTermIssues(originalText, translation) {
    const missing = [];
    const hard = [];
    for (const rule of CLEAN_FINANCIAL_TERM_RULES) {
        if (!rule.source.test(originalText)) continue;
        if (rule.forbidden && rule.forbidden.test(translation)) hard.push(rule.term);
        if (!financialTermSatisfied(rule, translation)) missing.push(rule.term);
    }
    return { missing, hard };
}

function financialTermSatisfied(rule, translation) {
    if (rule.required.test(translation)) return true;
    const value = String(translation || '');
    if (rule.term === 'Fed' && /(\uC5F0\uC900|\uC5F0\uC740|Fed|Federal Reserve)/i.test(value)) return true;
    if (rule.term === 'South Korea Vice Finance Minister' && /(\uC7AC\uBB34\uBD80\s*\uCC28\uAD00|\uC7AC\uBB34\uCC28\uAD00|\uAE30\uD68D\uC7AC\uC815\uBD80\s*\uCC28\uAD00|Vice Finance Minister)/i.test(value)) return true;
    if (rule.term === 'Treasury Secretary' && /(\uC7AC\uBB34\uC7A5\uAD00|\uC7AC\uBB34\uBD80\s*\uC7A5\uAD00|Treasury Secretary)/i.test(value)) return true;
    if (rule.term === 'Treasury' && /(\uAD6D\uCC44|\uC7AC\uBB34\uBD80|Treasur)/i.test(value)) return true;
    if (rule.term === 'yield' && /(\uC218\uC775\uB960|\uAE08\uB9AC|yield)/i.test(value)) return true;
    if (rule.term === 'rate cut' && /(\uAE08\uB9AC\s*\uC778\uD558|\uC778\uD558|rate cut)/i.test(value)) return true;
    if (rule.term === 'rate hike' && /(\uAE08\uB9AC\s*\uC778\uC0C1|\uC778\uC0C1|rate hike)/i.test(value)) return true;
    return false;
}

function countSentencePeriods(text = '') {
    const value = String(text || '');
    let count = 0;
    for (let i = 0; i < value.length; i++) {
        if (value[i] !== '.') continue;
        const prev = value[i - 1] || '';
        const next = value[i + 1] || '';
        if (/\d/.test(prev) && /\d/.test(next)) continue;
        count++;
    }
    return count;
}

function extractDates(text = '') {
    const dates = new Set();
    const value = String(text || '');

    value.replace(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, (_match, year, month, day) => {
        dates.add(normalizeDateKey(year, month, day));
        return _match;
    });
    value.replace(/(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g, (_match, year, month, day) => {
        dates.add(normalizeDateKey(year, month, day));
        return _match;
    });
    value.replace(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sept?|September|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),\s+(\d{4})\b/gi, (_match, monthName, day, year) => {
        const month = MONTH_NAME_TO_NUMBER.get(monthName.toLowerCase());
        if (month) dates.add(normalizeDateKey(year, month, day));
        return _match;
    });

    return [...dates];
}

function normalizeDateKey(year, month, day) {
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const TICKER_EXCLUDE_WORDS = new Set([
    'THE', 'FOR', 'AND', 'BUT', 'NOT', 'ARE', 'WAS', 'HAS', 'HAD',
    'BEEN', 'WITH', 'FROM', 'THAT', 'THIS', 'WILL', 'SAYS', 'SAID', 'MAY', 'NEW',
    'ITS', 'ALL', 'OUT', 'NOW', 'CAN', 'GET', 'GOT', 'SET', 'LET', 'PUT', 'RAN',
    'TOP', 'LOW', 'HIGH', 'JUST', 'OVER', 'INTO', 'ALSO', 'MORE', 'MOST', 'THAN',
    'PER', 'OUR', 'OFF', 'WHO', 'HOW', 'TWO', 'BIG', 'OLD', 'OWN', 'WAR', 'END',
    'SPOT', 'GOLD', 'OZ', 'UP', 'AS', 'AT', 'BY', 'IF', 'IN', 'IS', 'IT', 'NO',
    'OF', 'ON', 'OR', 'SO', 'TO', 'US', 'WE', 'DO', 'AN', 'BE', 'GO', 'HE', 'ME',
    'MY', 'OK', 'VS', 'GDP', 'CPI', 'PPI', 'PMI', 'PCE', 'NFP', 'YOY', 'MOM', 'QOQ',
    'CEO', 'CFO', 'COO', 'IPO', 'ETF', 'USD', 'EUR', 'JPY', 'GBP', 'CNY', 'KRW',
    'FED', 'ECB', 'BOJ', 'BOK', 'IMF', 'SEC', 'FOMC', 'NATO', 'OPEC', 'AI',
]);
const TICKER_PATTERNS = [
    /\$([A-Z]{1,6})\b/g,
    /\(([A-Z]{1,6})\)/g,
    /\b(?:NASDAQ|NYSE|AMEX|NYSEARCA|TSX|LSE|HKEX|ASX|KRX|KOSPI|KOSDAQ)\s*:\s*([A-Z]{1,6})\b/g,
];

function extractTickers(text = '') {
    const tickers = new Set();
    for (const regex of TICKER_PATTERNS) {
        regex.lastIndex = 0;
        let match;
        while ((match = regex.exec(text)) !== null) {
            const t = match[1];
            if (!TICKER_EXCLUDE_WORDS.has(t)) tickers.add(t);
        }
    }
    return [...tickers];
}

const TICKER_COMPANY_ALIASES = {
    AAPL: ['Apple', '애플'],
    INTC: ['Intel', '인텔'],
    MRNA: ['Moderna', '모더나'],
    AVGO: ['Broadcom', '브로드컴'],
    TSLA: ['Tesla', '테슬라'],
    NVDA: ['Nvidia', 'NVIDIA', '엔비디아'],
    MSFT: ['Microsoft', '마이크로소프트'],
    GOOGL: ['Google', 'Alphabet', '구글', '알파벳'],
    GOOG: ['Google', 'Alphabet', '구글', '알파벳'],
    AMZN: ['Amazon', '아마존'],
    META: ['Meta', '메타'],
};

function isTickerRepresentedByCompanyName(ticker, originalText = '', translation = '') {
    const aliases = TICKER_COMPANY_ALIASES[ticker];
    if (!aliases) return false;
    const source = String(originalText || '');
    const target = String(translation || '');
    return aliases.some((alias) => source.toLowerCase().includes(alias.toLowerCase())) &&
        aliases.some((alias) => target.toLowerCase().includes(alias.toLowerCase()));
}

function hasTickerInText(text = '', ticker = '') {
    if (!ticker) return false;
    return new RegExp(`(?:^|[^A-Z0-9])${escapeRegex(ticker)}(?:$|[^A-Z0-9])`).test(String(text || ''));
}

function escapeRegex(value = '') {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getKstDateString() {
    return new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Seoul',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date());
}

module.exports = {
    runDailyTranslationQualityAudit,
    evaluateRules,
    computeTotalScore,
};
