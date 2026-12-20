// 실행: deno test --allow-env --allow-net --allow-read index_test.ts
// 가짜 Supabase(PostgREST·Storage)와 가짜 Groq 서버를 띄워 전체 흐름을 검사한다.
const PORT = 54329;
Deno.env.set("MEETING_TEST", "1");
Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${PORT}`);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test");
Deno.env.set("GROQ_API_KEY", "test-key");
Deno.env.set("GROQ_BASE_URL", `http://127.0.0.1:${PORT}/groq`);

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import nodemailer from "npm:nodemailer@10.6.7";
import { SMTPServer } from "npm:smtp-server@3.14.0";

const m = await import("./index.ts");
const here = new URL(".", import.meta.url).pathname;
const fixture = (kind: "mp4" | "webm") => [0, 1, 2, 3, 4, 5, 6].map((i) => new Uint8Array(Deno.readFileSync(`${here}testdata/${kind}_p0000${i}.bin`)));
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

const minutes = {
  summary: "원두 발주 주기를 주 2회로 바꾸기로 함.",
  agenda: [{ title: "원두 재고", points: ["에티오피아 재고 3kg <부족>", "케냐 소진 예상"] }],
  decisions: ["발주를 화·금 주 2회로 변경"],
  pending: ["디카페인 원두 교체 여부"],
  action_items: [{ task: "거래처에 발주 일정 변경 통보", owner: "김민수", due: "2026-12-22(월)" }],
  next_meeting: "",
};
const meeting = {
  id: "00000000-0000-0000-0000-000000000001",
  owner: "u1",
  title: "주간 운영 회의",
  started_at: "2026-12-18T05:00:00Z",
  ended_at: "2026-12-18T06:02:00Z",
  attendees: [{ name: "김민수", email: "minsu@example.com" }, { name: "", email: "lee@example.com" }],
  status: "review",
  attempts: 0,
  speaker_names: {},
  minutes,
  work: null,
};

// ───────────── 가짜 Supabase + 가짜 Groq ─────────────
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
const db: Record<string, Row[]> = { meetings: [], meeting_segments: [], settings: [] };
const files = new Map<string, Uint8Array<ArrayBuffer>>();
// deno-lint-ignore no-explicit-any
const groq: { stt: any[]; chat: any[]; sttQueue: ((model: string) => Response | null)[]; chatQueue: (() => Response)[] } = {
  stt: [],
  chat: [],
  sttQueue: [],
  chatQueue: [],
};

function cond(row: Row, col: string, op: string, val: string): boolean {
  const v = row[col];
  if (op === "eq") return String(v) === val;
  if (op === "is") return val === "null" ? v == null : String(v) === val;
  if (op === "in") return val.replace(/^\(|\)$/g, "").split(",").map((x) => x.replace(/^"|"$/g, "")).includes(String(v));
  if (op === "lt") return v != null && String(v) < val;
  if (op === "lte") return v != null && String(v) <= val;
  throw new Error(`filter ${op}`);
}
function filterRows(rows: Row[], params: URLSearchParams): Row[] {
  let out = rows;
  for (const [k, raw] of params) {
    if (["select", "order", "limit", "offset", "columns"].includes(k)) continue;
    if (k === "or") {
      const alts = raw.replace(/^\(|\)$/g, "").split(",").map((x) => {
        const [col, op, ...rest] = x.split(".");
        return [col, op, rest.join(".")];
      });
      out = out.filter((r) => alts.some(([c, o, v]) => cond(r, c, o, v)));
      continue;
    }
    const i = raw.indexOf(".");
    out = out.filter((r) => cond(r, k, raw.slice(0, i), raw.slice(i + 1)));
  }
  const order = params.get("order");
  if (order) {
    const [col, dir] = order.split(".");
    out = [...out].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0) * (dir === "desc" ? -1 : 1));
  }
  const limit = params.get("limit");
  return limit ? out.slice(0, Number(limit)) : out;
}
function pickCols(r: Row, select: string | null): Row {
  if (!select || select === "*") return { ...r };
  return Object.fromEntries(select.split(",").map((c) => [c, r[c] ?? null]));
}
function rest(req: Request, table: string, params: URLSearchParams, body: Row | null): Response {
  const rows = db[table] ?? (db[table] = []);
  const single = (req.headers.get("accept") ?? "").includes("vnd.pgrst.object");
  const respond = (out: Row[]) => {
    if (single) {
      if (out.length !== 1) {
        return Response.json({
          code: "PGRST116",
          message: "JSON object requested, multiple (or no) rows returned",
          details: `The result contains ${out.length} rows`,
        }, { status: 406 });
      }
      return Response.json(out[0]);
    }
    return Response.json(out);
  };
  if (req.method === "GET") return respond(filterRows(rows, params).map((r) => pickCols(r, params.get("select"))));
  if (req.method === "PATCH") {
    const hit = filterRows(rows, params);
    for (const r of hit) Object.assign(r, body, { updated_at: new Date().toISOString() });
    if (!(req.headers.get("prefer") ?? "").includes("return=representation")) return new Response(null, { status: 204 });
    return respond(hit.map((r) => pickCols(r, params.get("select"))));
  }
  throw new Error(`${req.method} ${table}`);
}
function storage(path: string, body: Row | null): Response {
  if (path === "/storage/v1/object/list/recordings") {
    const prefix = String(body?.prefix ?? "").replace(/\/?$/, "/");
    const names = [...files.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)).filter((n) => !n.includes("/")).sort();
    return Response.json(names.map((name) => ({ name, id: name, metadata: {} })));
  }
  const key = decodeURIComponent(path.replace(/^\/storage\/v1\/object\/(authenticated\/)?recordings\//, ""));
  const f = files.get(key);
  return f ? new Response(f) : Response.json({ error: "not found" }, { status: 404 });
}
const chat = (content: unknown) =>
  Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }], usage: { total_tokens: 1 } });
const rateLimited = (sec = 30) => new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429, headers: { "retry-after": String(sec) } });
const server = Deno.serve({ port: PORT, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const url = new URL(req.url);
  if (url.pathname === "/groq/audio/transcriptions") {
    const fd = await req.formData();
    const model = String(fd.get("model"));
    const file = fd.get("file") as File;
    groq.stt.push({ model, size: file.size, name: file.name, prompt: fd.get("prompt"), language: fd.get("language") });
    const next = groq.sttQueue.shift();
    const r = next?.(model);
    if (r) return r;
    const n = groq.stt.length;
    return Response.json({ duration: 2.0, segments: [{ start: 0.2, end: 1.5, text: ` 발언 ${n}`, no_speech_prob: 0.01, avg_logprob: -0.2 }] });
  }
  if (url.pathname === "/groq/chat/completions") {
    groq.chat.push(await req.json());
    const next = groq.chatQueue.shift();
    return next ? next() : chat(minutes);
  }
  if (url.pathname === "/groq/models") return Response.json({ data: [{ id: "openai/gpt-oss-120b" }, { id: "whisper-large-v3" }] });
  const text = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;
  if (url.pathname.startsWith("/rest/v1/")) return rest(req, url.pathname.slice(9), url.searchParams, body);
  if (url.pathname.startsWith("/storage/v1/")) return storage(url.pathname, body);
  return new Response("?", { status: 404 });
});

function seed(kind: "mp4" | "webm", status = "uploaded") {
  const id = crypto.randomUUID();
  db.meetings.push({
    id,
    owner: "u1",
    title: "주간 운영 회의",
    started_at: "2026-12-18T05:00:00.000Z",
    ended_at: "2026-12-18T05:30:00.000Z",
    attendees: [{ name: "김민수", email: "minsu@example.com" }],
    status,
    attempts: 0,
    speaker_names: {},
    minutes: null,
    work: null,
    next_try_at: null,
    locked_until: null,
    error: null,
    retry_status: null,
    updated_at: new Date().toISOString(),
  });
  db.meeting_segments.push({
    meeting_id: id,
    seg: 0,
    offset_ms: 0,
    mime: kind === "mp4" ? "audio/mp4;codecs=opus" : "audio/webm;codecs=opus",
    status: "recording",
    transcript: null,
    done_bytes: 0,
    audio_ms: 0,
    error: null,
  });
  fixture(kind).forEach((p, i) => files.set(`u1/${id}/s000/p0000${i}.${kind === "mp4" ? "m4a" : "webm"}`, p));
  return id;
}
const get = (id: string) => db.meetings.find((x) => x.id === id)!;
const seg = (id: string) => db.meeting_segments.find((x) => x.meeting_id === id)!;
/** 대기 시간을 건너뛰고 tick을 최대 n번 돌린다 */
async function ticks(id: string, n: number, stopAt = "review") {
  for (let i = 0; i < n && get(id).status !== stopAt; i++) {
    get(id).next_try_at = null;
    await m._internal.tick();
  }
}

// ───────────── 단위 검사 ─────────────

Deno.test("Whisper 결과: 회의 시작 기준 시간, 조용한 구간의 지어낸 문장·반복 제거", () => {
  const raw = [
    { start: 1.2, end: 3.5, text: " 입장료가 얼마예요?", no_speech_prob: 0.02, avg_logprob: -0.3 },
    { start: 3.5, end: 4, text: " 입장료가 얼마예요?", no_speech_prob: 0.02, avg_logprob: -0.3 },
    { start: 5, end: 9, text: "시청해 주셔서 감사합니다.", no_speech_prob: 0.4, avg_logprob: -0.5 },
    { start: 9, end: 12, text: "음...", no_speech_prob: 0.9, avg_logprob: -1.2 },
    { start: 12, end: 13, text: "5천 원이에요", no_speech_prob: 0.05, avg_logprob: -0.2 },
  ];
  assertEquals(m.compactWhisper(raw, 60000), [
    { s: 61200, e: 63500, spk: "", t: "입장료가 얼마예요?" },
    { s: 72000, e: 73000, spk: "", t: "5천 원이에요" },
  ]);
});

Deno.test("녹취록: 화자 없는 줄과 예전 화자 줄을 함께 쓴다", () => {
  const rows = [
    { seg: 1, transcript: [{ s: 3_600_000, e: 3_601_000, spk: "", t: "이어서 말하면" }] },
    { seg: 0, transcript: [{ s: 5_000, e: 6_000, spk: "1", t: "시작합니다" }] },
  ];
  assertEquals(m.buildTranscript(rows, { "1-1": "김민수" }).split("\n"), ["[00:00:05] 김민수: 시작합니다", "[01:00:00] 이어서 말하면"]);
});

Deno.test("녹취록 나누기와 용어집 힌트", () => {
  assertEquals(m.splitTranscript("가나다\n라마바\n사아자", 8), ["가나다\n라마바", "사아자"]);
  assertEquals(m.glossaryTerms("에티오피아 구지\n콜드브루, 샷\n크래프톤|크래프톤\n\n에티오피아 구지"), ["에티오피아 구지", "콜드브루", "크래프톤"]);
  assertEquals(m.whisperPrompt("에티오피아 구지\n콜드브루"), "에티오피아 구지, 콜드브루");
  assert(m.whisperPrompt(Array.from({ length: 80 }, (_, i) => `단어${i}`).join("\n")).length <= 200);
});

Deno.test("실제 휴대폰 녹음(MP4·WebM)을 머리+조각으로 나누고 시각을 읽는다", () => {
  for (const kind of ["mp4", "webm"] as const) {
    const b = join(fixture(kind));
    const s = kind === "mp4" ? m.splitMp4(b)! : m.splitWebm(b)!;
    assert(s, kind);
    assertEquals(s.units.length, 7, kind);
    assertEquals(s.units[0][0], s.init.length);
    assertEquals(s.units.at(-1)![1], b.length);
    assertEquals(s.times[0], 0);
    for (let i = 1; i < s.times.length; i++) assert(s.times[i]! > s.times[i - 1]!, `${kind} 시각 증가`);
    // 덩어리로 묶어도 경계가 조각 경계와 같고 빈틈이 없다
    const plan = m.planChunks(b, kind === "mp4" ? "audio/mp4" : "audio/webm", 7, 60);
    assert(plan.ranges.length >= 3, `${kind} 덩어리 수 ${plan.ranges.length}`);
    for (let i = 1; i < plan.ranges.length; i++) assertEquals(plan.ranges[i][0], plan.ranges[i - 1][1]);
    assertEquals(plan.startMs.length, plan.ranges.length);
    assertEquals(plan.startMs[0], 0);
  }
  // 나눌 수 없는 형식은 한 덩어리로
  assertEquals(m.planChunks(new Uint8Array(1000), "audio/ogg", 1, 600).ranges, [[0, 1000]]);
});

Deno.test("한국 시간으로 일시를 쓴다", () => {
  assertEquals(m.fmtDate("2026-12-18T05:00:00Z"), "2026-12-18(금) 14:00");
  assertEquals(m.fmtRange("2026-12-18T05:00:00Z", "2026-12-18T06:02:00Z"), "2026-12-18(금) 14:00 ~ 15:02 (62분)");
  assertEquals(m.mailSubject(meeting), "[회의록] 주간 운영 회의 (2026-12-18(금))");
});

Deno.test("메일 본문은 HTML을 이스케이프하고 모든 항목을 담는다", () => {
  const html = m.mailHtml(meeting, minutes, "이종원");
  assertStringIncludes(html, "에티오피아 재고 3kg &lt;부족&gt;");
  for (const s of ["요약", "결정 사항", "보류 · 추가 검토", "실행 항목", "거래처에 발주 일정 변경 통보", "김민수, lee@example.com"]) {
    assertStringIncludes(html, s);
  }
  assert(!html.includes("다음 회의"));
  assertStringIncludes(m.mailText(meeting, minutes), "- 거래처에 발주 일정 변경 통보 / 김민수 / 2026-12-22(월)");
});

Deno.test("구조화 출력 스키마: 모든 객체가 필수 항목과 additionalProperties=false를 갖춘다", () => {
  // deno-lint-ignore no-explicit-any
  const walk = (s: any) => {
    if (s.type === "object") {
      assertEquals(s.additionalProperties, false);
      assertEquals([...s.required].sort(), Object.keys(s.properties).sort());
      Object.values(s.properties).forEach(walk);
    }
    if (s.type === "array") walk(s.items);
  };
  walk(m.MINUTES_SCHEMA);
});

Deno.test("메일 주소 검사와 파일 확장자", () => {
  assert(m.isEmail(" a.b@krafton.com "));
  assert(!m.isEmail("a@b"));
  assertEquals(m.extFor("audio/mp4;codecs=opus"), "m4a");
  assertEquals(m.extFor("audio/webm;codecs=opus"), "webm");
  assertEquals(m.segFolder("u", "mid", 2), "u/mid/s002");
});

Deno.test("요청 처리: CORS, 로그인 없는 발송 거부, 모르는 요청", async () => {
  const opt = await m.handler(new Request("http://x/meeting", { method: "OPTIONS" }));
  assertEquals(opt.headers.get("Access-Control-Allow-Origin"), "*");
  const send = await m.handler(new Request("http://x/meeting", { method: "POST", body: JSON.stringify({ action: "send", meeting_id: "x" }) }));
  assertEquals(send.status, 401);
  const bad = await m.handler(new Request("http://x/meeting", { method: "POST", body: JSON.stringify({ action: "nope" }) }));
  assertEquals(bad.status, 400);
});

// ───────────── 전체 흐름 ─────────────

Deno.test({
  name: "전체 흐름: 나눠서 음성 인식 → 한도 대기 → 이어서 인식 → 나눠서 정리 → 검토 대기",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    Deno.env.set("CHUNK_SECONDS", "60"); // 2초 조각 7개를 덩어리 여러 개로
    Deno.env.set("MAP_CHARS", "40"); // 녹취록을 여러 부분으로 나눠 정리
    Deno.env.set("REDUCE_CHARS", "10"); // 한 번에 둘씩 합치기
    try {
      db.settings.push({ owner: "u1", sender_name: "", glossary: "에티오피아 구지\n크래프톤", auto_send: false });
      const id = seed("webm");
      groq.stt.length = 0;
      groq.chat.length = 0;

      // 1) 첫 tick: 두 번째 덩어리에서 두 모델 모두 한도 → 대기 상태로
      groq.sttQueue.push(() => null, () => rateLimited(40), () => rateLimited(25));
      await m._internal.tick();
      assertEquals(get(id).status, "transcribing");
      assert(Date.parse(get(id).next_try_at) > Date.now() + 20_000, "대기 시각 설정");
      assertEquals(seg(id).transcript.length, 1);
      assertEquals(groq.stt.map((x) => x.model), ["whisper-large-v3", "whisper-large-v3", "whisper-large-v3-turbo"]);
      assertEquals(groq.stt[0].language, "ko");
      assertEquals(groq.stt[0].prompt, "에티오피아 구지, 크래프톤");
      assertEquals(groq.stt[0].name, "audio.webm");

      // 대기 시간 전에는 건드리지 않는다
      const before = groq.stt.length;
      await m._internal.tick();
      assertEquals(groq.stt.length, before);

      // 2) 대기 후 이어서 끝까지 인식 → 회의록 작성 대기
      await ticks(id, 3, "transcribed");
      assertEquals(get(id).status, "transcribed");
      const lines = seg(id).transcript;
      assert(lines.length >= 3, `녹취록 줄 수 ${lines.length}`);
      for (let i = 1; i < lines.length; i++) assert(lines[i].s > lines[i - 1].s, "시각이 앞으로 간다");
      assertEquals(seg(id).status, "done");

      // 3) 정리: 첫 부분 요청이 너무 크다는 응답 → 더 잘게 나눠 다시
      groq.chatQueue.push(() =>
        Response.json({ error: { message: "Request too large for model on tokens per minute (TPM): Limit 8000, Requested 9100" } }, { status: 413 })
      );
      await ticks(id, 1);
      assertEquals(get(id).status, "transcribed");
      assertEquals(get(id).work.chars, 28);
      await ticks(id, 40);
      assertEquals(get(id).status, "review");
      assertEquals(get(id).minutes.decisions, minutes.decisions);
      assertEquals(get(id).work, null);
      const sys = groq.chat.map((c) => c.messages[0].content as string);
      assert(sys.some((s) => s.includes("한 부분")), "부분 정리 요청");
      assert(sys.some((s) => s.includes("합치는 담당자")), "합치기 요청");
      const req = groq.chat.at(-1);
      assertEquals(req.model, "openai/gpt-oss-120b");
      assertEquals(req.response_format.json_schema.strict, true);
      assertEquals(req.reasoning_effort, "medium");
    } finally {
      for (const k of ["CHUNK_SECONDS", "MAP_CHARS", "REDUCE_CHARS"]) Deno.env.delete(k);
    }
  },
});

Deno.test({
  name: "MP4 녹음, 짧은 회의는 한 번에 정리하고 실패하면 오류로 남는다",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const id = seed("mp4");
    groq.stt.length = 0;
    groq.chat.length = 0;
    // 인식이 끝나면 같은 tick에서 바로 정리까지 한다. 첫 정리 요청은 실패시킨다
    groq.chatQueue.push(() => Response.json({ error: { message: "invalid schema" } }, { status: 400 }));
    await ticks(id, 3, "error");
    assertEquals(groq.stt[0].name, "audio.m4a");
    assertEquals(seg(id).status, "done");
    assertEquals(get(id).status, "error");
    assertEquals(get(id).retry_status, "transcribed");
    assertStringIncludes(get(id).error, "invalid schema");
    // 다시 시도
    Object.assign(get(id), { status: "transcribed", error: null });
    await ticks(id, 2);
    assertEquals(get(id).status, "review");
    assertEquals(groq.chat.length, 2);
  },
});

Deno.test({
  name: "nodemailer가 Deno에서 한글 제목·본문·첨부를 보낸다 (로컬 SMTP)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let raw = "";
    const smtp = new SMTPServer({
      authOptional: true,
      disabledCommands: ["STARTTLS"],
      onData(stream: ReadableStream & { on: (e: string, f: (c?: Uint8Array) => void) => void }, _s: unknown, cb: () => void) {
        const chunks: Uint8Array[] = [];
        stream.on("data", (c) => chunks.push(c!));
        stream.on("end", () => {
          raw = new TextDecoder().decode(join(chunks));
          cb();
        });
      },
    });
    await new Promise<void>((r) => smtp.listen(2526, "127.0.0.1", r));
    try {
      const t = nodemailer.createTransport({ host: "127.0.0.1", port: 2526, secure: false, ignoreTLS: true });
      await t.sendMail({
        from: { name: "이종원", address: "me@example.com" },
        to: meeting.attendees.map((a) => ({ name: a.name || a.email, address: a.email })),
        subject: m.mailSubject(meeting),
        text: m.mailText(meeting, minutes),
        html: m.mailHtml(meeting, minutes, "이종원"),
        attachments: [{ filename: "주간 운영 회의_녹취록.txt", content: "\uFEFF녹취록", contentType: "text/plain; charset=utf-8" }],
      });
      assertStringIncludes(raw, "minsu@example.com");
      assertStringIncludes(raw, "Content-Disposition: attachment");
    } finally {
      await new Promise<void>((r) => smtp.close(r));
    }
  },
});

addEventListener("unload", () => server.shutdown());
