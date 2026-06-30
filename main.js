const fs = require('fs');
const path = require('path');
const TelegramBridge = require('./utils/telegram-bridge');
const { initSharedLlamaService } = require('./services/llamaService');
const StatusBotService = require('./services/statusBotService');
const config = require('./config');

const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(__dirname, 'logs');
const PID_PATH = path.join(DATA_DIR, 'main.pid');

setupFileLogging();
const releaseInstanceLock = acquireSingleInstanceLock();

if (!config.telegramApiId || !config.telegramApiHash || !config.telegramPhoneNumber) {
    console.error('TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_PHONE_NUMBER must be configured.');
    process.exit(1);
}

if (!['local', 'localllm', 'llama', 'llama.cpp'].includes(String(config.openai.provider || 'openai').toLowerCase()) && !config.openai.apiKey) {
    console.error('OPENAI_API_KEY must be configured.');
    process.exit(1);
}

initSharedLlamaService(config.openai);

const telegramBridge = new TelegramBridge(
    Number(config.telegramApiId),
    config.telegramApiHash,
    config.telegramPhoneNumber,
    config.openai,
    config.telegramBridge
);

let statusBot = null;

bootstrap().catch(error => {
    console.error('Startup failed:', error);
    releaseInstanceLock();
    process.exit(1);
});

process.on('unhandledRejection', error => {
    console.error('Unhandled Promise Rejection:', error);
});

process.on('uncaughtException', error => {
    console.error('Uncaught Exception:', error);
    if (error?.code === 'EPIPE') return;
    process.exit(1);
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { telegramBridge };

async function bootstrap() {
    const started = await telegramBridge.start();
    if (!started) {
        throw new Error('Telegram bridge could not start.');
    }

    if (config.statusBotToken) {
        statusBot = new StatusBotService(config.statusBotToken, {
            bridge: telegramBridge,
            statusProvider: ({ compact } = {}) => compact
                ? telegramBridge.formatQueueStatus()
                : telegramBridge.formatOperationalStatus(),
        });
        telegramBridge.setStatusBot(statusBot);
        await statusBot.start();
        console.log('Status bot initialized.');
    } else {
        console.log('STATUS_BOT_TOKEN is not set. Configuration bot is disabled.');
    }

    console.log('Telegram news bot is ready.');
}

async function shutdown() {
    console.log('Shutting down the bot...');

    try {
        await telegramBridge.stop?.();
        statusBot?.stop?.();
    } finally {
        releaseInstanceLock();
        process.exit(0);
    }
}

function setupFileLogging() {
    try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        const outStream = fs.createWriteStream(path.join(LOG_DIR, 'bot.out.log'), { flags: 'a' });
        const errStream = fs.createWriteStream(path.join(LOG_DIR, 'bot.err.log'), { flags: 'a' });
        const patch = (method, stream) => {
            const original = console[method].bind(console);
            console[method] = (...args) => {
                stream.write(`[${new Date().toISOString()}] ${args.map(formatLogArg).join(' ')}\n`);
                try {
                    original(...args);
                } catch (error) {
                    if (error?.code !== 'EPIPE') throw error;
                }
            };
        };
        patch('log', outStream);
        patch('info', outStream);
        patch('warn', errStream);
        patch('error', errStream);
    } catch (_) {
    }
}

function acquireSingleInstanceLock() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
        const existing = fs.existsSync(PID_PATH)
            ? Number(String(fs.readFileSync(PID_PATH, 'utf8')).trim())
            : null;
        if (existing && existing !== process.pid && isProcessAlive(existing)) {
            console.error(`main.js is already running as PID ${existing}.`);
            process.exit(1);
        }
        if (fs.existsSync(PID_PATH)) fs.unlinkSync(PID_PATH);
        const fd = fs.openSync(PID_PATH, 'wx');
        fs.writeFileSync(fd, String(process.pid));
        fs.closeSync(fd);
    } catch (error) {
        console.error(`Failed to acquire single-instance lock: ${error.message}`);
        process.exit(1);
    }

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        try {
            if (fs.existsSync(PID_PATH) && String(fs.readFileSync(PID_PATH, 'utf8')).trim() === String(process.pid)) {
                fs.unlinkSync(PID_PATH);
            }
        } catch (_) {}
    };
    process.once('exit', release);
    return release;
}

function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (_) {
        return false;
    }
}

function formatLogArg(arg) {
    if (arg instanceof Error) return arg.stack || arg.message;
    if (typeof arg === 'string') return arg;
    try {
        return JSON.stringify(arg);
    } catch {
        return String(arg);
    }
}
