# 뉴스 시스템

기존의 채널에서 소스를 가져오던 채널들은 다음과 같습니다.


- @FinancialJuice
- @firstsquaw
- @WalterBloomberg
- @WatcherGuru
- @kobeissiletter_official
- @livesquaw
- @trad_fin

해당 채널들에 자신의 계정(API_ID, HASH, 번호 입력한)으로 입장하셔야합니다.


## 설치

```bash
npm install
```

## 환경 변수 설정

`.env.example`을 복사해 `.env` 파일을 만들고 값을 입력합니다.

```bash
copy .env.example .env
```

### 필수 항목

#### `TELEGRAM_API_ID`

Telegram 사용자 계정으로 채널 메시지를 읽기 위한 API ID입니다.

발급 방법:

1. `https://my.telegram.org`에 접속합니다.
2. 봇이 사용할 Telegram 계정의 전화번호로 로그인합니다.
3. `API development tools` 메뉴로 이동합니다.
4. 앱을 생성합니다.
5. 표시되는 `api_id` 숫자를 복사해 넣습니다.

```env
TELEGRAM_API_ID=12345678
```

#### `TELEGRAM_API_HASH`

`TELEGRAM_API_ID`와 함께 발급되는 API Hash입니다.

```env
TELEGRAM_API_HASH=0123456789abcdef0123456789abcdef
```

#### `TELEGRAM_PHONE_NUMBER`

Telegram API 세션을 만들 사용자 계정의 전화번호입니다. 국가번호를 포함해 공백 없이 입력합니다.

```env
TELEGRAM_PHONE_NUMBER=+821012345678
```

#### `OPENAI_API_KEY`

기본 번역 백엔드인 OpenAI API 키입니다.

발급 방법:

1. `https://platform.openai.com`에 로그인합니다.
2. API 키 메뉴에서 새 키를 생성합니다.
3. 생성된 키를 `.env`에 입력합니다.
4. 계정에 결제 수단과 사용 한도가 설정되어 있어야 합니다.

```env
OPENAI_API_KEY=sk-proj-...
```

#### `STATUS_BOT_TOKEN`

설정과 상태 확인에 사용할 Telegram 봇 토큰입니다.

발급 방법:

1. Telegram에서 `@BotFather`를 엽니다.
2. `/newbot`을 입력합니다.
3. 봇 이름과 username을 지정합니다.
4. BotFather가 발급한 토큰을 복사합니다.

```env
STATUS_BOT_TOKEN=1234567890:AAExampleTokenValue
```

처음 실행 후 설정 봇에게 `/start`를 보낸 Telegram 계정이 관리자로 등록됩니다. 관리자 정보는 `data/statusbot_admin.json`에 저장되며 Git에 포함하지 않습니다.

### 선택 항목

```env
AI_PROVIDER=openai
OPENAI_BASE_URL=https://api.openai.com
OPENAI_MODEL=gpt-4o-mini
OPENAI_PUBLIC_MODEL_LABEL=AI
TELEGRAM_STARTUP_BACKFILL_LIMIT=50
TELEGRAM_STARTUP_BACKFILL_HOURS=10
```

- `AI_PROVIDER`: 시작 시 사용할 AI provider입니다. 기본값은 `openai`입니다. `local`로 두면 시작부터 LocalLLM을 사용합니다.
- `OPENAI_BASE_URL`: OpenAI 호환 API 엔드포인트입니다.
- `OPENAI_MODEL`: OpenAI 번역 모델명입니다.
- `OPENAI_PUBLIC_MODEL_LABEL`: 상태 메시지에 표시할 OpenAI 라벨입니다.
- `TELEGRAM_STARTUP_BACKFILL_LIMIT`: 시작 시 복구할 누락 메시지 최대 개수입니다.
- `TELEGRAM_STARTUP_BACKFILL_HOURS`: 시작 시 몇 시간 이내의 누락 메시지만 복구할지 정합니다.

## Telegram 세션 생성

처음 한 번 사용자 계정 세션을 생성해야 합니다.

```bash
npm run login:telegram
```

실행 후 Telegram 인증 코드와 2단계 비밀번호가 필요할 수 있습니다. 완료되면 `data/telegram_session.txt`가 생성됩니다. 이 파일은 로그인 세션이므로 Git에 올리면 안 됩니다.

## 실행

```bash
npm start
```

## 설정 봇 명령어

`STATUS_BOT_TOKEN`으로 만든 Telegram 봇에게 `/start`를 보내 관리자 등록을 먼저 합니다.

- `/status`: 시스템 상태 확인
- `/queue`: AI 큐 상태 확인
- `/switch status`: 현재 AI provider 확인
- `/switch openai`: OpenAI API로 전환
- `/switch local`: llama.cpp LocalLLM으로 전환
- `/channels`: 감시 중인 Telegram 채널 목록
- `/addchannel @source_channel`: 감시 채널 추가
- `/removechannel @source_channel`: 감시 채널 제거
- `/forwards`: 번역 메시지 전송 대상 목록
- `/addforward @source_channel @target_channel`: 번역 결과 전송 대상 추가
- `/removeforward @source_channel @target_channel`: 전송 대상 제거

예시:

```text
/addchannel @news_source
/addforward @news_source @my_translated_news
/switch local
```

숫자 chat ID를 대상으로 쓸 수도 있습니다.

```text
/addforward @news_source -1001234567890
```

## LocalLLM 설정

LocalLLM은 llama.cpp의 OpenAI 호환 서버를 사용합니다. 봇은 기본적으로 OpenAI API로 시작하고, 관리자가 원할 때 `/switch local`로 LocalLLM을 사용합니다.

### 기본 모델

기본 LocalLLM 모델명은 `gemma4-e4b`입니다.

```env
LOCAL_LLM_MODEL=gemma4-e4b
LOCAL_LLM_PUBLIC_MODEL_LABEL=LocalLLM Gemma4 E4B
```

llama.cpp 서버의 모델명 응답과 정확히 맞출 필요는 없지만, 운영 중 어떤 모델을 쓰는지 알아보기 쉽게 실제 모델명에 맞춰 두는 것을 권장합니다.

### LocalLLM 환경 변수

```env
LOCAL_LLM_BASE_URL=http://127.0.0.1:8080
LOCAL_LLM_MODEL=gemma4-e4b
LOCAL_LLM_PUBLIC_MODEL_LABEL=LocalLLM Gemma4 E4B
LOCAL_LLM_API_KEY=
```

- `LOCAL_LLM_BASE_URL`: llama.cpp 서버 주소입니다. `/v1`은 붙이지 않습니다.
- `LOCAL_LLM_MODEL`: llama.cpp OpenAI 호환 API에 전달할 모델명입니다.
- `LOCAL_LLM_PUBLIC_MODEL_LABEL`: 상태 리포트에 표시할 이름입니다.
- `LOCAL_LLM_API_KEY`: 로컬 서버가 API 키를 요구할 때만 입력합니다. 일반적인 로컬 llama.cpp 서버라면 비워둡니다.

### llama.cpp 서버 실행 예시

llama.cpp를 빌드한 뒤 GGUF 모델 파일을 준비합니다. 예시는 Windows PowerShell 기준입니다.

```powershell
.\llama-server.exe `
  -m C:\models\gemma4-e4b.gguf `
  --host 127.0.0.1 `
  --port 8080 `
  -c 8192
```

서버가 정상 실행되면 다음 주소가 열려 있어야 합니다.

```text
http://127.0.0.1:8080/v1/models
http://127.0.0.1:8080/v1/chat/completions
```

봇은 `/switch local`을 실행할 때 `/v1/models`로 health check를 먼저 수행합니다. 연결에 실패하면 LocalLLM으로 바꾸지 않고 기존 provider를 유지합니다.

### AI provider 전환

현재 상태 확인:

```text
/switch status
```

LocalLLM으로 전환:

```text
/switch local
```

OpenAI로 복귀:

```text
/switch openai
```

전환은 런타임에만 적용됩니다. 봇을 재시작하면 `.env`의 `AI_PROVIDER` 값으로 다시 시작합니다.

### 팁

- LocalLLM 서버를 먼저 켠 뒤 `/switch local`을 실행하세요.
- LocalLLM이 느리면 `OPENAI_TIMEOUT_MS`를 늘리는 것이 좋습니다.
- 품질이 낮으면 다시 `/switch openai`로 즉시 복귀할 수 있습니다.
- LocalLLM 사용 중에도 번역 품질 보정 로직과 캐시는 동일하게 동작합니다.

## 검사

```bash
npm run check
```

## 런타임 파일

다음 파일은 실행 중 생성되며 Git에 포함하지 않습니다.

- `.env`
- `node_modules/`
- `logs/`
- `data/telegram_session.txt`
- `data/statusbot_admin.json`
- SQLite DB 파일
- 번역 캐시
