const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const { Api } = require('telegram/tl');
const { CustomFile } = require('telegram/client/uploads');
const { ConnectionTCPObfuscated } = require('telegram/network/connection');
const { getSharedLlamaService, initSharedLlamaService, getEvaluatorLlamaService } = require('../services/llamaService');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { saveTelegramMessage, updateTelegramMessageTranslationByMessage, queryFromDatabase } = require('../services/databaseService.js');
const { buildRagContext, fetchSimilarTranslations } = require('../services/ragService.js');
const { evaluateRules } = require('../services/translationQualityService.js');

const _FINANCIAL_GLOSSARY_RAW = {
 'S&P 500': 'S&P 500', 'Dow Jones': '다우존스', 'Nasdaq': '나스닥',
 'KOSPI': '코스피', 'KOSDAQ': '코스닥', 'Nikkei': '닛케이',
 'FTSE': 'FTSE', 'DAX': 'DAX', 'Hang Seng': '항셍',
 'VIX': 'VIX', 'Russell 2000': '러셀 2000',
 'South Korea Vice Finance Minister': '한국 재무부 차관',
 'Vice Finance Minister': '재무차관',
 'U.S. Treasury Secretary': '미국 재무장관',
 'US Treasury Secretary': '미국 재무장관',
 'Treasury Secretary': '재무장관',
 'Treasury Department': '재무부',
 'U.S. Treasury bonds': '미 국채',
 'US Treasury bonds': '미 국채',
 'U.S. Treasury notes': '미 국채',
 'US Treasury notes': '미 국채',
 'U.S. Treasury bills': '미 단기국채',
 'US Treasury bills': '미 단기국채',
 'U.S. Treasury': '미 재무부',
 'US Treasury': '미 재무부',
 'Treasury yields': '미 국채 수익률',
 'Treasury yield': '미 국채 수익률',
 'Treasury bonds': '국채',
 'Treasury notes': '국채',
 'Treasury bills': '단기국채',
 'Treasury': '미 재무부', 'bond': '채권', 'yield': '수익률',
 'crude oil': '원유', 'WTI': 'WTI', 'Brent': '브렌트',
 'spot gold': '현물 금', 'spot silver': '현물 은',
 'futures': '선물', 'options': '옵션',
 'dollar': '달러', 'euro': '유로', 'yen': '엔',
 'yuan': '위안', 'won': '원', 'pound': '파운드',
 'DXY': '달러 인덱스', 'forex': '외환',
 'CPI': '소비자물가지수(CPI)', 'PPI': '생산자물가지수(PPI)',
 'GDP': '국내총생산(GDP)', 'NFP': '비농업 고용(NFP)',
 'PMI': 'PMI', 'PCE': 'PCE',
 'unemployment': '실업률', 'inflation': '인플레이션',
 'interest rate': '금리', 'rate cut': '금리 인하', 'rate hike': '금리 인상',
 'Fed': '연준', 'Federal Reserve': '연방준비제도',
 'ECB': '유럽중앙은행(ECB)', 'BOJ': '일본은행(BOJ)', 'BOK': '한국은행',
 'FOMC': 'FOMC', 'SEC': 'SEC', 'IMF': 'IMF',
 'hawkish': '매파적', 'dovish': '비둘기파적',
 'rally': '랠리', 'selloff': '매도세', 'sell-off': '매도세',
 'bullish': '강세', 'bearish': '약세',
 'correction': '조정', 'rebound': '반등',
 'short squeeze': '숏스퀴즈', 'margin call': '마진콜',
 'volatility': '변동성', 'liquidity': '유동성',
 'earnings': '실적', 'revenue': '매출', 'EPS': 'EPS',
 'market cap': '시가총액', 'IPO': 'IPO', 'M&A': 'M&A',
 'buyback': '자사주 매입', 'dividend': '배당',
 'Bitcoin': '비트코인', 'Ethereum': '이더리움',
 'crypto': '암호화폐', 'stablecoin': '스테이블코인',
 'altcoin': '알트코인', 'DeFi': '디파이(DeFi)',
 'tariff': '관세', 'trade war': '무역전쟁', 'sanctions': '제재',
 'embargo': '금수조치', 'duties': '관세',
};
const FINANCIAL_GLOSSARY = Object.entries(_FINANCIAL_GLOSSARY_RAW)
 .sort((a, b) => b[0].length - a[0].length)
 .map(([eng, kor]) => ({
 regex: new RegExp(`\\b${eng.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'),
 eng,
 kor,
 }));

const TRANSLATION_SYSTEM_PROMPT = `Translate SOURCE to Korean news style. Use user AUTHORITATIVE KNOWLEDGE/glossary over prior knowledge.
Output exactly 2 fields:
SUMMARY: Korean headline <=50 chars, no period
TRANSLATION: Korean translation only
Rules: translate only SOURCE; preserve all entities/names/roles/speakers/numbers/%/dates/tickers/conditions and list/line structure; translate every substantive English phrase, including headlines/fragments; if SOURCE has multiple substantive lines, TRANSLATION must translate each line in the same order; for one-line headlines, make TRANSLATION a complete Korean sentence, not a duplicate noun-phrase summary; do not omit, summarize, add, infer, sanitize, explain, duplicate, echo source, or output notes/<think>; keep common proper nouns/tickers/company/ship/place names in English when natural; translate labels but keep values (EPS, adj=조정, rev.=매출, est.=예상, oper income=영업이익); objective news uses ~했다/~이다, quotes/posts preserve tone/emphasis; modern Hangul only, no 美/日/中 shorthand unless official; ignore URLs/hashtags.`;



const PREPROCESS_REGEXES = [
 [/\|[A-Za-z]{1,5}\s*$/gm, ''],
 [/@[\w]+/g, ''],
 [/https?:\/\/[^\s]+/g, ''],
 [/(?:^|\s)[a-zA-Z0-9-]+\.[a-z]{2,}(?:\/[^\s]*)?(?=\s|$)/g, ''],
 [/\n{2,}/g, '\n'],
];
const TRANSLATION_CACHE_VERSION = 10;
const SOURCE_FOOTER_REGEXES = [
 /^\s*@[\w][\w\d_]{2,}\s*$/i,
 /^\s*\(@[\w][\w\d_]{2,}\)\s*$/i,
 /^\s*(?:via|source|출처)\s*[:：]?\s*@?[\w][\w\d_]{2,}\s*$/i,
 /^\s*(?:forwarded from|from)\s+@?[\w][\w\d_]{2,}\s*$/i,
];
const HEADLINE_STOPWORDS = new Set([
 'a', 'an', 'and', 'are', 'as', 'at', 'away', 'be', 'from', 'in', 'may',
 'of', 'on', 'or', 'the', 'to', 'us', 'u', 's', 'would', 'after', 'before',
 'weighs', 'walking', 'halt', 'halts', 'could',
]);

function _translationTokenBudget(text, mode = 'initial') {
 const len = String(text || '').length;
 if (mode === 'summaryRepair') return 128;
 if (mode === 'repair') {
 if (len > 1600) return 1024;
 if (len > 900) return 768;
 if (len > 420) return 512;
 return 256;
 }
 if (mode === 'delayed') {
 if (len > 1600) return 1024;
 if (len > 900) return 768;
 if (len > 420) return 512;
 return 256;
 }
 if (len > 1600) return 1024;
 if (len > 900) return 768;
 if (len > 420) return 512;
 return 256;
}

const FINANCIAL_METRIC_LINE_PATTERNS = [
 [/^Total segment oper(?:ating)? income\b/i, '총 부문 영업이익'],
 [/^Entertainment oper(?:ating)? income\b/i, '엔터테인먼트 영업이익'],
 [/^Experiences oper(?:ating)? income\b/i, '익스피리언스 영업이익'],
 [/^Sports oper(?:ating)? income\b/i, '스포츠 영업이익'],
 [/^Entertainment rev(?:enue)?\.?(?=\s|,|$)/i, '엔터테인먼트 매출'],
 [/^Experiences rev(?:enue)?\.?(?=\s|,|$)/i, '익스피리언스 매출'],
 [/^Sports rev(?:enue)?\.?(?=\s|,|$)/i, '스포츠 매출'],
 [/^Adj(?:usted)? EPS\b/i, '조정 EPS'],
 [/^Rev(?:enue)?\.?(?=\s|,|$)/i, '매출'],
];

function _formatFinancialMove(value) {
 const text = String(value || '').trim();
 const match = text.match(/^([+-])\s*(.+)$/);
 if (!match) return text;
 return `${match[2].trim()} ${match[1] === '+' ? '증가' : '감소'}`;
}

function _translateFinancialMetricLine(line) {
 const source = String(line || '').trim();
 if (!source || !/[0-9$%]/.test(source)) return null;

 const fyGuidance = source.match(/^Sees\s+FY\s+adj(?:usted)?\s+EPS\s+(.+?)(?:\s+incl\.\s+53rd\s+week)?$/i);
 if (fyGuidance) {
 const includes53rdWeek = /\bincl\.\s+53rd\s+week\b/i.test(source);
 return `FY 조정 EPS ${_formatFinancialMove(fyGuidance[1])} 전망${includes53rdWeek ? '(53주차 포함)' : ''}`;
 }

 for (const [pattern, label] of FINANCIAL_METRIC_LINE_PATTERNS) {
 if (!pattern.test(source)) continue;
 return source
 .replace(pattern, label)
 .replace(/\best\./gi, '예상')
 .replace(/\boper(?:ating)? income\b/gi, '영업이익')
 .replace(/\brev(?:enue)?\.?\b/gi, '매출')
 .replace(/\s*,\s*/g, ', ')
 .trim();
 }

 return null;
}

function _translateFinancialHeadlineLine(line) {
 const source = String(line || '').trim();
 if (!/\bearnings\b/i.test(source)) return null;

 const translated = source
 .replace(/\bDisney\b/gi, '디즈니')
 .replace(/\bQ([1-4])\s+(\d{4})\b/gi, (_, quarter, year) => `${year}년 ${quarter}분기`)
 .replace(/\bEarnings\b/gi, '실적')
 .replace(/\s+/g, ' ')
 .trim();

 return /[\uAC00-\uD7A3]/.test(translated) && translated !== source ? translated : null;
}

function _cleanSourceLine(line, { forDisplay = false } = {}) {
 let cleaned = String(line || '')
 .replace(/\s+/g, ' ')
 .trim();
 if (!cleaned) return '';
 if (SOURCE_FOOTER_REGEXES.some(regex => regex.test(cleaned))) return '';

 cleaned = cleaned
 .replace(/\s*\(@[\w][\w\d_]{2,}\)\s*$/gi, '')
 .replace(/\s+\|\s*[A-Za-z]{1,5}\s*$/g, '')
 .trim();

 if (!forDisplay) {
 cleaned = cleaned
 .replace(/https?:\/\/[^\s]+/gi, '')
 .replace(/(?:^|\s)@[\w][\w\d_]{2,}(?=\s|$)/gi, ' ')
 .replace(/(?:^|\s)[a-zA-Z0-9-]+\.[a-z]{2,}(?:\/[^\s]*)?(?=\s|$)/gi, ' ')
 .replace(/\s+/g, ' ')
 .trim();
 }

 return cleaned;
}

function _headlineTokens(line) {
 return new Set(String(line || '')
 .toLowerCase()
 .replace(/[^a-z0-9\s-]/g, ' ')
 .split(/\s+/)
 .map(token => token.trim())
 .filter(token => token.length >= 2 && !HEADLINE_STOPWORDS.has(token)));
}

function _headlineSimilarity(a, b) {
 const left = _headlineTokens(a);
 const right = _headlineTokens(b);
 if (left.size === 0 || right.size === 0) return 0;
 let intersection = 0;
 for (const token of left) {
 if (right.has(token)) intersection++;
 }
 return intersection / Math.min(left.size, right.size);
}

function _isHeadlineLike(line) {
 const text = String(line || '').trim();
 if (text.length < 12 || text.length > 180) return false;
 const letters = text.match(/[A-Za-z]/g) || [];
 if (letters.length < 8) return false;
 const uppercase = text.match(/[A-Z]/g) || [];
 return uppercase.length / Math.max(letters.length, 1) >= 0.7;
}

function _preferHeadlineCandidate(current, next) {
 const currentTokens = _headlineTokens(current);
 const nextTokens = _headlineTokens(next);
 const currentUnique = [...currentTokens].filter(token => !nextTokens.has(token));
 const nextUnique = [...nextTokens].filter(token => !currentTokens.has(token));
 const nextHasConcreteUpdate = nextUnique.some(token => token.length >= 4 && !/^(may|could|would|after|before)$/.test(token));
 const currentHasConcreteUpdate = currentUnique.some(token => token.length >= 4 && !/^(may|could|would|after|before)$/.test(token));

 if (nextHasConcreteUpdate && !currentHasConcreteUpdate) return next;
 if (next.length >= current.length + 8) return next;
 if (current.length >= next.length + 12) return current;
 return next;
}

function _collapseSimilarHeadlineLines(lines) {
 const result = [];
 for (const line of lines) {
 const previous = result[result.length - 1];
 if (
 previous &&
 _isHeadlineLike(previous) &&
 _isHeadlineLike(line) &&
 _headlineSimilarity(previous, line) >= 0.55
 ) {
 result[result.length - 1] = _preferHeadlineCandidate(previous, line);
 continue;
 }
 result.push(line);
 }
 return result;
}

function _prepareTelegramSourceText(text, { forDisplay = false } = {}) {
 const lines = String(text || '')
 .replace(/\r\n/g, '\n')
 .split('\n')
 .map(line => _cleanSourceLine(line, { forDisplay }))
 .filter(Boolean);

 const collapsed = _collapseSimilarHeadlineLines(lines);
 const seen = new Set();
 const unique = [];
 for (const line of collapsed) {
 const key = line.toLowerCase().replace(/\s+/g, ' ').trim();
 if (!key || seen.has(key)) continue;
 seen.add(key);
 unique.push(line);
 }

 return unique.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function _translateLegislativeHeadline(text) {
 const source = String(text || '').trim();
 const restrictMatch = source.match(/^(?:US|U\.S\.)\s+BILL\s+WOULD\s+RESTRICT\s+(.+?)[.!?]?$/i);
 if (!restrictMatch) return null;

 const rawTarget = restrictMatch[1].trim();
 let target = '';
 if (/^automakers?\s+linked\s+to\s+foreign\s+adversaries$/i.test(rawTarget)) {
 target = '외국 적대국과 연계된 자동차 제조업체';
 } else {
 target = rawTarget
 .replace(/\blinked to foreign adversaries\b/gi, '외국 적대국과 연계된')
 .replace(/\bforeign adversaries\b/gi, '외국 적대국')
 .replace(/\blinked to\b/gi, '연계된')
 .replace(/\bautomakers?\b/gi, '자동차 제조업체')
 .replace(/\s+/g, ' ')
 .trim();
 }

 if (!/[\uAC00-\uD7A3]/.test(target) || target === rawTarget) return null;
 return {
 summary: `미국 법안, ${target} 제한`,
 translation: `미국 법안은 ${target}를 제한하는 내용을 담고 있다.`,
 };
}

function _applyDeterministicHeadlineFix(originalText, summary, translatedText) {
 const legislative = _translateLegislativeHeadline(originalText);
 if (!legislative) return { summary, translatedText };
 return legislative;
}

function _countHangul(text) {
 return (String(text || '').match(/[\uAC00-\uD7A3]/g) || []).length;
}

function _countLatin(text) {
 return (String(text || '').match(/[A-Za-z]/g) || []).length;
}

function _hasMeaningfulKorean(text) {
 const hangul = _countHangul(text);
 const latin = _countLatin(text);
 if (hangul < 8) return false;
 return hangul / Math.max(hangul + latin, 1) >= 0.2;
}

function _normalizeEscapedLineBreaks(text) {
 return String(text || '')
 .replace(/\\r\\n/g, '\n')
 .replace(/\\n/g, '\n')
 .replace(/\\t/g, ' ');
}

function _normalizeNewsShorthand(text) {
 return String(text || '')
 .replace(/한국의\s*밴스\s*부총리/g, '한국 재무부 차관')
 .replace(/한국\s*밴스\s*부총리/g, '한국 재무부 차관')
 .replace(/한국\s*기획재정부\s*차관/g, '한국 재무부 차관')
 .replace(/국채\s*장관/g, '재무장관')
 .replace(/美(?=\s|[가-힣A-Za-z0-9])/g, '미국')
 .replace(/日(?=\s|[가-힣A-Za-z0-9])/g, '일본')
 .replace(/中(?=\s|[가-힣A-Za-z0-9])/g, '중국')
 .replace(/英(?=\s|[가-힣A-Za-z0-9])/g, '영국')
 .replace(/獨(?=\s|[가-힣A-Za-z0-9])/g, '독일')
 .replace(/佛(?=\s|[가-힣A-Za-z0-9])/g, '프랑스');
}

const _SUMMARY_REGEX = /SUMMARY\s*[:：]\s*(.+)/i;
const _TRANSLATION_REGEX = /TRANSLATION\s*[:：]\s*([\s\S]+?)$/i;
const _SUMMARY_ALT_REGEX = /(?:요약|제목|SUMMARY_KO)\s*[:：]\s*(.+)/i;
const _TRANSLATION_ALT_REGEX = /(?:번역|본문|TRANSLATION_KO)\s*[:：]\s*([\s\S]+?)$/i;
const _CODE_FENCE_REGEX = /```(?:\w+)?\s*([\s\S]*?)```/;
const _TRAILING_LLM_NOTE_REGEX = /(?:^|\n)\s*(?:note|notes|explanation|analysis|reasoning|참고|설명|분석|주의)\s*[:：][\s\S]*$/i;
const SUMMARY_ONLY_FAIL_CODES = new Set(['SUMMARY_TOO_LONG', 'SUMMARY_HAS_PERIOD', 'SUMMARY_NOT_GROUNDED', 'SUMMARY_MISSES_KEY_POINT']);
const TRANSLATION_CRITICAL_FAIL_CODES = new Set([
 'NUMBER_MISMATCH',
 'EXTRA_NUMBER',
 'DATE_MISMATCH',
 'ENTITY_MISMATCH',
 'FORMAT_INVALID',
 'STALE_TITLE',
 'UNTRANSLATED',
 'OMISSION_HIGH',
 'MAGNITUDE_DROPPED',
 'MOVEMENT_MISMATCH',
 'UNCERTAINTY_DROPPED',
 'FIN_TERM_MISMATCH',
 'FIN_TERM_MISTRANSLATED',
 'LENGTH_OUTLIER',
]);
const REPAIR_TRIGGER_CODES = new Set([
 'LLM_ERROR',
 'FORMAT_INVALID',
 'UNTRANSLATED',
 'OMISSION_HIGH',
 'NUMBER_MISMATCH',
 'EXTRA_NUMBER',
 'DATE_MISMATCH',
 'ENTITY_MISMATCH',
 'MAGNITUDE_DROPPED',
 'MOVEMENT_MISMATCH',
 'UNCERTAINTY_DROPPED',
 'FIN_TERM_MISMATCH',
 'FIN_TERM_MISTRANSLATED',
 'SUMMARY_NOT_GROUNDED',
 'SUMMARY_MISSES_KEY_POINT',
]);
const IMPORTANT_TRANSLATION_REPAIR_CODES = new Set([
 'LLM_ERROR',
 'NUMBER_MISMATCH',
 'EXTRA_NUMBER',
 'DATE_MISMATCH',
 'ENTITY_MISMATCH',
 'FORMAT_INVALID',
 'UNTRANSLATED',
 'OMISSION_HIGH',
 'MAGNITUDE_DROPPED',
 'MOVEMENT_MISMATCH',
 'UNCERTAINTY_DROPPED',
 'FIN_TERM_MISMATCH',
 'FIN_TERM_MISTRANSLATED',
]);
const TRANSLATION_REPAIR_TARGET_SCORE = 90;
const TRANSLATION_UPGRADE_TARGET_SCORE = 90;
const TRANSLATION_RETRY_SCORE_THRESHOLD = 80;

function _cleanLlmText(text) {
 let cleaned = String(text || '').trim();
 const fenced = cleaned.match(_CODE_FENCE_REGEX);
 if (fenced) cleaned = fenced[1].trim();
 return _normalizeEscapedLineBreaks(cleaned)
 .replace(/<think>[\s\S]*?<\/think>/gi, '')
 .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
 .trim();
}

function _deriveSummaryFromTranslation(text, fallback = '번역 완료') {
 const firstLine = String(text || '')
 .split(/\r?\n/)
 .map(line => line.trim())
 .find(Boolean) || fallback;
 return _normalizeNewsShorthand(firstLine
 .replace(/^(?:[-*•]\s*)+/, '')
 .replace(/[.!。]+$/g, '')
 .slice(0, 50)
 .trim() || fallback);
}

function _tryParseTranslationJson(text) {
 try {
 const parsed = JSON.parse(text);
 if (!parsed || typeof parsed !== 'object') return null;
 const summary = parsed.summary || parsed.SUMMARY || parsed.title || parsed.headline || parsed['요약'] || parsed['제목'];
 const translation = parsed.translation || parsed.TRANSLATION || parsed.body || parsed.text || parsed['번역'] || parsed['본문'];
 if (!summary && !translation) return null;
 const resolvedTranslation = String(translation || '').trim();
 return {
 summary: String(summary || _deriveSummaryFromTranslation(resolvedTranslation)).trim(),
 translation: _cleanParsedTranslation(resolvedTranslation),
 recovered: true,
 };
 } catch {
 return null;
 }
}

function _cleanParsedTranslation(text) {
 let cleaned = _cleanLlmText(text)
 .replace(_TRAILING_LLM_NOTE_REGEX, '')
 .trim();
 cleaned = _stripAccidentalSourceBlock(cleaned);

 const lines = cleaned.split(/\r?\n/);
 while (lines.length > 0 && /^(?:[-*•]\s*)?(?:note|notes|explanation|analysis|reasoning|참고|설명|분석|주의)\s*[:：]/i.test(lines[lines.length - 1].trim())) {
 lines.pop();
 }

 return lines
 .join('\n')
 .replace(/^\s*(?:TRANSLATION|번역|본문|TRANSLATION_KO)\s*[:：]\s*/i, '')
 .trim();
}

function _stripAccidentalSourceBlock(text) {
 return String(text || '')
 .replace(/\n\s*(?:[-─—\s]*)?(?:SOURCE|ORIGINAL|원문|原文)\s*[:：][\s\S]*$/i, '')
 .replace(/^\s*(?:SOURCE|ORIGINAL|원문|原文)\s*[:：][\s\S]*$/i, '')
 .trim();
}

function _parseTranslationResponse(text) {
 const cleaned = _cleanLlmText(text);
 const jsonParsed = _tryParseTranslationJson(cleaned);
 if (jsonParsed) return jsonParsed;

 const summaryMatch = cleaned.match(_SUMMARY_REGEX) || cleaned.match(_SUMMARY_ALT_REGEX);
 const translationMatch = cleaned.match(_TRANSLATION_REGEX) || cleaned.match(_TRANSLATION_ALT_REGEX);

 if (summaryMatch && translationMatch) {
 return {
 summary: summaryMatch[1].trim(),
 translation: _cleanParsedTranslation(translationMatch[1]),
 recovered: false,
 };
 }

 const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
 const firstLine = lines[0] || '';
 if (!summaryMatch && !translationMatch && lines.length >= 2 && firstLine.length <= 70) {
 return {
 summary: firstLine.replace(/^[-*]\s*/, '').trim(),
 translation: _cleanParsedTranslation(lines.slice(1).join('\n')),
 recovered: true,
 };
 }

 if (!summaryMatch && !translationMatch && lines.length > 0) {
 const normalizedLines = lines
 .map(line => line.replace(/^(?:[-*•]\s*)+/, '').trim())
 .filter(line => !/^(?:summary|translation|요약|번역|본문|제목)\s*[:：]?\s*$/i.test(line));
 const body = normalizedLines.join('\n').trim();
 if (body) {
 const first = normalizedLines[0] || body;
 const hasLikelyTitle = normalizedLines.length >= 2 && first.length <= 70 && _countHangul(first) >= 4;
 return {
 summary: hasLikelyTitle ? first.slice(0, 50).trim() : _deriveSummaryFromTranslation(body),
 translation: _cleanParsedTranslation(hasLikelyTitle ? normalizedLines.slice(1).join('\n') : body),
 recovered: true,
 };
 }
 }

 if (summaryMatch && !translationMatch) {
 const withoutSummary = cleaned
 .replace(summaryMatch[0], '')
 .replace(/^(?:TRANSLATION|번역|본문)\s*[:：]\s*/i, '')
 .trim();
 return {
 summary: summaryMatch[1].trim(),
 translation: _cleanParsedTranslation(withoutSummary || summaryMatch[1].trim()),
 recovered: true,
 };
 }

 if (!summaryMatch && translationMatch) {
 const translation = translationMatch[1].trim();
 return {
 summary: _deriveSummaryFromTranslation(translation),
 translation: _cleanParsedTranslation(translation),
 recovered: true,
 };
 }

 return {
 summary: summaryMatch ? summaryMatch[1].trim() : '',
 translation: translationMatch ? _cleanParsedTranslation(translationMatch[1]) : '',
 recovered: true,
 };
}

const CONFIG_PATH = path.join(__dirname, '../data/telegram_news_config.json');
const SESSION_PATH = path.join(__dirname, '../data/telegram_session.txt');
const STANDARDIZATION_RULES_PATH = path.join(__dirname, '../data/standardization_rules.json');
const TELEGRAM_TARGETS_PATH = path.join(__dirname, '../data/telegram_targets_config.json');
const TRANSLATION_CACHE_PATH = path.join(__dirname, '../data/translation_cache.json');
const TRANSLATION_FAILURE_LOG_PATH = path.join(__dirname, '../logs/translation-failures.jsonl');

const CHANNEL_SOURCE_LINK_FILTERS = {
 '@marketfeed': [
 /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/wallstengine(?:[/?#]|$)/i,
 ],
};

const LLM_PREFIX_KEYS = {
 translation: 'telegram.translation',
};

let nameStandardizationRules = [];
try {
 if (fs.existsSync(STANDARDIZATION_RULES_PATH)) {
 const rulesData = JSON.parse(fs.readFileSync(STANDARDIZATION_RULES_PATH, 'utf8'));
 nameStandardizationRules = rulesData
 .sort((a, b) => b.english.length - a.english.length)
 .map(rule => ({
 regex: new RegExp(
 `\\b${rule.english.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
 'ig'
 ),
 english: rule.english,
 korean: rule.korean,
 }));
 }
} catch (error) {
 console.error(" Error loading standardization rules:", error);
}

class TelegramBridge {
 constructor(apiId, apiHash, phoneNumber, llamaConfig = {}, bridgeConfig = {}) {
 this.apiId = apiId;
 this.apiHash = apiHash;
 this.phoneNumber = phoneNumber;
 this.client = null;
 this.monitoredChannels = new Set();
 this.channelEntityCache = new Map();
 this.chatIdToUsername = new Map();
 this.isReady = false;
 this.isConnecting = false;
 this._reconnectPromise = null;
 this._lastReconnectAt = 0;
 this._reconnectHandlerInitialized = false;
 this._reconnectCheckInterval = null;
 this._catchUpInterval = null;
 this._channelPollInterval = null;
 this._channelPollStartupTimer = null;
 this._entityRetryTimer = null;
 this._MIN_RECONNECT_INTERVAL_MS = 15000;
 this._reconnectFailCount = 0;
 this._reconnectBackoffMs = 15000;
 this._MAX_BACKOFF_MS = 300000;
 this.startupBackfillLimit = Number.isFinite(Number(bridgeConfig.startupBackfillLimit))
 ? Math.max(0, Number(bridgeConfig.startupBackfillLimit))
 : 50;
 this.startupBackfillHours = Number.isFinite(Number(bridgeConfig.startupBackfillHours))
 ? Math.max(0, Number(bridgeConfig.startupBackfillHours))
 : 10;
 this.defaultPublicModelLabel = bridgeConfig.publicModelLabel || llamaConfig.publicModelLabel || 'AI';

 this.llamaService = llamaConfig && Object.keys(llamaConfig).length > 0
 ? initSharedLlamaService(llamaConfig)
 : getSharedLlamaService();
 this._registerLlmPrefixes();
 this._pendingEntityChannels = new Set();
 this.telegramTargets = new Map();
 this._telegramEntityCache = new Map();
 this.statusBot = null;

 this._translationCache = new Map();
 this._CACHE_MAX_SIZE = 1000;
 this._CACHE_TTL = 24 * 3600000;
 this._cacheSaveTimer = null;
 this._loadTranslationCache();

 console.log(` [TelegramBridge] AI backend ready: ${this.llamaService.provider || 'openai'} @ ${this.llamaService.baseUrl}`);

 this._dateFormatter = new Intl.DateTimeFormat('en-US', {
 timeZone: 'Asia/Seoul',
 year: 'numeric',
 month: 'long',
 day: 'numeric',
 weekday: 'long',
 });
 this._timeFormatter = new Intl.DateTimeFormat('en-US', {
 timeZone: 'Asia/Seoul',
 hour: '2-digit',
 minute: '2-digit',
 hour12: false,
 });
 }

 _registerLlmPrefixes() {
 this.llamaService.registerPrefix(LLM_PREFIX_KEYS.translation, TRANSLATION_SYSTEM_PROMPT);
 }

 _getPublicModelLabel() {
 return this.llamaService?.publicModelLabel || this.defaultPublicModelLabel || 'AI';
 }

 async switchAiProvider(provider) {
 if (!this.llamaService || typeof this.llamaService.switchProvider !== 'function') {
 throw new Error('AI provider switching is not supported by the current service.');
 }
 const previous = this.llamaService.getProviderStatus?.();
 const status = await this.llamaService.switchProvider(provider, { healthCheck: true });
 try {
 const evaluator = getEvaluatorLlamaService();
 if (evaluator && evaluator !== this.llamaService && typeof evaluator.switchProvider === 'function') {
 await evaluator.switchProvider(provider, { healthCheck: false });
 }
 } catch (error) {
 if (previous) await this.llamaService.switchProvider(previous.provider, { healthCheck: false }).catch(() => {});
 throw new Error(`evaluator provider switch failed: ${error.message}`);
 }
 console.log(` [TelegramBridge] AI provider switched: ${status.provider} @ ${status.baseUrl} (${status.model})`);
 return status;
 }

 getAiProviderStatus() {
 if (this.llamaService && typeof this.llamaService.getProviderStatus === 'function') {
 return this.llamaService.getProviderStatus();
 }
 return {
 provider: 'openai',
 baseUrl: this.llamaService?.baseUrl || 'unknown',
 model: this.llamaService?.model || 'unknown',
 publicModelLabel: this._getPublicModelLabel(),
 };
 }

 _getCacheKey(text) {
 const normalized = String(text || '').trim().replace(/\s+/g, ' ');
 return crypto.createHash('sha1').update(`${TRANSLATION_CACHE_VERSION}:${normalized}`, 'utf8').digest('hex');
 }

 _loadTranslationCache() {
 try {
 if (!fs.existsSync(TRANSLATION_CACHE_PATH)) return;
 const parsed = JSON.parse(fs.readFileSync(TRANSLATION_CACHE_PATH, 'utf8'));
 const items = Array.isArray(parsed.items) ? parsed.items : [];
 const now = Date.now();
 for (const item of items) {
 if (!item?.key || !item.summary || !item.translatedText || !item.timestamp) continue;
 if (now - item.timestamp > this._CACHE_TTL) continue;
 this._translationCache.set(item.key, {
 summary: item.summary,
 translatedText: item.translatedText,
 translatedTextJa: item.translatedTextJa || null,
 firstModel: item.firstModel || null,
 firstScore: Number.isFinite(item.firstScore) ? item.firstScore : null,
 firstIssues: Array.isArray(item.firstIssues) ? item.firstIssues : [],
 timestamp: item.timestamp,
 });
 }
 this._trimTranslationCache();
 console.log(` [Cache] 번역 캐시 ${this._translationCache.size}개 로드 완료`);
 } catch (error) {
 console.warn(` [Cache] 번역 캐시 로드 실패: ${error.message}`);
 }
 }

 _scheduleTranslationCacheSave() {
 if (this._cacheSaveTimer) return;
 this._cacheSaveTimer = setTimeout(() => {
 this._cacheSaveTimer = null;
 this._saveTranslationCache();
 }, 5000);
 this._cacheSaveTimer.unref?.();
 }

 _saveTranslationCache() {
 try {
 this._trimTranslationCache();
 const dir = path.dirname(TRANSLATION_CACHE_PATH);
 if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
 const items = [...this._translationCache.entries()].map(([key, value]) => ({
 key,
 summary: value.summary,
 translatedText: value.translatedText,
 translatedTextJa: value.translatedTextJa || null,
 firstModel: value.firstModel || null,
 firstScore: Number.isFinite(value.firstScore) ? value.firstScore : null,
 firstIssues: Array.isArray(value.firstIssues) ? value.firstIssues : [],
 timestamp: value.timestamp,
 }));
 fs.writeFileSync(TRANSLATION_CACHE_PATH, JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8');
 } catch (error) {
 console.warn(` [Cache] 번역 캐시 저장 실패: ${error.message}`);
 }
 }

 _trimTranslationCache() {
 const now = Date.now();
 for (const [key, entry] of this._translationCache.entries()) {
 if (!entry?.timestamp || now - entry.timestamp > this._CACHE_TTL) {
 this._translationCache.delete(key);
 }
 }
 while (this._translationCache.size > this._CACHE_MAX_SIZE) {
 const firstKey = this._translationCache.keys().next().value;
 this._translationCache.delete(firstKey);
 }
 }

 _getFromCache(text) {
 const key = this._getCacheKey(text);
 const entry = this._translationCache.get(key);
 if (!entry) return null;
 if (Date.now() - entry.timestamp > this._CACHE_TTL) {
 this._translationCache.delete(key);
 return null;
 }
 this._translationCache.delete(key);
 this._translationCache.set(key, entry);
 this._scheduleTranslationCacheSave();
 return {
 summary: entry.summary,
 translatedText: entry.translatedText,
 translatedTextJa: entry.translatedTextJa || null,
 firstModel: entry.firstModel || null,
 firstScore: Number.isFinite(entry.firstScore) ? entry.firstScore : null,
 firstIssues: Array.isArray(entry.firstIssues) ? entry.firstIssues : [],
 fromCache: true,
 };
 }

 _setCache(text, summary, translatedText, translatedTextJa = null, metadata = {}) {
 const key = this._getCacheKey(text);
 this._trimTranslationCache();
 this._translationCache.set(key, {
 summary,
 translatedText,
 translatedTextJa,
 firstModel: metadata.firstModel || null,
 firstScore: Number.isFinite(metadata.firstScore) ? metadata.firstScore : null,
 firstIssues: Array.isArray(metadata.firstIssues) ? metadata.firstIssues : [],
 timestamp: Date.now(),
 });
 this._scheduleTranslationCacheSave();
 }

 _processNamesForTranslation(text) {
 let standardized = text;
 const glossary = [];
 for (const rule of nameStandardizationRules) {
 const replaced = standardized.replace(rule.regex, rule.korean);
 if (replaced !== standardized) {
 glossary.push(`${rule.english}=${rule.korean}`);
 standardized = replaced;
 }
 }
 return { standardized, glossary };
 }

 _matchFinancialGlossary(text) {
 const entries = [];
 for (const { regex, eng, kor } of FINANCIAL_GLOSSARY) {
 if (regex.test(text)) {
 entries.push(`${eng}=${kor}`);
 }
 }
 return entries;
 }

 _isTelegramConnected() {
 return !!(this.client && this.client.connected);
 }

 _hasSubstantiveText(text) {
 if (!text) return false;
 if (/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(text)) return true;

 const stripped = text
 .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}]/gu, ' ')
 .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, ' ')
 .replace(/[\u2600-\u27BF]/g, ' ')
 .trim();

 const PLACEHOLDER = new Set(['link', 'here', 'click', 'read', 'more', 'via', 'source']);
 const words = stripped
 .split(/[^A-Za-z0-9]+/)
 .map(w => w.trim())
 .filter(w => w.length >= 2 && !PLACEHOLDER.has(w.toLowerCase()));

 if (words.length >= 2) return true;
 if (words.length === 1 && words[0].length >= 4) return true;
 const alnumLen = stripped.replace(/[^A-Za-z0-9]/g, '').length;
 return alnumLen >= 10;
 }

 _getCurrentDateContext() {
 const now = new Date();
 const dateText = this._dateFormatter.format(now);
 const timeText = this._timeFormatter.format(now);
 const officeHolders = `CURRENT FACTS(override prior knowledge): US President Donald Trump=트럼프 대통령/트럼프, never 전 대통령; VP JD Vance=밴스 부통령; SecState Marco Rubio=루비오 국무장관; Treasury Scott Bessent=베센트 재무장관. Do not invent titles if SOURCE lacks them.`;
 return `KST now: ${dateText} ${timeText}. Resolve today/yesterday/tomorrow by this date.\n${officeHolders}`;
 }

 _attachClientErrorHandler() {
 if (!this.client) return;
 this.client._errorHandler = async (err) => {
 const msg = err?.message || '';
 const stack = err?.stack || '';
 const isBinaryReaderFault =
 stack.includes('BinaryReader') ||
 msg.includes('readUInt32LE') ||
 msg.includes('readInt32LE') ||
 (msg.includes('Cannot read properties of undefined') && stack.includes('MTProtoSender'));

 if (!isBinaryReaderFault) return;

 console.warn(` [Telegram] BinaryReader 프로토콜 오류 감지 - 강제 재연결 트리거: ${msg}`);
 try {
 await this.client.disconnect();
 } catch (_) { }
 this._lastReconnectAt = 0;
 this._ensureTelegramConnection('binary-protocol-error')
 .catch(e => console.warn(` [Telegram] 프로토콜 오류 재연결 실패: ${e.message}`));
 };
 }

 async _ensureTelegramConnection(reason = 'telegram operation') {
 if (!this.client) return false;
 if (this._isTelegramConnected()) return true;
 if (this._reconnectPromise) return this._reconnectPromise;

 const now = Date.now();
 const backoff = Math.min(this._reconnectBackoffMs, this._MAX_BACKOFF_MS);
 if (now - this._lastReconnectAt < backoff) {
 return false;
 }

 this._lastReconnectAt = now;
 this._reconnectPromise = (async () => {
 this.isConnecting = true;
 this.isReady = false;
 try {
 if (this._reconnectFailCount >= 3) {
 console.log(` [TelegramBridge] ${this._reconnectFailCount}회 실패 - 클라이언트 재생성 후 재연결 (${reason})`);
 try {
 await this.client.disconnect();
 } catch (_) { }
 const sessionString = this.loadSession();
 const stringSession = new StringSession(sessionString || '');
 this.client = new TelegramClient(stringSession, this.apiId, this.apiHash, {
 connection: ConnectionTCPObfuscated,
 connectionRetries: 3,
 retryDelay: 2000,
 autoReconnect: true,
 timeout: 30,
 });
 this._attachClientErrorHandler();
 this._reconnectHandlerInitialized = false;
 } else {
 console.log(` [TelegramBridge] Reconnecting for ${reason}... (실패 횟수: ${this._reconnectFailCount})`);
 }

 await this.client.connect();

 if (this.client.connected) {
 await this.client.getDialogs({ limit: 1 });
 this.isReady = true;
 this._reconnectFailCount = 0;
 this._reconnectBackoffMs = 15000;
 console.log(' [TelegramBridge] Reconnected successfully');
 if (!this._reconnectHandlerInitialized) {
 this.setupReconnectHandler();
 this.setupMessageHandler();
 this.setupChannelInterestPoller();
 }
 return true;
 }
 } catch (error) {
 this._reconnectFailCount++;
 this._reconnectBackoffMs = Math.min(
 15000 * Math.pow(2, this._reconnectFailCount - 1),
 this._MAX_BACKOFF_MS
 );
 const nextRetryIn = Math.round(this._reconnectBackoffMs / 1000);
 console.error(` [TelegramBridge] Reconnect failed (${this._reconnectFailCount}회, 다음 재시도 ${nextRetryIn}초 후): ${error.message}`);
 } finally {
 this.isConnecting = false;
 this._reconnectPromise = null;
 }
 return false;
 })();

 return this._reconnectPromise;
 }

 _sleep(ms) {
 return new Promise(resolve => setTimeout(resolve, ms));
 }

 _withJitter(ms, ratio = 0.25) {
 const delta = Math.max(100, Math.round(ms * ratio));
 return ms + Math.floor(Math.random() * delta);
 }

 _sanitizeTranslation(translated, originalText) {
 if (!translated) return translated;
 const normalizedTranslated = _normalizeEscapedLineBreaks(translated);
 const normalizedOriginal = _normalizeEscapedLineBreaks(originalText);
 const origLines = normalizedOriginal
 .split(/\r?\n/)
 .map(s => s.trim())
 .filter(Boolean);
 const origSet = new Set(origLines.map(s => s.toLowerCase()));

 const normalizedLines = [];
 for (const rawLine of normalizedTranslated.split(/\r?\n/)) {
 let line = rawLine.trim();
 if (!line) {
 normalizedLines.push('');
 continue;
 }

 if (/^(?:source|original|원문|原文)\s*[:：]?\s*$/i.test(line)) continue;
 if (/^(?:source|original|원문|原文)\s*[:：]/i.test(line)) break;
 if (SOURCE_FOOTER_REGEXES.some(regex => regex.test(line))) continue;
 line = _cleanSourceLine(line, { forDisplay: false });
 if (!line) continue;

 const financialMetricLine = _translateFinancialMetricLine(line);
 const financialHeadlineLine = financialMetricLine ? null : _translateFinancialHeadlineLine(line);
 if (financialMetricLine || financialHeadlineLine) line = financialMetricLine || financialHeadlineLine;

 line = line
 .replace(/^NOW\s*[-–—]\s*/i, '현재 ')
 .replace(/^JUST\s+IN\s*[-–—:]?\s*/i, '속보 - ');
 line = line.replace(/([가-힣])다-다(?=[\s.,!?…)】」』:;]|$)/g, '$1다');
 line = line.replace(/-다(?=[\s.,!?…]*$)/g, '다');

 normalizedLines.push(line);
 }

 const nonSourceKoreanText = normalizedLines
 .filter(line => line && !origSet.has(line.toLowerCase()))
 .join('\n');
 const canDropExactSourceEcho = _hasMeaningfulKorean(nonSourceKoreanText);

 const seen = new Set();
 const cleaned = [];
 for (const rawLine of normalizedLines) {
 const line = rawLine.trim();
 if (!line) { cleaned.push(''); continue; }

 if (canDropExactSourceEcho && origSet.has(line.toLowerCase())) continue;

 const key = line.toLowerCase();
 if (seen.has(key)) continue;
 seen.add(key);
 cleaned.push(line);
 }
 return _normalizeNewsShorthand(cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim());
 }

 _formatStatusPreview(text, maxLength = 95) {
 const normalized = String(text || '')
 .replace(/\s+/g, ' ')
 .trim();
 if (normalized.length <= maxLength) return normalized;
 return `${normalized.slice(0, Math.max(0, maxLength - 3)).trim()}...`;
 }

 _logTranslationFailure(details = {}) {
 try {
 const dir = path.dirname(TRANSLATION_FAILURE_LOG_PATH);
 if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
 const item = {
 ts: new Date().toISOString(),
 chatUsername: details.chatUsername || null,
 reason: details.reason || 'UNKNOWN',
 ruleScore: details.ruleEval?.ruleScore ?? null,
 failCodes: details.ruleEval?.failCodes || details.failCodes || [],
 originalPreview: String(details.originalText || '').slice(0, 1000),
 responsePreview: String(details.responseText || '').slice(0, 1000),
 summary: details.summary || null,
 translationPreview: String(details.translatedText || '').slice(0, 1000),
 error: details.error || null,
 };
 fs.appendFile(TRANSLATION_FAILURE_LOG_PATH, JSON.stringify(item) + '\n', () => {});
 } catch (_) {
 }
 }

 _classifyTranslationQuality(ruleEval) {
 const failCodes = ruleEval?.failCodes || [];
 const score = Number.isFinite(ruleEval?.ruleScore) ? ruleEval.ruleScore : 0;
 const summaryIssues = failCodes.filter(code => SUMMARY_ONLY_FAIL_CODES.has(code));
 const translationIssues = failCodes.filter(code => TRANSLATION_CRITICAL_FAIL_CODES.has(code));
 const repairCodes = failCodes.filter(code => REPAIR_TRIGGER_CODES.has(code));
 const importantRepairIssues = repairCodes.filter(code =>
 SUMMARY_ONLY_FAIL_CODES.has(code) || IMPORTANT_TRANSLATION_REPAIR_CODES.has(code)
 );
 const lowScoreTranslation = score < TRANSLATION_RETRY_SCORE_THRESHOLD && failCodes.length > 0;

 return {
 summaryIssues,
 translationIssues,
 repairCodes,
 importantRepairIssues,
 lowScoreTranslation,
 shouldRepair: ruleEval?.hardFail || importantRepairIssues.length > 0 || lowScoreTranslation,
 summaryOnly: repairCodes.length > 0 && repairCodes.every(code => SUMMARY_ONLY_FAIL_CODES.has(code)) && translationIssues.length === 0,
 };
 }

 async _forceTranslateFromSource(originalText, chatName, maxTokens) {
 const raw = await this.callLlmWithFallback({
 system: TRANSLATION_SYSTEM_PROMPT,
 user: `SOURCE:\n${originalText}`,
 maxTokens: Math.max(Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 256, 256),
 timeoutMs: 45000,
 retries: 0,
 });
 const parsed = _parseTranslationResponse(raw);
 let summary = _normalizeNewsShorthand((parsed.summary || chatName || '번역 완료').trim());
 let translatedText = this._sanitizeTranslation((parsed.translation || '').trim(), originalText);
 ({ summary, translatedText } = _applyDeterministicHeadlineFix(originalText, summary, translatedText));
 const ruleEval = evaluateRules(originalText, summary, translatedText);
 return {
 raw,
 summary,
 translatedText,
 ruleEval,
 };
 }

 async _repairTranslationIfNeeded({
 originalText,
 summary,
 translatedText,
 ruleEval,
 chatName,
 }) {
 const quality = this._classifyTranslationQuality(ruleEval);
 if (!quality.shouldRepair) {
 return {
 summary,
 translatedText,
 ruleEval,
 repaired: false,
 repairIssues: quality.repairCodes,
 };
 }

 const hasUntranslatedIssue = (codes = []) => codes.includes('UNTRANSLATED');
 const buildPrompt = (attempt, previousRuleEval = ruleEval) => quality.summaryOnly
 ? `Fix SUMMARY only. Korean <=50 chars, no period, source-grounded, no added facts.
Output exactly:
SUMMARY: [summary]
TRANSLATION: [unchanged translation]

SOURCE:
${originalText}

CURRENT_SUMMARY:
${summary}

UNCHANGED_TRANSLATION:
${translatedText}

ISSUES:
${(previousRuleEval?.failCodes || quality.repairCodes).join(', ')}

Attempt ${attempt}; target score >=${TRANSLATION_REPAIR_TARGET_SCORE}.`
 : hasUntranslatedIssue(previousRuleEval?.failCodes || quality.repairCodes)
 ? `Retranslate SOURCE from scratch. Do not copy English source sentences. Preserve all numbers/dates/entities/tickers/conditions/speakers; keep common proper nouns in English; Korean news style.
Output exactly:
SUMMARY: [summary]
TRANSLATION: [translation]

SOURCE:
${originalText}

Attempt ${attempt}; target score >=${TRANSLATION_REPAIR_TARGET_SCORE}.`
 : `Repair translation using SOURCE only. Preserve all numbers/dates/entities/tickers/conditions/speakers; translate every substantive English phrase; if SOURCE has multiple substantive lines, translate each line in the same order; if current text has English source sentences, ignore it and retranslate from SOURCE; no added facts/inference; keep useful line/list structure; SUMMARY <=50 chars, no period.
Output exactly:
SUMMARY: [summary]
TRANSLATION: [translation]

SOURCE:
${originalText}

CURRENT_SUMMARY:
${summary}

CURRENT_TRANSLATION:
${translatedText}

ISSUES:
${(previousRuleEval?.failCodes || quality.repairCodes).join(', ')}

Attempt ${attempt}; target score >=${TRANSLATION_REPAIR_TARGET_SCORE}.`;

 let repairMaxTokens = quality.summaryOnly
 ? _translationTokenBudget(originalText, 'summaryRepair')
 : _translationTokenBudget(originalText, 'repair');
 if (hasUntranslatedIssue(ruleEval?.failCodes || quality.repairCodes)) {
 repairMaxTokens = Math.max(repairMaxTokens, 256);
 }
 const maxRepairAttempts = 2;
 let bestRepair = null;
 let lastRuleEval = ruleEval;

 if (hasUntranslatedIssue(ruleEval?.failCodes || quality.repairCodes)) {
 for (let attempt = 1; attempt <= 2; attempt++) {
 try {
 if (attempt > 1) await this._sleep(this._withJitter(900 * attempt));
 const forced = await this._forceTranslateFromSource(originalText, chatName, repairMaxTokens);
 lastRuleEval = forced.ruleEval;
 const forcedScore = forced.ruleEval.ruleScore || 0;
 const currentScore = ruleEval.ruleScore || 0;
 if (!forced.ruleEval.hardFail && (!bestRepair || forcedScore > bestRepair.ruleEval.ruleScore)) {
 bestRepair = {
 summary: forced.summary,
 translatedText: forced.translatedText,
 ruleEval: forced.ruleEval,
 };
 }
 if (!forced.ruleEval.hardFail && forcedScore >= TRANSLATION_REPAIR_TARGET_SCORE) {
 console.log(` [TranslateRepair] 강제 재번역 적용: ${currentScore} -> ${forcedScore} (${quality.repairCodes.join(', ') || 'UNTRANSLATED'})`);
 return {
 ...bestRepair,
 repaired: true,
 repairIssues: quality.repairCodes,
 };
 }
 console.warn(` [TranslateRepair] 강제 재번역 미달 (${attempt}/2): ${currentScore} -> ${forcedScore}, hardFail=${forced.ruleEval.hardFail}, raw=${String(forced.raw || '').replace(/\s+/g, ' ').slice(0, 160)}`);
 } catch (error) {
 console.warn(` [TranslateRepair] 강제 재번역 실패 (${attempt}/2): ${error.message}`);
 }
 }
 }

 for (let attempt = 1; attempt <= maxRepairAttempts; attempt++) {
 try {
 if (attempt > 1) await this._sleep(this._withJitter(1200 * attempt));
 const raw = await this.callLlmWithFallback({
 prefixKey: LLM_PREFIX_KEYS.translation,
 system: TRANSLATION_SYSTEM_PROMPT,
 user: buildPrompt(attempt, lastRuleEval),
 temperature: 0.1,
 maxTokens: repairMaxTokens,
 timeoutMs: 30000,
 retries: 0,
 });
 const parsed = _parseTranslationResponse(raw);
 let repairedSummary = _normalizeNewsShorthand((parsed.summary || summary || chatName).trim());
 let repairedTranslation = this._sanitizeTranslation((parsed.translation || translatedText || originalText).trim(), originalText);
 ({ summary: repairedSummary, translatedText: repairedTranslation } = _applyDeterministicHeadlineFix(originalText, repairedSummary, repairedTranslation));
 const repairedRule = evaluateRules(originalText, repairedSummary, repairedTranslation);
 lastRuleEval = repairedRule;

 const repairedScore = repairedRule.ruleScore || 0;
 const currentScore = ruleEval.ruleScore || 0;
 if (!repairedRule.hardFail && (!bestRepair || repairedScore > bestRepair.ruleEval.ruleScore)) {
 bestRepair = {
 summary: repairedSummary,
 translatedText: repairedTranslation,
 ruleEval: repairedRule,
 };
 }

 if (!repairedRule.hardFail && repairedScore >= TRANSLATION_REPAIR_TARGET_SCORE) {
 console.log(` [TranslateRepair] ${TRANSLATION_REPAIR_TARGET_SCORE}점 이상 개선 적용: ${currentScore} -> ${repairedScore} (${quality.repairCodes.join(', ') || 'score'})`);
 return {
 ...bestRepair,
 repaired: true,
 repairIssues: quality.repairCodes,
 };
 }

 console.warn(` [TranslateRepair] ${TRANSLATION_REPAIR_TARGET_SCORE}점 미달 (${attempt}/${maxRepairAttempts}): ${currentScore} -> ${repairedScore}, hardFail=${repairedRule.hardFail}`);
 } catch (error) {
 console.warn(` [TranslateRepair] 수정 실패 (${attempt}/${maxRepairAttempts}): ${error.message}`);
 }
 }

 if (bestRepair && (ruleEval.hardFail || (bestRepair.ruleEval.ruleScore || 0) > (ruleEval.ruleScore || 0))) {
 console.warn(` [TranslateRepair] 목표 점수 미만이지만 하드실패 제거/개선안 우선 적용: ${ruleEval.ruleScore} -> ${bestRepair.ruleEval.ruleScore}`);
 return {
 ...bestRepair,
 repaired: true,
 repairIssues: quality.repairCodes,
 };
 }

 return {
 summary,
 translatedText,
 ruleEval,
 repaired: false,
 repairIssues: quality.repairCodes,
 };
 }

 async _emergencyRetryLowScoreTranslation({
 originalText,
 summary,
 translatedText,
 ruleEval,
 chatName,
 chatUsername,
 }) {
 const score = Number.isFinite(ruleEval?.ruleScore) ? ruleEval.ruleScore : 0;
 const failCodes = ruleEval?.failCodes || [];
 if (!ruleEval?.hardFail && score >= TRANSLATION_RETRY_SCORE_THRESHOLD) {
 return { summary, translatedText, ruleEval, retried: false };
 }
 if (failCodes.length === 1 && SUMMARY_ONLY_FAIL_CODES.has(failCodes[0])) {
 return { summary, translatedText, ruleEval, retried: false };
 }

 try {
 const maxTokens = Math.max(_translationTokenBudget(originalText, 'repair'), _translationTokenBudget(originalText, 'initial'));
 const forced = await this._forceTranslateFromSource(originalText, chatName, maxTokens);
 const forcedScore = forced.ruleEval?.ruleScore || 0;
 const currentScore = ruleEval?.ruleScore || 0;
 if (!forced.ruleEval?.hardFail && forcedScore > currentScore && forced.translatedText !== originalText) {
 console.warn(` [TranslateEmergencyRetry] 저점수 강제 재번역 적용 (${chatUsername || 'unknown'}): ${currentScore} -> ${forcedScore} (${failCodes.join(', ') || 'score'})`);
 return {
 summary: forced.summary,
 translatedText: forced.translatedText,
 ruleEval: forced.ruleEval,
 retried: true,
 };
 }
 console.warn(` [TranslateEmergencyRetry] 개선 실패 (${chatUsername || 'unknown'}): ${currentScore} -> ${forcedScore}, hardFail=${forced.ruleEval?.hardFail}`);
 } catch (error) {
 console.warn(` [TranslateEmergencyRetry] 실패 (${chatUsername || 'unknown'}): ${error.message}`);
 }

 return { summary, translatedText, ruleEval, retried: false };
 }

 _shouldRetryTranslationUpgrade(result, originalText) {
 const issues = Array.isArray(result?.firstIssues) ? result.firstIssues : [];
 const score = Number.isFinite(result?.firstScore) ? result.firstScore : 0;
 return Boolean(
 result?.parseFailed ||
 issues.includes('LLM_ERROR') ||
 issues.includes('FORMAT_INVALID') ||
 issues.some(code => REPAIR_TRIGGER_CODES.has(code)) ||
 (score < TRANSLATION_RETRY_SCORE_THRESHOLD && issues.length > 0) ||
 (result?.translatedText && result.translatedText === originalText)
 );
 }

 async _retryTranslationUpgrade({ originalText, chatName, chatUsername, previousResult }) {
 if (!originalText || !this._shouldRetryTranslationUpgrade(previousResult, originalText)) return null;

 let textForTranslation = originalText;
 for (const [re, rep] of PREPROCESS_REGEXES) textForTranslation = textForTranslation.replace(re, rep);
 textForTranslation = textForTranslation.trim();
 if (!textForTranslation || !this._hasSubstantiveText(textForTranslation)) return null;

 const { standardized: textWithStandardizedNames, glossary: glossaryEntries } = this._processNamesForTranslation(textForTranslation);
 const financialGlossaryEntries = this._matchFinancialGlossary(textForTranslation);
 const mergedGlossary = [...new Set([...glossaryEntries.slice(0, 30), ...financialGlossaryEntries.slice(0, 15)])];
 const glossarySection = mergedGlossary.length > 0
 ? `\nGLOSSARY(use exactly): ${mergedGlossary.join(', ')}\n`
 : '';
 const userMessage = `${this._getCurrentDateContext()}${glossarySection}
SOURCE:
${textWithStandardizedNames}`;

 const maxTokens = _translationTokenBudget(textForTranslation, 'delayed');
 const prevScore = Number.isFinite(previousResult?.firstScore) ? previousResult.firstScore : 0;
 const targetScore = TRANSLATION_UPGRADE_TARGET_SCORE;
 const maxUpgradeAttempts = 2;
 let lastError = null;
 let bestUpgrade = null;
 const previousIssues = Array.isArray(previousResult?.firstIssues) ? previousResult.firstIssues : [];

 if (previousIssues.includes('UNTRANSLATED')) {
 for (let attempt = 1; attempt <= 2; attempt++) {
 try {
 if (attempt > 1) await this._sleep(this._withJitter(1200 * attempt));
 const forced = await this._forceTranslateFromSource(textForTranslation, chatName, maxTokens);
 const score = forced.ruleEval.ruleScore || 0;
 if (forced.ruleEval.hardFail || score <= prevScore || forced.translatedText === originalText) {
 lastError = new Error(`forced upgrade not better (score ${score}, prev ${prevScore})`);
 console.warn(` [TranslateUpgrade] 강제 재번역 미달 (${attempt}/2, ${chatUsername}): ${lastError.message}`);
 continue;
 }

 const candidate = {
 originalText,
 summary: forced.summary,
 translatedText: forced.translatedText,
 model: `${this._getPublicModelLabel()}+forced`,
 score,
 nextIssues: forced.ruleEval.failCodes || [],
 prevModel: previousResult?.firstModel || 'llm-unavailable',
 prevScore,
 prevIssues: previousResult?.firstIssues || [],
 prevTranslatedText: previousResult?.translatedText || originalText,
 };
 this._setCache(originalText, forced.summary, forced.translatedText, null, {
 firstModel: `${this._getPublicModelLabel()}+forced`,
 firstScore: score,
 firstIssues: forced.ruleEval.failCodes || [],
 });
 return candidate;
 } catch (error) {
 lastError = error;
 console.warn(` [TranslateUpgrade] 강제 재번역 실패 (${attempt}/2, ${chatUsername}): ${error.message}`);
 }
 }
 }

 for (let attempt = 1; attempt <= maxUpgradeAttempts; attempt++) {
 if (attempt > 1) await this._sleep(this._withJitter(2500 * attempt));
 try {
 const responseText = await this.callLlmWithFallback({
 prefixKey: LLM_PREFIX_KEYS.translation,
 system: TRANSLATION_SYSTEM_PROMPT,
 user: userMessage,
 temperature: 0.1,
 maxTokens,
 timeoutMs: 45000,
 retries: 0,
 });
 const parsed = _parseTranslationResponse(responseText);
 if (!parsed.summary || !parsed.translation) {
 lastError = new Error('upgrade parse failed');
 continue;
 }

 let summary = _normalizeNewsShorthand((parsed.summary || chatName).trim());
 let translatedText = this._sanitizeTranslation(parsed.translation.trim(), textForTranslation);
 ({ summary, translatedText } = _applyDeterministicHeadlineFix(textForTranslation, summary, translatedText));
 const rule = evaluateRules(textForTranslation, summary, translatedText);
 if (rule.hardFail || (rule.ruleScore || 0) <= prevScore || translatedText === originalText) {
 lastError = new Error(`upgrade not better (score ${rule.ruleScore}, prev ${prevScore})`);
 continue;
 }

 const candidate = {
 originalText,
 summary,
 translatedText,
 model: `${this._getPublicModelLabel()}+delayed`,
 score: rule.ruleScore,
 nextIssues: rule.failCodes || [],
 prevModel: previousResult?.firstModel || 'llm-unavailable',
 prevScore,
 prevIssues: previousResult?.firstIssues || [],
 prevTranslatedText: previousResult?.translatedText || originalText,
 };

 if (!bestUpgrade || candidate.score > bestUpgrade.score) {
 bestUpgrade = candidate;
 }

 if ((rule.ruleScore || 0) >= targetScore) {
 this._setCache(originalText, summary, translatedText, null, {
 firstModel: `${this._getPublicModelLabel()}+delayed`,
 firstScore: rule.ruleScore,
 firstIssues: rule.failCodes || [],
 });
 return candidate;
 }

 lastError = new Error(`upgrade below target ${targetScore} (score ${rule.ruleScore})`);
 } catch (error) {
 lastError = error;
 console.warn(` [TranslateUpgrade] 지연 재시도 실패 (${attempt}/${maxUpgradeAttempts}, ${chatUsername}): ${error.message}`);
 }
 }

 if (bestUpgrade) {
 console.warn(` [TranslateUpgrade] 목표 점수 미달이지만 개선안 적용 (${chatUsername}): ${prevScore} -> ${bestUpgrade.score}`);
 this._setCache(originalText, bestUpgrade.summary, bestUpgrade.translatedText, null, {
 firstModel: `${this._getPublicModelLabel()}+delayed`,
 firstScore: bestUpgrade.score,
 firstIssues: bestUpgrade.nextIssues || [],
 });
 return bestUpgrade;
 }

 if (lastError) {
 console.warn(` [TranslateUpgrade] 적용 가능한 개선 없음 (${chatUsername}): ${lastError.message}`);
 }
 return null;
 }

 async _applyTranslationUpgrade({ upgrade, sentTelegramMessages, chatUsername, originalText }) {
 if (sentTelegramMessages && sentTelegramMessages.length > 0) {
 let upTgMessage = '';
 if (upgrade.summary && upgrade.summary !== chatUsername) {
 upTgMessage += `**${upgrade.summary}**\n\n`;
 }
 if (upgrade.translatedText && upgrade.translatedText !== originalText) {
 upTgMessage += `${upgrade.translatedText}\n\n──────────\n원문: ${originalText}`;
 } else {
 upTgMessage += originalText;
 }
 upTgMessage += `\n\n${chatUsername}`;
 upTgMessage += `\n\n본 정보는 AI로 생성된 단순 참고 자료입니다.`;

 for (const { entity, messageId: tgMsgId, isMedia } of sentTelegramMessages) {
 try {
 if (isMedia) {
 const CAPTION_LIMIT = 1024;
 let upCaption = upTgMessage;
 if (upCaption.length > CAPTION_LIMIT) {
 let fallback = '';
 if (upgrade.summary && upgrade.summary !== chatUsername) {
 fallback += `**${upgrade.summary}**\n\n`;
 }
 fallback += upgrade.translatedText || '';
 fallback += `\n\n${chatUsername}`;
 fallback += `\n\n본 정보는 AI로 생성된 단순 참고 자료입니다.`;
 upCaption = fallback.slice(0, CAPTION_LIMIT);
 }
 await this.client.editMessage(entity, {
 message: tgMsgId,
 text: upCaption,
 parseMode: 'md',
 });
 } else {
 await this.client.editMessage(entity, {
 message: tgMsgId,
 text: upTgMessage,
 parseMode: 'md',
 });
 }
 } catch (err) {
 console.error(` 텔레그램 번역 업그레이드 편집 실패 (msgId: ${tgMsgId}):`, err.message);
 }
 }
 }
 }

 async _runTranslationUpgradeInBackground({
 originalText,
 chatName,
 chatUsername,
 previousResult,
 sentTelegramMessages,
 messageId,
 chatId,
 }) {
 const upgrade = await this._retryTranslationUpgrade({
 originalText,
 chatName,
 chatUsername,
 previousResult,
 });
 if (!upgrade) return;

 await this._applyTranslationUpgrade({
 upgrade,
 sentTelegramMessages,
 chatUsername,
 originalText,
 });
 await updateTelegramMessageTranslationByMessage(messageId, chatId, {
 summary: upgrade.summary,
 translatedText: upgrade.translatedText,
 }).catch(err => console.warn(` [Database] 업그레이드 번역 저장 실패: ${err.message}`));

 const scoreDiff = upgrade.score - (upgrade.prevScore ?? 0);
 console.log(` 업그레이드 ${chatUsername}: ${upgrade.prevModel}(${upgrade.prevScore}) -> ${upgrade.model}(${upgrade.score}) [+${scoreDiff}]`);

 const prevIssuesDisplay = (upgrade.prevIssues && upgrade.prevIssues.length > 0)
 ? upgrade.prevIssues.join(', ')
 : '품질 점수 낮음';
 const nextIssuesDisplay = (upgrade.nextIssues && upgrade.nextIssues.length > 0)
 ? ` ${upgrade.nextIssues.join(', ')}`
 : ' 문제 없음';
 const upgradeMsg = [
 ` **메시지 수정됨** - ${chatUsername}`,
 ``,
 `**[이전]** ${upgrade.prevModel} (점수: ${upgrade.prevScore})`,
 `문제점: ${prevIssuesDisplay}`,
 `\`${(upgrade.prevTranslatedText || '').slice(0, 150)}${(upgrade.prevTranslatedText || '').length > 150 ? '...' : ''}\``,
 ``,
 `**[수정]** ${upgrade.model} (점수: ${upgrade.score}, +${scoreDiff})`,
 `상태: ${nextIssuesDisplay}`,
 `\`${(upgrade.translatedText || '').slice(0, 150)}${(upgrade.translatedText || '').length > 150 ? '...' : ''}\``,
 ].join('\n');
 this._sendStatusReport(upgradeMsg);
 }

 async callLlmWithFallback(promptOrOpts, legacyOptions = {}) {
 let opts;
 if (typeof promptOrOpts === 'string') {
 opts = { user: promptOrOpts, ...(legacyOptions || {}) };
 } else if (promptOrOpts && typeof promptOrOpts === 'object') {
 opts = promptOrOpts;
 } else {
 throw new Error('[LLM] callLlmWithFallback: prompt is required');
 }

 const {
 prefixKey,
 system = '',
 user,
 temperature,
 maxTokens,
 stop,
 timeoutMs,
 apiTimeoutMs,
 queueKey,
 priority,
 retries,
 } = opts;

 if (!user || typeof user !== 'string') {
 throw new Error('[LLM] callLlmWithFallback: user message is required');
 }

 const MAX_ATTEMPTS = 2;
 let lastError = null;
 for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
 try {
 return await this.llamaService.chat({
 prefixKey,
 system,
 user,
 temperature,
 maxTokens,
 stop,
 timeoutMs: timeoutMs || apiTimeoutMs,
 queueKey,
 priority,
 retries,
 });
 } catch (err) {
 lastError = err;
 const wait = this._withJitter(800 * attempt);
 console.warn(` [LLM] 호출 실패 (${attempt}/${MAX_ATTEMPTS}): ${err.message} - ${Math.round(wait)}ms 후 재시도`);
 if (attempt < MAX_ATTEMPTS) await this._sleep(wait);
 }
 }
 throw new Error(`[LLM] AI provider 호출 ${MAX_ATTEMPTS}회 모두 실패: ${lastError?.message || 'unknown'}`);
 }

 debugStatus() {
 console.log("\n--- Telegram Bridge Debug Status ---");
 console.log(`- isReady: ${this.isReady}`);
 console.log(`- isConnecting: ${this.isConnecting}`);
 console.log(`- Monitored Channels: ${this.monitoredChannels.size}`);
 console.log(`- Channel Entity Cache Size: ${this.channelEntityCache.size}`);
 console.log(`- ChatID to Username Map Size: ${this.chatIdToUsername.size}`);
 console.log(`- AI Backend: ${this.llamaService?.provider || 'unknown'} @ ${this.llamaService?.baseUrl || 'unknown'}`);
 console.log("-------------------------------------\n");
 }

 loadConfig() {
 if (!fs.existsSync(CONFIG_PATH)) return {};
 try {
 return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
 } catch (error) {
 console.error(` [TelegramBridge] 설정 파일을 읽을 수 없습니다 (${CONFIG_PATH}): ${error.message}`);
 return {};
 }
 }

 saveConfig(config) {
 const dir = path.dirname(CONFIG_PATH);
 if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
 fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
 }

 getConfiguredChannels() {
 const config = this.loadConfig();
 if (Array.isArray(config.channels)) {
 return [...new Set(config.channels.map(normalizeTelegramUsername).filter(Boolean))];
 }
 if (Array.isArray(config)) {
 return [...new Set(config.map(normalizeTelegramUsername).filter(Boolean))];
 }

 const legacyChannels = [];
 for (const value of Object.values(config || {})) {
 if (value && typeof value === 'object' && !Array.isArray(value)) {
 legacyChannels.push(...Object.keys(value));
 }
 }
 return [...new Set(legacyChannels.map(normalizeTelegramUsername).filter(Boolean))];
 }

 saveConfiguredChannels(channels) {
 const normalized = [...new Set((channels || []).map(normalizeTelegramUsername).filter(Boolean))].sort();
 this.saveConfig({ channels: normalized });
 }

 loadTelegramTargets() {
 try {
 if (fs.existsSync(TELEGRAM_TARGETS_PATH)) {
 const data = JSON.parse(fs.readFileSync(TELEGRAM_TARGETS_PATH, 'utf8'));
 this.telegramTargets.clear();
 for (const [source, targets] of Object.entries(data)) {
 if (Array.isArray(targets) && targets.length > 0) {
 this.telegramTargets.set(source, targets);
 }
 }
 console.log(` [TelegramBridge] 텔레그램 포워딩 대상 ${this.telegramTargets.size}개 채널 로드 완료`);
 }
 } catch (e) {
 console.error(' [TelegramBridge] 텔레그램 포워딩 설정 로드 실패:', e.message);
 }
 }

 saveTelegramTargets() {
 const obj = Object.fromEntries(this.telegramTargets);
 const dir = path.dirname(TELEGRAM_TARGETS_PATH);
 if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
 fs.writeFileSync(TELEGRAM_TARGETS_PATH, JSON.stringify(obj, null, 2) + '\n', 'utf8');
 }

 loadSession() {
 return fs.existsSync(SESSION_PATH) ? fs.readFileSync(SESSION_PATH, 'utf8') : '';
 }

 saveSession(sessionString) {
 const dir = path.dirname(SESSION_PATH);
 if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
 fs.writeFileSync(SESSION_PATH, sessionString, 'utf8');
 }

 setupReconnectHandler() {
 if (this._reconnectHandlerInitialized) return;
 this._reconnectHandlerInitialized = true;
 this._clearReconnectTimers();

 this._reconnectCheckInterval = setInterval(async () => {
 if (!this.client) return;
 if (this.isConnecting || this._reconnectPromise) return;

 if (!this._isTelegramConnected()) {
 console.log(' 텔레그램 연결 끊김 감지 - 재연결 시도...');
 await this._ensureTelegramConnection('background reconnect check');
 } else {
 try {
 await this.client.getDialogs({ limit: 1 });
 } catch (e) {
 }
 }
 }, 60000);
 this._reconnectCheckInterval.unref?.();

 this._catchUpInterval = setInterval(async () => {
 if (!this.client?.connected) return;
 try {
 await this.client.catchUp();
 } catch (e) {
 }
 }, 120000);
 this._catchUpInterval.unref?.();

 }

 _clearReconnectTimers() {
 if (this._reconnectCheckInterval) {
 clearInterval(this._reconnectCheckInterval);
 this._reconnectCheckInterval = null;
 }
 if (this._catchUpInterval) {
 clearInterval(this._catchUpInterval);
 this._catchUpInterval = null;
 }
 }
 
 async start() {
 if (this.isConnecting || (this.client && this.client.connected)) {
 console.log(' 이미 연결 중이거나 연결되어 있습니다.');
 return true;
 }
 this.isConnecting = true;
 try {
 const sessionString = this.loadSession();
 if (!sessionString) {
 console.error(' 텔레그램 세션 파일을 찾을 수 없습니다.');
 this.isConnecting = false;
 return false;
 }
 const stringSession = new StringSession(sessionString);
 this.client = new TelegramClient(stringSession, this.apiId, this.apiHash, {
 connectionRetries: 3,
 retryDelay: 2000,
 autoReconnect: true,
 timeout: 30,
 });
 this._attachClientErrorHandler();
 console.log(' 텔레그램 연결 중...');
 await this.client.connect();
 const me = await this.client.getMe();
 console.log(` 텔레그램 로그인: ${me.firstName || 'User'}`);
 await this.client.getDialogs({ limit: 10 });
 console.log(' 텔레그램 업데이트 스트림 초기화 완료');
 this.setupReconnectHandler();
 await this.loadMonitoredChannels();
 this.loadTelegramTargets();
 this.setupMessageHandler();
 this.setupChannelInterestPoller();
 this.isReady = true;
 } catch (error) {
 console.error(' 텔레그램 연결 실패:', error.message);
 this.isReady = false;
 } finally {
 this.isConnecting = false;
 }
 return this.isReady;
 }

 async loadMonitoredChannels() {
 this.monitoredChannels.clear();
 this.chatIdToUsername.clear();
 this._pendingEntityChannels.clear();
 const channelsToResolve = new Set(this.getConfiguredChannels());

 for (const telegramChannel of channelsToResolve) {
 this.monitoredChannels.add(telegramChannel);
 if (!this.channelEntityCache.has(telegramChannel)) {
 await this._joinAndCacheChannel(telegramChannel);
 }
 }

 console.log(` [TelegramBridge] 감시 채널 ${this.monitoredChannels.size}개 준비 완료`);

 this._scheduleEntityRetry();
 }

 async _joinAndCacheChannel(telegramChannel) {
 try {
 try {
 await this.client.invoke(new Api.channels.JoinChannel({ channel: telegramChannel.replace('@', '') }));
 console.log(` [TelegramBridge] 채널 참가/확인 완료: ${telegramChannel}`);
 await this.client.getDialogs({ limit: 10 }).catch(() => {});
 } catch (joinErr) {
 }

 const entity = await this.getChannelEntity(telegramChannel);
 if (entity?.id) {
 const rawId = entity.id.toString();
 this.chatIdToUsername.set(rawId, telegramChannel);
 if (!rawId.startsWith('-')) {
 this.chatIdToUsername.set(`-100${rawId}`, telegramChannel);
 }
 console.log(` [TelegramBridge] 채널 entity 캐싱 완료: ${telegramChannel} (ID: ${rawId}, -100${rawId})`);
 return true;
 } else {
 console.warn(` [TelegramBridge] 채널 entity 조회 결과 없음, 재시도 예정: ${telegramChannel}`);
 this._pendingEntityChannels.add(telegramChannel);
 return false;
 }
 } catch (error) {
 console.warn(` [TelegramBridge] 채널 entity 캐싱 실패 (${telegramChannel}): ${error.message}. 재시도 예정.`);
 this._pendingEntityChannels.add(telegramChannel);
 return false;
 }
 }

 setupChannelInterestPoller() {
 this._clearChannelPollTimers();
 this._lastSeenMessageId = new Map();
 this._processedMessageIds = new Map();
 if (this._messageRetryTimers) {
 for (const timer of this._messageRetryTimers.values()) clearTimeout(timer);
 }
 this._messageRetryTimers = new Map();
 this._messageProcessingQueue = [];
 this._activeMessageProcessing = 0;
 this._maxMessageProcessing = Math.max(1, Number(process.env.MESSAGE_PROCESS_CONCURRENCY || 2));

 const pollChannels = async () => {
 if (!this.client?.connected) return;
 for (const channelUsername of this.monitoredChannels.keys()) {
 try {
 const entity = this.channelEntityCache.get(channelUsername);
 if (!entity) continue;

 const lastSeenId = this._lastSeenMessageId.get(channelUsername) || 0;
 const msgs = await this.client.getMessages(entity, { limit: 5 });

 if (!msgs || msgs.length === 0) continue;

 if (lastSeenId === 0) {
 const latestId = msgs[0].id;
 const lastSavedId = await this._getLastSavedMessageId(channelUsername);
 const backfillLimit = lastSavedId > 0 && latestId > lastSavedId
 ? Math.min(this.startupBackfillLimit, Math.max(5, latestId - lastSavedId + 2))
 : this.startupBackfillLimit;
 const backfillSinceMs = Date.now() - this.startupBackfillHours * 3600000;
 const backfillMsgs = backfillLimit > 0
 ? await this.client.getMessages(entity, { limit: backfillLimit })
 : [];
 const candidateIds = (backfillMsgs || []).map(m => Number(m.id)).filter(Number.isFinite);
 const savedIds = await this._getSavedMessageIdSet(channelUsername, candidateIds);
 const missedMsgs = (backfillMsgs || [])
 .filter(m => !savedIds.has(Number(m.id)))
 .filter(m => this._getMessageTimestampMs(m) >= backfillSinceMs)
 .reverse();
 if (missedMsgs.length > 0) {
 console.log(` [Poller] ${channelUsername} - 누락 메시지 ${missedMsgs.length}개 복구 시도 (${lastSavedId} -> ${latestId})`);
 for (const msg of missedMsgs) {
 this._lastSeenMessageId.set(channelUsername, msg.id);
 this._processMessageWithTracking(msg, channelUsername, 'poller-backfill');
 }
 }
 this._lastSeenMessageId.set(channelUsername, latestId);
 console.log(` [Poller] ${channelUsername} - 초기 메시지 ID 설정: ${latestId}`);
 continue;
 }

 const newMsgs = msgs.filter(m => m.id > lastSeenId).reverse();

 for (const msg of newMsgs) {
 console.log(` [Poller] 새 메시지 발견 (폴링): ${channelUsername} ID: ${msg.id}`);
 this._lastSeenMessageId.set(channelUsername, msg.id);
 this._processMessageWithTracking(msg, channelUsername, 'poller');
 }

 if (msgs[0].id > lastSeenId) {
 this._lastSeenMessageId.set(channelUsername, msgs[0].id);
 }

 } catch (e) {
 console.warn(` [Poller] ${channelUsername} getMessages 실패: ${e.message}`);
 }
 await new Promise(r => setTimeout(r, 500));
 }

 if (this._processedMessageIds.size > 500) {
 const cutoff = Date.now() - 1800000;
 for (const [key, record] of this._processedMessageIds) {
 const ts = typeof record === 'number' ? record : (record?.ts || 0);
 const state = typeof record === 'object' ? record.state : 'completed';
 if (state !== 'inflight' && ts < cutoff) this._processedMessageIds.delete(key);
 }
 }
 };

 this._channelPollInterval = setInterval(pollChannels, 10000);
 this._channelPollInterval.unref?.();
 this._channelPollStartupTimer = setTimeout(pollChannels, 5000);
 this._channelPollStartupTimer.unref?.();
 }

 _messageKey(channelUsername, messageId) {
 return `${channelUsername}:${messageId}`;
 }

 _getMessageProcessRecord(msgKey) {
 const record = this._processedMessageIds?.get(msgKey);
 if (!record) return null;
 if (typeof record === 'number') return { state: 'completed', ts: record, attempts: 1 };
 return record;
 }

 _tryStartMessageProcessing(msgKey) {
 if (!this._processedMessageIds) this._processedMessageIds = new Map();
 const prev = this._getMessageProcessRecord(msgKey);
 if (prev?.state === 'inflight' || prev?.state === 'completed') return null;

 const record = {
 state: 'inflight',
 ts: Date.now(),
 attempts: (prev?.attempts || 0) + 1,
 };
 this._processedMessageIds.set(msgKey, record);
 return record;
 }

 _completeMessageProcessing(msgKey) {
 const prev = this._getMessageProcessRecord(msgKey);
 this._processedMessageIds?.set(msgKey, {
 state: 'completed',
 ts: Date.now(),
 attempts: prev?.attempts || 1,
 });
 const timer = this._messageRetryTimers?.get(msgKey);
 if (timer) {
 clearTimeout(timer);
 this._messageRetryTimers.delete(msgKey);
 }
 }

 _failMessageProcessing(msgKey, error) {
 const prev = this._getMessageProcessRecord(msgKey);
 this._processedMessageIds?.set(msgKey, {
 state: 'failed',
 ts: Date.now(),
 attempts: prev?.attempts || 1,
 error: error?.message || String(error || 'unknown'),
 });
 }

 _processMessageWithTracking(message, channelUsername, source = 'event') {
 if (!channelUsername || !message?.id) return false;
 const msgKey = this._messageKey(channelUsername, message.id);
 const record = this._tryStartMessageProcessing(msgKey);
 if (!record) return false;

 this._enqueueMessageProcessing(async () => {
 try {
 await this.handleMessage(message);
 this._completeMessageProcessing(msgKey);
 } catch (error) {
 this._failMessageProcessing(msgKey, error);
 console.error(` [MessageTracker] 처리 실패 (${source}, ${channelUsername} #${message.id}, attempt ${record.attempts}):`, error.message);
 this._scheduleMessageRetry(message, channelUsername, record.attempts);
 }
 });
 return true;
 }

 _enqueueMessageProcessing(task) {
 if (!this._messageProcessingQueue) this._messageProcessingQueue = [];
 this._messageProcessingQueue.push(task);
 this._drainMessageProcessingQueue();
 }

 _drainMessageProcessingQueue() {
 const maxActive = Math.max(1, this._maxMessageProcessing || 2);
 while ((this._activeMessageProcessing || 0) < maxActive && this._messageProcessingQueue?.length > 0) {
 const task = this._messageProcessingQueue.shift();
 this._activeMessageProcessing = (this._activeMessageProcessing || 0) + 1;
 Promise.resolve()
 .then(task)
 .catch(error => console.error(' [MessageTracker] 큐 작업 실패:', error.message))
 .finally(() => {
 this._activeMessageProcessing = Math.max(0, (this._activeMessageProcessing || 1) - 1);
 this._drainMessageProcessingQueue();
 });
 }
 }

 _scheduleMessageRetry(message, channelUsername, attempts) {
 if (!this._messageRetryTimers) this._messageRetryTimers = new Map();
 const msgKey = this._messageKey(channelUsername, message.id);
 if (this._messageRetryTimers.has(msgKey)) return;

 const maxAttempts = 6;
 if (attempts >= maxAttempts) {
 console.error(` [MessageTracker] 재시도 한도 초과 - 수동 확인 필요 (${channelUsername} #${message.id})`);
 return;
 }

 const delayMs = Math.min(300000, 10000 * (2 ** Math.max(0, attempts - 1)));
 const timer = setTimeout(() => {
 this._messageRetryTimers.delete(msgKey);
 console.warn(` [MessageTracker] 메시지 재처리 시도 (${channelUsername} #${message.id}, next attempt ${attempts + 1})`);
 this._processMessageWithTracking(message, channelUsername, 'retry');
 }, delayMs);
 timer.unref?.();
 this._messageRetryTimers.set(msgKey, timer);
 }

 async _getLastSavedMessageId(channelUsername) {
 try {
 const rows = await queryFromDatabase(
 `SELECT message_id
 FROM messages
 WHERE chat_username = ?
 ORDER BY CAST(message_id AS INTEGER) DESC
 LIMIT 1`,
 [channelUsername]
 );
 const value = Number(rows?.[0]?.message_id);
 return Number.isFinite(value) ? value : 0;
 } catch (error) {
 console.warn(` [Poller] 마지막 저장 메시지 조회 실패 (${channelUsername}): ${error.message}`);
 return 0;
 }
 }

 async _getSavedMessageIdSet(channelUsername, messageIds = []) {
 const ids = [...new Set(messageIds.map(Number).filter(Number.isFinite))];
 if (ids.length === 0) return new Set();
 try {
 const placeholders = ids.map(() => '?').join(',');
 const rows = await queryFromDatabase(
 `SELECT message_id
 FROM messages
 WHERE chat_username = ?
 AND CAST(message_id AS INTEGER) IN (${placeholders})`,
 [channelUsername, ...ids]
 );
 return new Set((rows || []).map(row => Number(row.message_id)).filter(Number.isFinite));
 } catch (error) {
 console.warn(` [Poller] 저장 메시지 목록 조회 실패 (${channelUsername}): ${error.message}`);
 return new Set();
 }
 }

 _getMessageTimestampMs(message) {
 const raw = message?.date;
 if (!raw) return 0;
 if (raw instanceof Date) return raw.getTime();
 if (typeof raw === 'number') return raw < 1e12 ? raw * 1000 : raw;
 const parsed = Date.parse(raw);
 return Number.isFinite(parsed) ? parsed : 0;
 }

 _clearChannelPollTimers() {
 if (this._channelPollInterval) {
 clearInterval(this._channelPollInterval);
 this._channelPollInterval = null;
 }
 if (this._channelPollStartupTimer) {
 clearTimeout(this._channelPollStartupTimer);
 this._channelPollStartupTimer = null;
 }
 }

 _scheduleEntityRetry() {
 if (this._pendingEntityChannels.size === 0) return;
 if (this._entityRetryTimer) return;
 const delay = 30000;
 console.log(` [TelegramBridge] ${this._pendingEntityChannels.size}개 채널 entity 재시도 예정 (${delay / 1000}초 후): ${[...this._pendingEntityChannels].join(', ')}`);
 this._entityRetryTimer = setTimeout(async () => {
 this._entityRetryTimer = null;
 if (this._pendingEntityChannels.size === 0) return;
 const toRetry = [...this._pendingEntityChannels];
 this._pendingEntityChannels.clear();
 for (const ch of toRetry) {
 if (!this.channelEntityCache.has(ch) || !this.chatIdToUsername.has(ch)) {
 await this._joinAndCacheChannel(ch);
 }
 }
 if (this._pendingEntityChannels.size > 0) {
 this._entityRetryTimer = setTimeout(() => {
 this._entityRetryTimer = null;
 this._scheduleEntityRetry();
 }, 60000);
 this._entityRetryTimer.unref?.();
 }
 }, delay);
 this._entityRetryTimer.unref?.();
 }

 async getChannelEntity(username) {
 if (this.channelEntityCache.has(username)) {
 return this.channelEntityCache.get(username);
 }

 if (!await this._ensureTelegramConnection(`getChannelEntity:${username}`)) {
 throw new Error('텔레그램 클라이언트가 연결되지 않았습니다.');
 }

 try {
 console.log(`[TelegramBridge] getChannelEntity: Cache miss. Attempting to get entity for ${username}`);
 const entity = await this.client.getEntity(username);
 if (entity) {
 this.channelEntityCache.set(username, entity);
 console.log(`[TelegramBridge] getChannelEntity: Successfully found entity for ${username}`);
 }
 return entity;
 } catch (error) {
 console.warn(`[TelegramBridge] getChannelEntity: getEntity failed for ${username}. Error: ${error.message}.`);
 try {
 console.log(`[TelegramBridge] getChannelEntity: Falling back to ResolveUsernameRequest for ${username}`);
 const resolved = await this.client.invoke(
 new Api.contacts.ResolveUsername({ username: username.replace('@', '') })
 );

 let entity = null;
 if (resolved?.users?.length > 0) {
 entity = resolved.users[0];
 this.channelEntityCache.set(username, entity);
 console.log(`[TelegramBridge] getChannelEntity: Successfully resolved user ${username}`);
 } else if (resolved?.chats?.length > 0) {
 entity = resolved.chats[0];
 this.channelEntityCache.set(username, entity);
 console.log(`[TelegramBridge] getChannelEntity: Successfully resolved chat/channel ${username}`);
 }
 return entity;
 } catch (resolveError) {
 console.error(` [TelegramBridge] getChannelEntity: Both getEntity and ResolveUsernameRequest failed for ${username}. Final error: ${resolveError.message}`);
 return null;
 }
 }
 }

 setupMessageHandler() {
 this.client.addEventHandler(async (event) => {
 const message = event.message;
 if (!message) return;

 const { chatUsername } = this._resolveChatUsername(message);
 if (chatUsername && message.id) {
 const lastSeen = this._lastSeenMessageId?.get(chatUsername) || 0;
 if (message.id > lastSeen) {
 this._lastSeenMessageId?.set(chatUsername, message.id);
 }
 }

 console.log(` ${chatUsername || 'unknown'} #${message.id}`);
 if (chatUsername && message.id) {
 this._processMessageWithTracking(message, chatUsername, 'event');
 return;
 }
 this.handleMessage(message).catch(error => console.error(' 메시지 처리 중 오류:', error.message));
 }, new NewMessage({}));
 console.log(' 텔레그램 메시지 리스너 활성화');
 }

 _resolveChatUsername(message) {
 const candidates = new Set();

 const channelId = message.peerId?.channelId;
 if (channelId != null) candidates.add(channelId.toString());

 const peerChatId = message.peerId?.chatId;
 if (peerChatId != null) candidates.add(peerChatId.toString());

 const msgChatId = message.chatId;
 if (msgChatId != null) {
 const s = msgChatId.toString();
 candidates.add(s);
 if (s.startsWith('-100')) candidates.add(s.slice(4));
 if (s.startsWith('-')) candidates.add(s.slice(1));
 }

 for (const id of candidates) {
 const username = this.chatIdToUsername.get(id);
 if (username && this.monitoredChannels.has(username)) {
 return { chatId: id, chatUsername: username };
 }
 }
 return { chatId: channelId?.toString() || msgChatId?.toString() || null, chatUsername: null };
 }

 _extractMessageUrls(message) {
 const urls = new Set();
 const text = String(message?.message || '');

 for (const match of text.matchAll(/https?:\/\/[^\s)\]}>"']+/gi)) {
 urls.add(match[0]);
 }

 for (const entity of (message?.entities || [])) {
 if (entity?.url) urls.add(String(entity.url));
 if (Number.isFinite(entity?.offset) && Number.isFinite(entity?.length)) {
 const visibleUrl = text.slice(entity.offset, entity.offset + entity.length);
 if (/^https?:\/\//i.test(visibleUrl)) urls.add(visibleUrl);
 }
 }

 const webpage = message?.webPreview || message?.media?.webpage;
 for (const value of [webpage?.url, webpage?.displayUrl]) {
 if (value) urls.add(String(value));
 }

 const rows = message?.replyMarkup?.rows || [];
 for (const row of rows) {
 for (const button of (row?.buttons || [])) {
 if (button?.url) urls.add(String(button.url));
 }
 }

 return [...urls];
 }

 _passesChannelSourceFilter(chatUsername, message) {
 const key = String(chatUsername || '').toLowerCase();
 const filters = CHANNEL_SOURCE_LINK_FILTERS[key];
 if (!filters || filters.length === 0) return true;

 const haystack = [
 String(message?.message || ''),
 ...this._extractMessageUrls(message),
 ].join('\n');
 return filters.some(filter => filter.test(haystack));
 }

 async handleMessage(message) {
 const handleStartTime = Date.now();
 const { chatId, chatUsername } = this._resolveChatUsername(message);

 if (!chatId) return;

 if (!chatUsername) {
 return;
 }

 if (!this.monitoredChannels.has(chatUsername)) return;

 if (!message.message && !message.photo && !message.video && !message.document) return;

 if (!this._passesChannelSourceFilter(chatUsername, message)) {
 console.log(`[ChannelFilter] ${chatUsername} #${message.id} source filter skip`);
 return;
 }

 const chatEntity = this.channelEntityCache.get(chatUsername);
 const chatName = chatEntity?.title || chatEntity?.username || 'Unknown';
 
 let originalText = message.message?.substring(0, 2000) || '';
 const sourceText = _prepareTelegramSourceText(originalText);
 const displayOriginalText = _prepareTelegramSourceText(originalText, { forDisplay: true }) || sourceText || originalText;
 let translatedText = originalText;
 let summary = chatName;

 const hasMedia = !!(message.video || (message.document && message.document.mimeType?.startsWith('video/')) || message.photo);

 const translationPromise = (async () => {
 if (!sourceText) return { summary: chatName, translatedText: displayOriginalText, translatedTextJa: null };

 let textForTranslation = sourceText;
 for (const [re, rep] of PREPROCESS_REGEXES) textForTranslation = textForTranslation.replace(re, rep);
 textForTranslation = _prepareTelegramSourceText(textForTranslation);
 textForTranslation = textForTranslation.trim();
 if (!textForTranslation) return { summary: chatName, translatedText: displayOriginalText, translatedTextJa: null };

 const cached = this._getFromCache(textForTranslation);
 if (cached) {
 console.log(` [Cache] 캐시 히트 - ${chatUsername} (${cached.summary.substring(0, 30)}...)`);
 return cached;
 }

 if (!this._hasSubstantiveText(textForTranslation)) {
 console.log(`[Translate] ${chatUsername} 실질 텍스트 없음(이모지/링크만) - LLM 호출 스킵`);
 return { summary: chatName, translatedText: displayOriginalText, translatedTextJa: null, skippedLlm: true };
 }
 const { standardized: textWithStandardizedNames, glossary: glossaryEntries } = this._processNamesForTranslation(textForTranslation);
 const currentDateContext = this._getCurrentDateContext();

 const SKIP_RAG_MIN_LEN = 180;
 const [ragContext, similarTranslations] = textForTranslation.length < SKIP_RAG_MIN_LEN
 ? ['', []]
 : await Promise.all([
 buildRagContext(textForTranslation),
 fetchSimilarTranslations(chatUsername, textForTranslation, { limit: 1 }),
 ]);

 const financialGlossaryEntries = this._matchFinancialGlossary(textForTranslation);
 const mergedGlossary = [...new Set([...glossaryEntries.slice(0, 30), ...financialGlossaryEntries.slice(0, 15)])];
 const glossarySection = mergedGlossary.length > 0
 ? `\nGLOSSARY(use exactly): ${mergedGlossary.join(', ')}\n`
 : '';
 const translationMemorySection = similarTranslations.length > 0
 ? `\nTM:\n${similarTranslations.map(t => `- EN:${(t.original_text || '').slice(0, 60)} => KR:${(t.translated_text || '').slice(0, 60)}`).join('\n')}\n`
 : '';

 const userMessage = `${currentDateContext}
${ragContext}${glossarySection}${translationMemorySection}
SOURCE:
${textWithStandardizedNames}`;
 const translationMaxTokens = _translationTokenBudget(textForTranslation, 'initial');

 try {
 let responseText = await this.callLlmWithFallback({
 prefixKey: LLM_PREFIX_KEYS.translation,
 system: TRANSLATION_SYSTEM_PROMPT,
 user: userMessage,
 temperature: 0.2,
 maxTokens: translationMaxTokens,
 timeoutMs: 30000,
 retries: 0,
 });
 if (!String(responseText || '').trim()) {
 console.warn(` [Translate] 빈 응답 - 단순 프롬프트로 1회 재시도 (${chatUsername})`);
 responseText = await this.callLlmWithFallback({
 prefixKey: LLM_PREFIX_KEYS.translation,
 system: TRANSLATION_SYSTEM_PROMPT,
 user: `SOURCE:\n${textWithStandardizedNames}`,
 temperature: 0.1,
 maxTokens: translationMaxTokens,
 timeoutMs: 30000,
 retries: 0,
 });
 }
 const parsed = _parseTranslationResponse(responseText);
 if (!parsed.summary || !parsed.translation) {
 console.warn(` [Translate] 파싱 실패 - 원문 유지 (응답: ${String(responseText || '').replace(/\s+/g, ' ').slice(0, 160)})`);
 this._logTranslationFailure({
 chatUsername,
 reason: 'PARSE_FAILED',
 originalText: textForTranslation,
 responseText,
 failCodes: ['FORMAT_INVALID'],
 });
 return {
 summary: chatName,
 translatedText: displayOriginalText,
 translatedTextJa: null,
 firstModel: this._getPublicModelLabel(),
 firstScore: 0,
 firstIssues: ['FORMAT_INVALID'],
 parseFailed: true,
 };
 }
 if (parsed.recovered) {
 console.log('[Translate] 응답 형식 복구 파서 적용');
 }

 let s = _normalizeNewsShorthand(parsed.summary.trim());
 let t = this._sanitizeTranslation(parsed.translation.trim(), textForTranslation);
 ({ summary: s, translatedText: t } = _applyDeterministicHeadlineFix(textForTranslation, s, t));
 const rule = evaluateRules(textForTranslation, s, t);
 const repaired = await this._repairTranslationIfNeeded({
 originalText: textForTranslation,
 summary: s,
 translatedText: t,
 ruleEval: rule,
 chatName,
 });

 const emergency = repaired.repaired
 ? { ...repaired, retried: false }
 : await this._emergencyRetryLowScoreTranslation({
 originalText: textForTranslation,
 summary: repaired.summary,
 translatedText: repaired.translatedText,
 ruleEval: repaired.ruleEval,
 chatName,
 chatUsername,
 });

 const finalRule = emergency.ruleEval;
 const quality = this._classifyTranslationQuality(finalRule);
 const criticalCodes = [...new Set([...quality.translationIssues, ...quality.summaryIssues])];
 if (criticalCodes.length > 0) {
 this._logTranslationFailure({
 chatUsername,
 reason: 'QUALITY_ISSUES',
 originalText: textForTranslation,
 responseText,
 summary: emergency.summary,
 translatedText: emergency.translatedText,
 ruleEval: finalRule,
 });
 }

 const result = {
 summary: emergency.summary,
 translatedText: emergency.translatedText,
 translatedTextJa: null,
 firstModel: repaired.repaired
 ? `${this._getPublicModelLabel()}+repair`
 : (emergency.retried ? `${this._getPublicModelLabel()}+emergency` : this._getPublicModelLabel()),
 firstScore: finalRule.ruleScore,
 firstIssues: criticalCodes,
 repaired: repaired.repaired || emergency.retried,
 };
 this._setCache(textForTranslation, result.summary, result.translatedText, result.translatedTextJa, {
 firstModel: result.firstModel,
 firstScore: result.firstScore,
 firstIssues: result.firstIssues,
 });
 return result;
 } catch (error) {
 console.error(` LLM 번역 실패:`, error.message);
 this._logTranslationFailure({
 chatUsername,
 reason: 'LLM_ERROR',
 originalText: textForTranslation,
 error: error.message,
 failCodes: ['LLM_ERROR'],
 });
 return {
 summary: chatName,
 translatedText: displayOriginalText,
 translatedTextJa: null,
 firstModel: this._getPublicModelLabel(),
 firstScore: 0,
 firstIssues: ['LLM_ERROR'],
 };
 }
 })();

 const mediaPromise = (async () => {
 if (!hasMedia || !this.client.connected) return { mediaBuffer: null, mediaFileName: null, isVideo: false, mediaFallback: null };

 const VIDEO_TIMEOUT_MS = 15000;
 const PHOTO_TIMEOUT_MS = 8000;
 const resolveMediaWorkers = (media, isVideoMedia = false) => {
 const size = Number(media?.size || media?.fileSize || 0);
 if (!isVideoMedia) return 2;
 if (size > 80 * 1024 * 1024) return 4;
 if (size > 20 * 1024 * 1024) return 3;
 return 2;
 };
 const downloadWithTimeout = (media, timeoutMs, isVideoMedia = false) => {
 return Promise.race([
 this.client.downloadMedia(media, { workers: resolveMediaWorkers(media, isVideoMedia) }),
 new Promise((_, reject) => setTimeout(() => reject(new Error(`다운로드 타임아웃 (${Math.round(timeoutMs / 1000)}초 초과)`)), timeoutMs)),
 ]);
 };

 if (message.video) {
 try {
 const buf = await downloadWithTimeout(message.video, VIDEO_TIMEOUT_MS, true);
 const ext = message.video.mimeType?.split('/')?.[1] || 'mp4';
 console.log(` [TelegramBridge] 영상 다운로드 완료: video.${ext} (${(buf.length / 1024 / 1024).toFixed(1)}MB)`);
 return { mediaBuffer: buf, mediaFileName: `video.${ext}`, isVideo: true, mediaFallback: null };
 } catch (e) {
 console.warn(` [TelegramBridge] 영상 다운로드 실패/타임아웃: ${e.message}`);
 return { mediaBuffer: null, mediaFileName: null, isVideo: false, mediaFallback: '\n\n *[영상 첨부됨]*' };
 }
 } else if (message.document && message.document.mimeType?.startsWith('video/')) {
 try {
 const buf = await downloadWithTimeout(message.document, VIDEO_TIMEOUT_MS, true);
 const ext = message.document.mimeType?.split('/')?.[1] || 'mp4';
 const fileName = message.document.attributes?.find(a => a.fileName)?.fileName || `video.${ext}`;
 console.log(` [TelegramBridge] 문서 영상 다운로드 완료: ${fileName} (${(buf.length / 1024 / 1024).toFixed(1)}MB)`);
 return { mediaBuffer: buf, mediaFileName: fileName, isVideo: true, mediaFallback: null };
 } catch (e) {
 console.warn(` [TelegramBridge] 문서 영상 다운로드 실패/타임아웃: ${e.message}`);
 return { mediaBuffer: null, mediaFileName: null, isVideo: false, mediaFallback: '\n\n *[영상 첨부됨]*' };
 }
 } else if (message.photo) {
 try {
 const buf = await downloadWithTimeout(message.photo, PHOTO_TIMEOUT_MS, false);
 console.log(` [TelegramBridge] 사진 다운로드 완료 (${(buf.length / 1024).toFixed(1)}KB)`);
 return { mediaBuffer: buf, mediaFileName: 'image.jpg', isVideo: false, mediaFallback: null };
 } catch (e) {
 console.warn(` [TelegramBridge] 사진 다운로드 실패: ${e.message}`);
 return { mediaBuffer: null, mediaFileName: null, isVideo: false, mediaFallback: '\n\n *[사진 첨부됨]*' };
 }
 }
 return { mediaBuffer: null, mediaFileName: null, isVideo: false, mediaFallback: null };
 })();

 const [translationResult, mediaResult] = await Promise.all([translationPromise, mediaPromise]);
 const translationMs = Date.now() - handleStartTime;

 summary = translationResult.summary;
 translatedText = translationResult.translatedText;
 const translatedTextJa = translationResult.translatedTextJa || null;
 const firstModel = translationResult.firstModel || null;
 const firstScore = Number.isFinite(translationResult.firstScore) ? translationResult.firstScore : null;
 const firstIssues = Array.isArray(translationResult.firstIssues) ? translationResult.firstIssues : [];
 const { mediaBuffer, isVideo, mediaFallback } = mediaResult;

 const messageDate = new Date(message.date * 1000);
 const originalTextForSend = mediaFallback ? `${displayOriginalText}${mediaFallback}` : displayOriginalText;

 saveTelegramMessage({
 messageId: message.id.toString(),
 chatId: chatId,
 chatUsername: chatUsername,
 originalText: originalText,
 translatedText: translatedText,
 summary: summary,
 timestamp: messageDate,
 });

 const elapsedMs = Date.now() - handleStartTime;

 await (async () => {
 try {
 const sendStart = Date.now();
 const sentTelegramMessages = await this._forwardToTelegramTargets(chatUsername, summary, translatedText, originalTextForSend, mediaBuffer, isVideo);
 const telegramMs = Date.now() - sendStart;

 const sendCompleteMs = Date.now() - handleStartTime;
 const sendOnlyMs = sendCompleteMs - elapsedMs;
 const modelLog = firstModel && firstScore !== null
 ? `${firstModel}(${firstScore}${firstIssues.length > 0 ? ` ${firstIssues.join(',')}` : ''})`
 : (translationResult.fromCache ? 'cache' : (translationResult.skippedLlm ? 'skipped-llm' : 'llm-unavailable'));
 const breakdown = `T:${telegramMs}`;
 console.log(` ${chatUsername} ${modelLog} | 번역 ${translationMs}ms + 전송 ${sendOnlyMs}ms [${breakdown}] = ${(sendCompleteMs/1000).toFixed(1)}s`);

 const issuesDisplay = firstIssues.length > 0 ? ` ${firstIssues.join(', ')}` : ' 문제 없음';
 const previewText = this._formatStatusPreview(translatedText || originalText, 95);
 const tokenSpeedLine = !translationResult.fromCache && firstModel
 ? this._formatTokenSpeed(
 typeof this.llamaService?.getQueueStats === 'function'
 ? this.llamaService.getQueueStats()
 : null,
 'translation'
 )
 : null;
 const modelLine = firstModel && firstScore !== null
 ? ` 모델: ${firstModel} (점수: ${firstScore}, ${issuesDisplay})`
 : (translationResult.fromCache ? ' 번역: 캐시 사용' : (translationResult.skippedLlm ? ' 번역: LLM 스킵' : null));
 const statusMsg = [
 ` 처리 완료 - ${chatUsername}`,
 ``,
 previewText,
 ``,
 `수신->게시: ${(sendCompleteMs / 1000).toFixed(2)}s`,
 `├ 번역: ${translationMs}ms`,
 `└ Telegram 전송: ${telegramMs}ms`,
 modelLine,
 tokenSpeedLine ? ` ${tokenSpeedLine}` : null,
 ].filter(Boolean).join('\n');
 this._sendStatusReport(statusMsg);

 const hasSentMessages = sentTelegramMessages && sentTelegramMessages.length > 0;

 if (hasSentMessages) {
 setTimeout(() => {
 this._runTranslationUpgradeInBackground({
 originalText: sourceText || displayOriginalText,
 chatName,
 chatUsername,
 previousResult: translationResult,
 sentTelegramMessages,
 messageId: message.id.toString(),
 chatId,
 }).catch(err => console.warn(` [TranslateUpgrade] 백그라운드 수정 실패 (${chatUsername}): ${err.message}`));
 }, 250).unref?.();
 }
 } catch (err) {
 console.error(` 전송 실패 (${chatUsername}):`, err.message);
 }
 })();
 }
 addTelegramTarget(sourceChannel, targetChannel) {
 const normalized = normalizeTelegramUsername(sourceChannel);
 if (!normalized || !targetChannel) return;
 if (!this.telegramTargets.has(normalized)) {
 this.telegramTargets.set(normalized, []);
 }
 const targets = this.telegramTargets.get(normalized);
 if (!targets.includes(targetChannel)) {
 targets.push(targetChannel);
 this.saveTelegramTargets();
 console.log(` [TelegramBridge] 텔레그램 포워딩 대상 추가: ${normalized} -> ${targetChannel}`);
 }
 }

 removeTelegramTarget(sourceChannel, targetChannel) {
 const normalized = normalizeTelegramUsername(sourceChannel);
 if (!normalized || !targetChannel) return;
 const targets = this.telegramTargets.get(normalized);
 if (!targets) return;
 const idx = targets.indexOf(targetChannel);
 if (idx !== -1) {
 targets.splice(idx, 1);
 console.log(` [TelegramBridge] 텔레그램 포워딩 대상 제거: ${normalized} -> ${targetChannel}`);
 }
 if (targets.length === 0) this.telegramTargets.delete(normalized);
 this.saveTelegramTargets();
 }

 async _forwardToTelegramTargets(chatUsername, summary, translatedText, originalText, mediaBuffer, isVideo = false) {
 const targets = this.telegramTargets.get(chatUsername);
 if (!targets || targets.length === 0) return [];
 if (!await this._ensureTelegramConnection(`forward:${chatUsername}`)) return [];

 let tgMessage = '';
 if (summary && summary !== chatUsername) {
 tgMessage += `**${summary}**\n\n`;
 }
 if (translatedText && translatedText !== originalText) {
 tgMessage += `${translatedText}\n\n──────────\n원문: ${originalText}`;
 } else {
 tgMessage += originalText;
 }
 tgMessage += `\n\n${chatUsername}`;
 tgMessage += `\n\n본 정보는 AI로 생성된 단순 참고 자료입니다.`;

 const CAPTION_LIMIT = 1024;
 const splitLongMedia = !!mediaBuffer && tgMessage.length > CAPTION_LIMIT;
 const caption = splitLongMedia ? null : tgMessage;

 const results = await Promise.allSettled(targets.map(async (target) => {
 let entity = this._telegramEntityCache.get(target);
 if (!entity) {
 entity = /^-?\d+$/.test(target)
 ? await this.client.getEntity(parseInt(target))
 : await this.client.getEntity(target);
 this._telegramEntityCache.set(target, entity);
 }

 if (mediaBuffer) {
 const buildFileOpts = (cap) => {
 const opts = { parseMode: 'md' };
 if (cap != null) opts.caption = cap;
 if (isVideo) {
 opts.file = new CustomFile('video.mp4', mediaBuffer.length, '', mediaBuffer);
 opts.forceDocument = false;
 opts.attributes = [
 new Api.DocumentAttributeVideo({
 w: 0, h: 0, duration: 0, supportsStreaming: true,
 }),
 ];
 } else {
 opts.file = new CustomFile('photo.jpg', mediaBuffer.length, '', mediaBuffer);
 }
 return opts;
 };

 if (splitLongMedia) {
 const truncated = tgMessage.length > 4096 ? tgMessage.slice(0, 4093) + '...' : tgMessage;
 const sentText = await this.client.sendMessage(entity, {
 message: truncated,
 parseMode: 'md',
 linkPreview: false,
 });
 await this.client.sendFile(entity, {
 ...buildFileOpts(null),
 replyTo: sentText.id,
 });
 return { entity, messageId: sentText.id, isMedia: false, target };
 }

 const sentMedia = await this.client.sendFile(entity, buildFileOpts(caption));
 return { entity, messageId: sentMedia.id, isMedia: true, target };
 } else {
 const truncated = tgMessage.length > 4096 ? tgMessage.slice(0, 4093) + '...' : tgMessage;
 const sentMsg = await this.client.sendMessage(entity, {
 message: truncated,
 parseMode: 'md',
 });
 return { entity, messageId: sentMsg.id, isMedia: false, target };
 }
 }));

 const sentTelegramMessages = [];
 for (let i = 0; i < results.length; i++) {
 const r = results[i];
 if (r.status === 'fulfilled') {
 sentTelegramMessages.push(r.value);
 } else {
 const target = targets[i];
 console.error(` [TelegramForward] ${chatUsername} -> ${target} 전송 실패:`, r.reason?.message);
 this._telegramEntityCache.delete(target);
 }
 }
 return sentTelegramMessages;
 }

 setStatusBot(statusBot) {
 this.statusBot = statusBot;
 }

 getOperationalStatus() {
 const queueStats = typeof this.llamaService?.getQueueStats === 'function'
 ? this.llamaService.getQueueStats()
 : null;
 const aiProvider = this.getAiProviderStatus();

 return {
 telegramReady: this.isReady,
 telegramConnected: this._isTelegramConnected(),
 monitoredChannels: this.monitoredChannels.size,
 telegramTargets: this.telegramTargets.size,
 translationCacheSize: this._translationCache.size,
 aiProvider,
 aiBaseUrl: aiProvider.baseUrl || 'unknown',
 queueStats,
 };
 }

 _formatTokenSpeed(queueStats, preferredQueueKey = null) {
 if (!queueStats) return null;

 const queueMetrics = preferredQueueKey && queueStats.byQueue?.[preferredQueueKey]
 ? queueStats.byQueue[preferredQueueKey]
 : null;
 const source = queueMetrics || queueStats;
 const queueLabel = queueMetrics ? preferredQueueKey : queueStats.lastTimingQueueKey;
 const parts = [];
 if (Number.isFinite(source.lastTokensPerSecond)) {
 parts.push(`최근 ${source.lastTokensPerSecond} tok/s`);
 }
 if (Number.isFinite(source.avgTokensPerSecond)) {
 parts.push(`평균 ${source.avgTokensPerSecond} tok/s`);
 }
 if (Number.isFinite(source.lastPromptTokensPerSecond)) {
 parts.push(`프롬프트 ${source.lastPromptTokensPerSecond} tok/s`);
 }
 if (Number.isFinite(source.lastCompletionTokens)) {
 parts.push(`최근 출력 ${source.lastCompletionTokens}토큰`);
 }
 if (queueLabel) {
 parts.push(`큐 ${queueLabel}`);
 }

 return parts.length ? `토큰 속도: ${parts.join(', ')}` : null;
 }

 formatOperationalStatus() {
 const status = this.getOperationalStatus();
 const queueStats = status.queueStats;
 const tokenSpeedLine = this._formatTokenSpeed(queueStats);
 const queueLines = queueStats
 ? Object.entries(queueStats.queues)
 .sort(([a], [b]) => a.localeCompare(b))
 .map(([key, value]) => `${key}: active ${value.active}, pending ${value.pending}, concurrency ${value.concurrency}`)
 : [];

 return [
 '시스템 상태',
 `Telegram: ${status.telegramReady ? 'ready' : 'not ready'} / ${status.telegramConnected ? 'connected' : 'disconnected'}`,
 `AI Provider: ${status.aiProvider.provider}`,
 `AI Model: ${status.aiProvider.model}`,
 `AI API: ${status.aiBaseUrl}`,
 `번역 캐시: ${status.translationCacheSize}개`,
 `감시 채널: ${status.monitoredChannels}개`,
 `텔레그램 포워딩 대상: ${status.telegramTargets}개`,
 queueStats ? `LLM 요청: total ${queueStats.totalRequests}, done ${queueStats.completedRequests}, failed ${queueStats.failedRequests}` : null,
 queueStats ? `평균 대기/실행: ${queueStats.avgWaitMs}ms / ${queueStats.avgRunMs}ms` : null,
 tokenSpeedLine,
 queueLines.length ? `큐\n${queueLines.join('\n')}` : null,
 queueStats?.lastError ? `최근 오류: ${queueStats.lastError}` : null,
 ].filter(Boolean).join('\n');
 }

 formatQueueStatus() {
 const queueStats = typeof this.llamaService?.getQueueStats === 'function'
 ? this.llamaService.getQueueStats()
 : null;
 if (!queueStats) return 'LLM 큐 정보를 사용할 수 없습니다.';
 const tokenSpeedLine = this._formatTokenSpeed(queueStats);

 const lines = Object.entries(queueStats.queues)
 .sort(([a], [b]) => a.localeCompare(b))
 .map(([key, value]) => {
 const metrics = queueStats.byQueue[key] || {};
 const speed = Number.isFinite(metrics.lastTokensPerSecond)
 ? `, last ${metrics.lastTokensPerSecond} tok/s`
 : '';
 return `${key}: active ${value.active}, pending ${value.pending}, done ${metrics.completed || 0}, failed ${metrics.failed || 0}${speed}`;
 });

 return [
 'AI 큐 상태',
 `enabled: ${queueStats.enabled ? 'on' : 'off'}`,
 `total: ${queueStats.totalRequests}, done: ${queueStats.completedRequests}, failed: ${queueStats.failedRequests}`,
 `avg wait/run: ${queueStats.avgWaitMs}ms / ${queueStats.avgRunMs}ms`,
 tokenSpeedLine,
 lines.join('\n') || '활성 큐 없음',
 queueStats.lastError ? `최근 오류: ${queueStats.lastError}` : null,
 ].filter(Boolean).join('\n');
 }

 async _sendStatusReport(message) {
 if (!this.statusBot) return;
 try {
 await this.statusBot.sendAdminMessage(message);
 } catch (err) {
 console.error(` [StatusReport] 실패:`, err.message);
 }
 }

 async addChat(chatIdentifier) {
 try {
 const normalizedUsername = normalizeTelegramUsername(chatIdentifier);
 if (!normalizedUsername) return false;

 const cached = await this._joinAndCacheChannel(normalizedUsername);
 if (!cached) {
 console.error(` 채널을 찾을 수 없습니다: ${normalizedUsername}`);
 return false;
 }

 this.monitoredChannels.add(normalizedUsername);
 this.saveConfiguredChannels([...this.monitoredChannels]);
 console.log(` [TelegramBridge] 감시 채널 추가: ${normalizedUsername}`);
 
 return true;
 } catch (error) {
 console.error(' 채널 추가 실패:', error.message);
 return false;
 }
 }

 async removeChat(chatIdentifier) {
 try {
 const normalizedUsername = normalizeTelegramUsername(chatIdentifier);
 if (!normalizedUsername) return false;
 
 if (!this.monitoredChannels.has(normalizedUsername)) {
 console.log(` 제거할 채널이 없음: ${normalizedUsername}`);
 return false;
 }

 this.monitoredChannels.delete(normalizedUsername);
 this.saveConfiguredChannels([...this.monitoredChannels]);

 for (const [chatId, username] of this.chatIdToUsername.entries()) {
 if (username === normalizedUsername) {
 this.chatIdToUsername.delete(chatId);
 }
 }
 this.channelEntityCache.delete(normalizedUsername);
 console.log(` [TelegramBridge] 감시 채널 제거: ${normalizedUsername}`);

 return true;
 } catch (error) {
 console.error(' 채널 제거 실패:', error.message);
 return false;
 }
 }

 listChats() {
 return [...this.monitoredChannels].sort();
 }

 listTelegramTargets() {
 const lines = [];
 for (const [source, targets] of [...this.telegramTargets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
 for (const target of targets) {
 lines.push(`${source} -> ${target}`);
 }
 }
 return lines;
 }

 async stop() {
 this._clearReconnectTimers();
 this._clearChannelPollTimers();
 this._reconnectHandlerInitialized = false;
 if (this._entityRetryTimer) {
 clearTimeout(this._entityRetryTimer);
 this._entityRetryTimer = null;
 }
 if (this._cacheSaveTimer) {
 clearTimeout(this._cacheSaveTimer);
 this._cacheSaveTimer = null;
 }
 this._saveTranslationCache();
 this._pendingEntityChannels.clear();
 this._telegramEntityCache.clear();
 if (this._messageRetryTimers) {
 for (const timer of this._messageRetryTimers.values()) clearTimeout(timer);
 this._messageRetryTimers.clear();
 }
 if (this._messageProcessingQueue) {
 this._messageProcessingQueue.length = 0;
 }
 this._activeMessageProcessing = 0;
 this._processedMessageIds?.clear();
 this._lastSeenMessageId?.clear();

 if (this.client?.connected) {
 await this.client.disconnect();
 }
 this.isReady = false;
 }
}

function normalizeTelegramUsername(value) {
 if (!value) return null;
 const trimmed = String(value).trim();
 if (!trimmed) return null;
 return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

module.exports = TelegramBridge;
