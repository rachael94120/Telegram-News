const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const input = require('input');
const fs = require('fs');
const path = require('path');

let config;
try {
 config = require('./config');
} catch (error) {
 console.error("Failed to load configuration.");
 process.exit(1);
}

const { telegramApiId, telegramApiHash } = config;

const SESSION_PATH = path.join(__dirname, 'data/telegram_session.txt');

const stringSession = new StringSession('');

(async () => {
 console.log(' 텔레그램 로그인을 시작합니다...');

 const client = new TelegramClient(stringSession, parseInt(telegramApiId), telegramApiHash, {
 connectionRetries: 5,
 });

 await client.start({
 phoneNumber: async () => await input.text('전화번호를 입력하세요 (국가번호 포함, 예: +821012345678):'),
 password: async () => await input.text('2단계 인증 비밀번호를 입력하세요:'),
 phoneCode: async () => await input.text('텔레그램으로 전송된 코드를 입력하세요:'),
 onError: (err) => console.error(err),
 });

 console.log(' 텔레그램에 성공적으로 연결되었습니다.');
 
 const sessionString = client.session.save();
 
 const dir = path.dirname(SESSION_PATH);
 if (!fs.existsSync(dir)) {
 fs.mkdirSync(dir, { recursive: true });
 }
 fs.writeFileSync(SESSION_PATH, sessionString);

 console.log(` 세션 파일 저장 완료: ${SESSION_PATH}`);
 console.log('이제 "npm start" 명령어로 봇을 시작할 수 있습니다.');

 await client.disconnect();
})();
