'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');

const ADMIN_STATE_PATH = path.join(__dirname, '../data/statusbot_admin.json');

class StatusBotService {
    constructor(botToken, opts = {}) {
        this.botToken = botToken;
        this.adminChatId = opts.adminChatId || this._loadAdminChatId();
        this.statusProvider = typeof opts.statusProvider === 'function' ? opts.statusProvider : null;
        this.bridge = opts.bridge || null;
        this._offset = 0;
        this._polling = false;
        this._pollInFlight = false;
        this._pollTimer = null;
        this._baseUrl = `https://api.telegram.org/bot${botToken}`;
    }

    _loadAdminChatId() {
        try {
            if (fs.existsSync(ADMIN_STATE_PATH)) {
                const data = JSON.parse(fs.readFileSync(ADMIN_STATE_PATH, 'utf8'));
                if (data.adminChatId) {
                    console.log(`[StatusBot] 저장된 관리자 로드: chatId ${data.adminChatId}`);
                    return data.adminChatId;
                }
            }
        } catch (error) {
            console.warn(`[StatusBot] 관리자 상태 로드 실패: ${error.message}`);
        }
        return null;
    }

    _saveAdminChatId() {
        try {
            const dir = path.dirname(ADMIN_STATE_PATH);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(ADMIN_STATE_PATH, JSON.stringify({ adminChatId: this.adminChatId }, null, 2) + '\n', 'utf8');
        } catch (error) {
            console.warn(`[StatusBot] 관리자 상태 저장 실패: ${error.message}`);
        }
    }

    async start() {
        if (this._polling) return;
        try {
            const me = await this._apiCall('getMe');
            console.log(`[StatusBot] 설정 봇 시작: @${me.username} (${me.first_name})`);
        } catch (error) {
            console.error(`[StatusBot] 봇 연결 실패: ${error.message}`);
            return;
        }

        if (!this.adminChatId) {
            console.log('[StatusBot] 관리자 chat ID 미설정 - 설정 봇에 /start를 보내면 등록됩니다.');
        }

        this._polling = true;
        this._poll();
    }

    stop() {
        this._polling = false;
        if (this._pollTimer) {
            clearTimeout(this._pollTimer);
            this._pollTimer = null;
        }
        console.log('[StatusBot] 설정 봇 중지');
    }

    setBridge(bridge) {
        this.bridge = bridge || null;
    }

    setStatusProvider(statusProvider) {
        this.statusProvider = typeof statusProvider === 'function' ? statusProvider : null;
    }

    async sendAdminMessage(text) {
        if (!this.adminChatId) {
            throw new Error('설정 봇 관리자 chat ID가 등록되지 않았습니다. 설정 봇에 /start를 먼저 보내세요.');
        }
        return this._sendMessage(this.adminChatId, text);
    }

    async _poll() {
        if (!this._polling) return;
        if (this._pollInFlight) return;

        try {
            this._pollInFlight = true;
            const updates = await this._apiCall('getUpdates', {
                offset: this._offset,
                timeout: 30,
                allowed_updates: JSON.stringify(['message']),
            });

            for (const update of updates) {
                this._offset = update.update_id + 1;
                if (update.message) await this._handleMessage(update.message);
            }
        } catch (error) {
            console.error(`[StatusBot] 폴링 오류: ${error.message}`);
        } finally {
            this._pollInFlight = false;
        }

        if (this._polling) {
            this._pollTimer = setTimeout(() => this._poll(), 100);
        }
    }

    async _handleMessage(msg) {
        const chatId = msg.chat.id;
        const from = msg.from || {};
        const senderName = [from.first_name, from.last_name].filter(Boolean).join(' ') || 'Unknown';
        const username = from.username ? `@${from.username}` : '';
        const text = String(msg.text || '').trim();

        if (text === '/start') {
            if (!this.adminChatId) {
                this.adminChatId = chatId;
                this._saveAdminChatId();
                console.log(`[StatusBot] 관리자 등록: ${senderName} ${username} (chatId: ${chatId})`);
            }

            await this._sendMessage(chatId, this._helpText());
            return;
        }

        if (text === '/help') {
            await this._sendMessage(chatId, this._helpText());
            return;
        }

        if (chatId !== this.adminChatId) {
            await this._sendMessage(chatId, '등록된 관리자만 사용할 수 있습니다.');
            return;
        }

        await this._executeAdminCommand(chatId, text);
    }

    async _executeAdminCommand(chatId, text) {
        const [command, ...args] = text.split(/\s+/);

        if (command === '/status' || command === '/queue') {
            await this._handleStatusCommand(chatId, command);
            return;
        }

        if (!this.bridge) {
            await this._sendMessage(chatId, 'Telegram bridge가 아직 연결되지 않았습니다.');
            return;
        }

        if (command === '/switch') {
            await this._handleSwitchCommand(chatId, args);
            return;
        }

        if (command === '/channels') {
            const channels = this.bridge.listChats();
            await this._sendMessage(chatId, channels.length ? channels.join('\n') : '등록된 감시 채널이 없습니다.');
            return;
        }

        if (command === '/addchannel') {
            const source = normalizeChannel(args[0]);
            if (!source) {
                await this._sendMessage(chatId, '사용법: /addchannel @source_channel');
                return;
            }
            const ok = await this.bridge.addChat(source);
            await this._sendMessage(chatId, ok ? `${source} 감시 채널을 추가했습니다.` : `${source} 채널 추가에 실패했습니다.`);
            return;
        }

        if (command === '/removechannel') {
            const source = normalizeChannel(args[0]);
            if (!source) {
                await this._sendMessage(chatId, '사용법: /removechannel @source_channel');
                return;
            }
            const ok = await this.bridge.removeChat(source);
            await this._sendMessage(chatId, ok ? `${source} 감시 채널을 제거했습니다.` : `${source} 채널이 등록되어 있지 않습니다.`);
            return;
        }

        if (command === '/forwards') {
            const lines = this.bridge.listTelegramTargets();
            await this._sendMessage(chatId, lines.length ? lines.join('\n') : '등록된 Telegram 전송 대상이 없습니다.');
            return;
        }

        if (command === '/addforward') {
            const source = normalizeChannel(args[0]);
            const target = args[1];
            if (!source || !target) {
                await this._sendMessage(chatId, '사용법: /addforward @source_channel @target_channel 또는 /addforward @source_channel -1001234567890');
                return;
            }
            this.bridge.addTelegramTarget(source, target);
            await this._sendMessage(chatId, `${source} -> ${target} 전송 대상을 추가했습니다.`);
            return;
        }

        if (command === '/removeforward') {
            const source = normalizeChannel(args[0]);
            const target = args[1];
            if (!source || !target) {
                await this._sendMessage(chatId, '사용법: /removeforward @source_channel @target_channel');
                return;
            }
            this.bridge.removeTelegramTarget(source, target);
            await this._sendMessage(chatId, `${source} -> ${target} 전송 대상을 제거했습니다.`);
            return;
        }

        await this._sendMessage(chatId, this._helpText());
    }

    async _handleStatusCommand(chatId, command) {
        if (!this.statusProvider) {
            await this._sendMessage(chatId, '상태 제공자가 아직 연결되지 않았습니다.');
            return;
        }
        try {
            const statusText = await this.statusProvider({ compact: command === '/queue' });
            await this._sendMessage(chatId, statusText || '상태 정보가 없습니다.');
        } catch (error) {
            await this._sendMessage(chatId, `상태 조회 실패: ${error.message}`);
        }
    }

    async _handleSwitchCommand(chatId, args) {
        const target = String(args[0] || '').trim().toLowerCase();
        if (!target || target === 'status') {
            const status = this.bridge.getAiProviderStatus();
            await this._sendMessage(chatId, [
                'AI provider 상태',
                `provider: ${status.provider}`,
                `model: ${status.model}`,
                `baseUrl: ${status.baseUrl}`,
                `label: ${status.publicModelLabel}`,
                '',
                '변경: /switch openai 또는 /switch local',
            ].join('\n'));
            return;
        }

        if (!['openai', 'local', 'localllm', 'llama'].includes(target)) {
            await this._sendMessage(chatId, '사용법: /switch openai 또는 /switch local');
            return;
        }

        const provider = target === 'openai' ? 'openai' : 'local';
        await this._sendMessage(chatId, `${provider} provider로 전환을 확인 중입니다...`);

        try {
            const status = await this.bridge.switchAiProvider(provider);
            await this._sendMessage(chatId, [
                'AI provider 전환 완료',
                `provider: ${status.provider}`,
                `model: ${status.model}`,
                `baseUrl: ${status.baseUrl}`,
                `label: ${status.publicModelLabel}`,
            ].join('\n'));
        } catch (error) {
            await this._sendMessage(chatId, `AI provider 전환 실패: ${error.message}`);
        }
    }

    _helpText() {
        return [
            'Telegram 설정 봇',
            '',
            '/status - 시스템 상태',
            '/queue - AI 큐 상태',
            '/switch status - 현재 AI provider 확인',
            '/switch openai - OpenAI API 사용',
            '/switch local - LocalLLM llama.cpp 사용',
            '/channels - 감시 중인 Telegram 채널 목록',
            '/addchannel @source_channel - 감시 채널 추가',
            '/removechannel @source_channel - 감시 채널 제거',
            '/forwards - 번역 메시지 전송 대상 목록',
            '/addforward @source_channel @target_channel - 전송 대상 추가',
            '/removeforward @source_channel @target_channel - 전송 대상 제거',
        ].join('\n');
    }

    async _sendMessage(chatId, text) {
        return this._apiCall('sendMessage', {
            chat_id: chatId,
            text,
            disable_web_page_preview: true,
        });
    }

    _apiCall(method, params = {}) {
        return new Promise((resolve, reject) => {
            const postData = JSON.stringify(params);
            const url = new URL(`${this._baseUrl}/${method}`);
            const timeoutMs = (params.timeout || 10) * 1000 + 10000;

            const req = https.request({
                method: 'POST',
                hostname: url.hostname,
                path: url.pathname,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(postData),
                },
            }, res => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        if (parsed.ok) {
                            resolve(parsed.result);
                        } else {
                            reject(new Error(`Telegram API: ${parsed.description || 'Unknown error'}`));
                        }
                    } catch (error) {
                        reject(new Error(`JSON parse error: ${error.message}`));
                    }
                });
            });

            req.setTimeout(timeoutMs, () => {
                req.destroy();
                reject(new Error(`Telegram API timeout: ${method}`));
            });

            req.on('error', reject);
            req.write(postData);
            req.end();
        });
    }
}

function normalizeChannel(value) {
    if (!value) return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

module.exports = StatusBotService;
