# 회의록 앱 설치 안내 (무료 구성)

휴대폰으로 회의를 녹음하면 서버가 음성 인식을 거쳐 회의록을 만들고, 검토 후 참석자에게 메일로 보내는 앱입니다.
커핑 노트와 같은 방식(GitHub Pages 웹페이지 + Supabase)이고, 휴대폰 홈 화면에 추가해서 씁니다.

음성 인식과 회의록 작성은 Groq 무료 플랜, 메일은 Gmail, 서버는 Supabase 무료 플랜을 씁니다. 결제 수단을 등록하지 않으므로 비용이 나가지 않습니다.
유료 구성(CLOVA Speech + Claude, 화자 구분 지원)은 커밋 `d0f68e7`(GitHub 저장소 → Commits에서 "Supabase 프로젝트 연결 정보 입력")에 그대로 남아 있습니다.

## 무료 구성의 한계

| 항목 | 내용 |
|---|---|
| 화자 구분 | 없음. 녹취록에 누가 말했는지 표시되지 않고, 회의록의 담당자는 대화에서 이름이 언급된 경우에만 채워집니다 |
| 처리 시간 | 1시간 이하 회의는 보통 10분 안팎. 그보다 길면 무료 한도가 풀릴 때까지 기다리며 진행해 1시간 이상 걸릴 수 있습니다 |
| 하루 처리량 | 음성 인식 하루 약 4시간 분량, 시간당 약 1시간 분량. 회의록 작성은 하루 토큰 한도 기준 1시간 회의 4~5건 정도(추정) |
| 인식·정리 품질 | 유료 구성보다 낮을 수 있습니다. 용어집을 채우면 고유명사 인식이 나아집니다 |
| 서버 휴면 | Supabase 무료 프로젝트는 일주일 동안 쓰지 않으면 일시 정지될 수 있습니다. 대시보드에서 Restore를 누르면 다시 켜집니다 |

한도에 걸리면 앱 화면에 "무료 사용량 한도에 걸려 잠시 기다리는 중입니다. HH:MM쯤 이어서 진행합니다."가 뜨고, 그 시각에 자동으로 이어집니다.

## 준비물

| 준비물 | 어디서 | 넣는 곳 |
|---|---|---|
| Supabase 프로젝트 주소·Publishable key | supabase.com | `config.js` (공개되어도 되는 값) |
| Groq API 키 | console.groq.com | Supabase Edge Function Secrets |
| Gmail 앱 비밀번호 | Google 계정 보안 설정 | Supabase Edge Function Secrets |

- 비밀 키(Groq, Gmail)는 Supabase의 Secrets 화면에만 넣습니다. `config.js`나 채팅창에는 붙여 넣지 마세요.
- 메뉴 이름은 각 서비스가 화면을 바꾸면서 조금씩 달라질 수 있습니다. 비슷한 이름을 찾아 누르면 됩니다.

현재 프로젝트(`wyghnenvkqgtgdxnqatf`)는 1~4단계와 6-1단계가 이미 끝나 있습니다. 남은 것은 5단계, 6-2단계, 7·8단계입니다.

## 1단계. Supabase 새 프로젝트 만들기

1. supabase.com에 로그인 → New project.
2. 이름은 `meeting`, Region은 Northeast Asia (Seoul), DB 비밀번호는 자동 생성으로 두고 만듭니다.
3. 화면 위쪽 Connect 버튼을 눌러 두 값을 메모장에 복사해 둡니다.
   - 주소: `https://`로 시작하고 `.supabase.co`로 끝나는 값
   - Publishable key: `sb_publishable_`로 시작하는 값

## 2단계. 표와 권한 만들기

1. 왼쪽 메뉴 SQL Editor를 엽니다.
2. 이 저장소의 `setup.sql` 파일 전체를 붙여 넣습니다.
3. 맨 아래 "스케줄러" 부분의 프로젝트 주소 두 군데를 1단계 주소로 바꿉니다.
4. Run을 누르고 Success가 나오면 됩니다.

## 3단계. 로그인 계정 만들고 회원가입 막기

1. Authentication → Users → Add user → Create new user. Auto Confirm User를 체크하고 만듭니다.
2. Authentication → Sign In / Providers에서 Allow new users to sign up 스위치를 끄고 Save.

2번을 하지 않으면 주소를 아는 누구나 가입해서 무료 한도를 써 버릴 수 있습니다.

## 4단계. config.js 고치기

```js
window.MEETING_CONFIG = {
  url: 'https://abcdefgh.supabase.co',
  anonKey: 'sb_publishable_xxxxxxxx'
};
```

## 5단계. 외부 서비스 키 준비

### 5-1. Groq API 키 (음성 인식·회의록 작성)

1. console.groq.com 에 들어가 Google 계정 등으로 가입합니다. 결제 수단은 등록하지 않습니다(무료 플랜).
2. API Keys → Create API Key → 이름에 `meeting` 입력 → Submit.
3. `gsk_`로 시작하는 키가 나오면 복사합니다. 한 번만 보이므로 바로 6-2단계에 넣습니다.
4. Settings → Data Controls에서 Zero Data Retention을 켭니다. 켜 두면 Groq가 회의 음성과 내용을 저장하지 않습니다.

Groq 공식 안내 기준으로 입력 데이터는 모델 학습에 쓰이지 않습니다. 무료 플랜 한도는 console.groq.com의 Limits 화면에서 확인할 수 있습니다.

### 5-2. Gmail 앱 비밀번호 (메일 발송)

회의록은 이 Gmail 주소에서 참석자에게 발송됩니다.

1. Google 계정 → 보안 → 2단계 인증을 켭니다.
2. myaccount.google.com/apppasswords 에서 앱 이름을 `회의록`으로 입력하고 만들기.
3. 나오는 16자리 비밀번호를 복사합니다. 평소 Gmail 비밀번호가 아니라 이 16자리를 씁니다.

## 6단계. 서버 함수

### 6-1. 함수 올리기

1. Edge Functions → Deploy a new function → Via Editor, 함수 이름 `meeting`.
2. `supabase/functions/meeting/index.ts` 파일 전체를 붙여 넣고 Deploy function.
3. 함수 상세 화면에서 JWT 검증 스위치(Verify JWT)를 끄고 저장합니다. 스케줄러가 로그인 없이 부르기 때문이고, 메일 발송과 연결 점검은 함수 안에서 로그인 여부를 직접 확인합니다.

### 6-2. 비밀값 넣기

Edge Functions → Secrets에서 아래 3개를 하나씩 추가합니다. Name은 정확히 이대로 씁니다.

| Name | Value |
|---|---|
| `GROQ_API_KEY` | Groq API 키 (`gsk_`로 시작) |
| `GMAIL_USER` | 보내는 Gmail 주소 (예: `abc@gmail.com`) |
| `GMAIL_APP_PASSWORD` | Gmail 앱 비밀번호 16자리 |

선택 항목(넣지 않으면 기본값)

| Name | 기본값 | 설명 |
|---|---|---|
| `GROQ_STT_MODELS` | `whisper-large-v3,whisper-large-v3-turbo` | 음성 인식 모델. 앞 모델이 한도에 걸리면 다음 모델로 |
| `GROQ_LLM_MODEL` | `openai/gpt-oss-120b` | 회의록 작성 모델 |
| `GROQ_REASONING` | `medium` | 회의록 작성 시 추론 강도(low/medium/high) |
| `CHUNK_SECONDS` | `600` | 음성 인식에 한 번에 보내는 길이(초) |
| `MAP_CHARS` | `4500` | 회의록 작성 때 녹취록을 나누는 글자 수 |
| `RETENTION_DAYS` | `30` | 녹음 파일 보관 일수 |

## 7단계. 웹페이지 주소 만들기 (GitHub Pages)

1. GitHub에서 이 저장소 → Settings → Pages.
2. Branch를 main, 폴더는 / (root)로 두고 Save.
3. 1~2분 뒤 `https://내아이디.github.io/meeting-minutes/` 주소가 나옵니다.

## 8단계. 휴대폰에 설치하고 점검하기

1. 휴대폰 브라우저로 7단계 주소를 엽니다.
   - 아이폰: Safari → 공유 버튼 → 홈 화면에 추가
   - 안드로이드: Chrome → 오른쪽 위 메뉴 → 홈 화면에 추가
2. 3단계 계정으로 로그인합니다.
3. 설정 → 연결 점검. 모든 줄이 OK면 설치 완료입니다.
4. 점검 메일 나에게 보내기를 눌러 Gmail로 메일이 오는지 확인합니다.
5. 처음 녹음할 때 마이크 권한을 허용합니다.

## 실제 사용 전 확인

| 확인 | 방법 | 정상 |
|---|---|---|
| 녹음 형식 | 설정 화면 맨 아래 "녹음 형식" | `audio/mp4` 또는 `audio/webm`으로 시작 |
| 긴 녹음 | 화면을 켠 채로 30분 이상 녹음 | 중단 경고 없이 끝남 |
| 중단 복구 | 녹음 중 다른 앱으로 잠깐 넘어갔다 돌아오기 | "이어서 녹음" 버튼이 뜨고, 누르면 이어짐 |
| 음성 인식 | 5분 정도 실제 대화를 녹음해 회의록 생성 | 녹취록 시간 표시가 실제 흐름과 맞고, 내용이 알아볼 만함 |
| 메일 | 내 주소를 참석자로 넣고 발송 | 회의록 본문 + 녹취록 첨부 파일 도착 |

## 쓰는 법 요약

1. 새 회의 녹음 → 회의명, 참석자(이름·메일) 입력 → 녹음 시작
2. 녹음 중에는 화면을 켠 채로 둡니다. 녹음은 1분마다 서버로 자동 저장됩니다.
3. 녹음 종료 → 앱을 닫아도 서버에서 음성 인식과 회의록 작성이 진행됩니다.
4. 목록에 "검토 대기"가 뜨면 열어서 내용과 받는 사람을 확인·수정
5. 참석자에게 메일 보내기

용어집(설정 화면)에 거래처명, 원두명, 메뉴명, 사람 이름을 적어 두면 인식률이 올라갑니다. 음성 인식에는 앞쪽 200자 안의 단어만 힌트로 쓰이므로 중요한 단어를 위에 적으세요. 회의록 작성에는 전체가 쓰입니다.

## 문제가 생겼을 때

| 증상 | 확인할 것 |
|---|---|
| 첫 화면에 "config.js에 … 들어가지 않았습니다" | 4단계 값, main 브랜치에 올라갔는지 |
| 로그인이 안 됨 | 3단계에서 Auto Confirm User를 체크했는지 |
| 연결 점검에서 "서버함수 연결 실패" | 함수 이름이 `meeting`인지, JWT 검증 스위치를 껐는지 |
| 연결 점검 Groq 줄 "API 키가 올바르지 않습니다" | `GROQ_API_KEY` 값 앞뒤 공백, 키를 삭제하지 않았는지 |
| "무료 사용량 한도" 안내가 오래 지속 | 정상 동작입니다. 표시된 시각에 이어집니다. 하루 한도를 넘기면 다음 날 이어집니다 |
| "음성 인식 실패" 오류 | 오류 화면의 메시지. 대부분 녹음 파일이 비었거나 형식 문제입니다 |
| "Gmail 주소 또는 앱 비밀번호가 올바르지 않습니다" | 앱 비밀번호 16자리를 넣었는지 |
| 앱이 아예 응답하지 않음 | Supabase 대시보드에서 프로젝트가 Paused인지. 그렇다면 Restore |
| 그 외 오류 | 오류 메시지와 Supabase → Edge Functions → meeting → Logs 내용을 클로드에게 보여 주세요 |

## 개발자용

- 서버 함수 테스트: `cd supabase/functions/meeting && deno test --allow-env --allow-net --allow-read --allow-sys index_test.ts`
- CLI 배포: `npx supabase functions deploy meeting --project-ref 프로젝트ID --use-api` (`supabase/config.toml`에 JWT 검증 끔 설정)
- 처리 단계: recording → uploaded → submitting ⇄ transcribing → transcribed ⇄ summarizing → review → sending → sent. 상태를 조건부로 바꿔 잠그므로 스케줄러와 앱이 동시에 불러도 두 번 처리되지 않습니다.
- 음성 인식: 녹음(조각 단위 MP4/WebM)을 파일 머리(init)와 조각으로 나눠 약 10분 단위로 Whisper에 보냅니다. 진행 위치(`done_bytes`)를 저장하므로 한도에 걸려도 이어서 합니다.
- 회의록 작성: 무료 플랜의 분당 토큰 한도 때문에 긴 녹취록은 부분별 정리(map) 후 합치기(reduce)로 처리하고, 단계 사이에 약 1분씩 쉽니다(`meetings.work`, `next_try_at`).
