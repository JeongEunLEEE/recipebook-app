# 우리집 레시피북 (공개용 베타)

유튜브 보고 만든 요리를 둘이 함께 기록하는 레시피북이에요. 누구나 가입해서 자기 레시피북을 만들고, 짝꿍은 초대 코드로 같은 레시피북에 들어와요.

- 화면: Netlify (무료) — https://our-recipebook.netlify.app/ (main에 올리면 자동 반영)
- 가입·데이터·사진: Supabase (무료 플랜), **두 분이 쓰는 레시피북과 다른 새 프로젝트**
- 기능: 레시피(전체·해볼 것·확인 필요), 기록(요리일기·외식·기념), 우리 취향, 사진 업로드·썸네일 위치·회전, 짝꿍과 실시간 함께 쓰기
- AI 기능(사진 추정, 유튜브 본문 정리, 메뉴 추천)은 아직 꺼져 있어요.

## 구조 한눈에

| 표 | 내용 |
| --- | --- |
| `books` | 레시피북. 이름과 초대 코드 |
| `profiles` | 사람 ↔ 레시피북 연결, 표시 이름 |
| `docs` | 레시피·일기·외식 등 모든 기록 (레시피북별) |
| Storage `photos/<레시피북id>/` | 사진·영상 |

보안 규칙(RLS)으로 **자기 레시피북의 기록·사진만** 읽고 쓸 수 있어요.

## 처음 한 번만 하는 설정

### 1. 새 Supabase 프로젝트
1. https://supabase.com/dashboard → **New project**
2. 이름 `recipebook-app`, Region **Northeast Asia (Seoul)** → Create
   (두 분이 쓰는 `recipebook` 프로젝트와 섞이지 않게 꼭 새로 만들어요)

### 2. 데이터베이스 설정
1. **SQL Editor → + → Create a new snippet** (Logs query 아님)
2. `supabase/setup.sql` 내용을 전부 붙여넣고 **Run** → "Success"

### 3. 웹사이트에 연결
1. 프로젝트 화면 위쪽 **Connect** (또는 Project Settings → API Keys)
2. Project URL과 **publishable key**(`sb_publishable_...`)를 `config.js`에 넣기
   (Claude에게 보내 주면 넣어서 올려 드려요. secret 키는 넣지 않기)

### 4. 가입 설정
1. **Authentication → URL Configuration**
   - Site URL: `https://our-recipebook.netlify.app`
   - Redirect URLs: `https://our-recipebook.netlify.app/**`
   (가입 확인·비밀번호 재설정 메일의 링크가 이 주소로 돌아와요)
2. **Authentication → Sign In / Providers → Email**: 새 가입 허용(Allow new users to sign up)은 **켜 둔 상태**로 두기
3. 가입 확인 메일(Confirm email)은 켜 두는 걸 추천해요. Supabase 기본 메일은 한 시간에 보낼 수 있는 양이 적어서, 사용자가 늘면 Authentication → Emails에서 SMTP(메일 발송 서비스)를 연결해요.

### 5. Netlify 배포
1. Netlify에 GitHub로 가입 → Add new project → Import an existing project → GitHub → `recipebook-app`
2. 빌드 없음(Plain HTML), Address를 `our-recipebook`으로 → Start building
3. 이후 `main`에 올릴 때마다 자동 배포. GitHub Pages는 켜지 않아요(계정 이름이 주소에 보이지 않게).

### 6. 개인정보처리방침
`privacy.html`의 **[문의 이메일을 적어 주세요]**를 실제 연락처로 바꿔 주세요. 공개 전에 내용을 한 번 읽어 보고, 실제 운영 방식과 맞게 고쳐 주세요.

## 사용 흐름

1. 회원가입 → (확인 메일 링크 클릭) → 로그인
2. **레시피북 시작하기**: 내 이름 + 새 레시피북 만들기
3. 오른쪽 아래 **⚙ 설정 · 짝꿍 초대** → 초대 코드 복사해서 짝꿍에게 보내기
4. 짝꿍: 가입 → **초대 코드로 참여하기**에 코드 입력 → 같은 레시피북

## 운영 메모
- 탈퇴 요청이 오면: Supabase **Authentication → Users**에서 해당 사용자 삭제 → 그 사람만 쓰던 레시피북은 SQL로 `delete from books where id = '...'` (기록·사진 기록이 함께 지워져요. Storage의 `photos/<id>/` 폴더도 삭제)
- 사용량 확인: Supabase **Reports / Usage**
- 두 분 레시피북(`recipebook` 저장소)과 코드는 같은 뿌리라, 화면 개선은 양쪽에 같이 반영할 수 있어요.
