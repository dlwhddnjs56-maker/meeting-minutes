// 회의록 앱 서버 함수 (Supabase Edge Function "meeting") — 무료 구성
//
// 하는 일
//   tick    : 1분마다(스케줄러) 또는 앱에서 호출. 녹음 → 음성 인식 → 회의록 작성 단계를 조금씩 진행
//   send    : 회의록을 참석자에게 메일로 발송 (로그인한 본인 회의만)
//   check   : 설치 점검. 비밀값이 다 들어갔는지, 각 서비스에 연결되는지 확인
//   cleanup : 보관 기간이 지난 녹음 파일 삭제 (하루 한 번)
//
// 쓰는 서비스 (모두 무료 플랜)
//   Groq     : 음성 인식(Whisper)과 회의록 작성(GPT-OSS). 무료 한도 안에서 나눠서 처리
//   Gmail    : 메일 발송(SMTP, 앱 비밀번호)
//
// 필요한 비밀값(Edge Function Secrets)
//   GROQ_API_KEY, GMAIL_USER, GMAIL_APP_PASSWORD
// 선택 비밀값
//   GROQ_STT_MODELS(기본 whisper-large-v3,whisper-large-v3-turbo), GROQ_LLM_MODEL(기본 openai/gpt-oss-120b),
//   GROQ_REASONING(기본 medium), CHUNK_SECONDS(기본 600), MAP_CHARS(기본 4500), REDUCE_CHARS(기본 4500),
//   RETENTION_DAYS(기본 30)

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.120.1";
import nodemailer from "npm:nodemailer@10.6.7";

// ───────────────────────── 설정 ─────────────────────────

const env = (k: string, d = "") => (Deno.env.get(k) ?? d).trim();
const num = (k: string, d: number) => Number(env(k)) || d;
const GROQ_BASE = () => env("GROQ_BASE_URL", "https://api.groq.com/openai/v1").replace(/\/+$/, "");
const STT_MODELS = () => env("GROQ_STT_MODELS", "whisper-large-v3,whisper-large-v3-turbo").split(",").map((s) => s.trim()).filter(Boolean);
const LLM_MODEL = () => env("GROQ_LLM_MODEL", "openai/gpt-oss-120b");
const REASONING = () => env("GROQ_REASONING", "medium");
const CHUNK_SECONDS = () => num("CHUNK_SECONDS", 600);
const MAP_CHARS = () => num("MAP_CHARS", 4500);
const REDUCE_CHARS = () => num("REDUCE_CHARS", 4500);
const RETENTION_DAYS = () => num("RETENTION_DAYS", 30);
const BUCKET = "recordings";
const MAX_ATTEMPTS = 3;
const SLICE_SECONDS = 60; // 앱이 녹음 조각을 올리는 간격
const MAX_UPLOAD_BYTES = 24 * 1024 * 1024; // Groq 무료 플랜 파일 한도 25MB
const TICK_BUDGET_MS = 95_000; // 함수 한 번의 실행 시간 제한(무료 150초) 안에서 쓸 시간
const TZ = "Asia/Seoul";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function serviceKey(): string {
  try {
    const keys = JSON.parse(env("SUPABASE_SECRET_KEYS", "{}"));
    if (keys && typeof keys.default === "string" && keys.default) return keys.default;
  } catch { /* 예전 방식 키 사용 */ }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

let _db: SupabaseClient | null = null;
function admin(): SupabaseClient {
  if (!_db) {
    _db = createClient(env("SUPABASE_URL"), serviceKey(), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return _db;
}

// ───────────────────────── 타입 ─────────────────────────

export type Attendee = { name: string; email: string };
export type Line = { s: number; e: number; spk: string; t: string };
export type SegmentRow = { seg: number; transcript: Line[] | null };
export type Minutes = {
  summary: string;
  agenda: { title: string; points: string[] }[];
  decisions: string[];
  pending: string[];
  action_items: { task: string; owner: string; due: string }[];
  next_meeting: string;
};
/** 회의록 작성 진행 상황. 무료 한도(분당 토큰) 때문에 긴 회의는 여러 번에 나눠 정리한다. */
export type Work = { n: number; chars: number; reduceChars: number; stage: "map" | "reduce"; notes: Minutes[] };
type Meeting = {
  id: string;
  owner: string;
  title: string;
  started_at: string;
  ended_at: string | null;
  attendees: Attendee[];
  status: string;
  attempts: number;
  speaker_names: Record<string, string>;
  minutes: (Minutes & { speakers?: { label: string; name: string }[] }) | null;
  work: Work | null;
};
type Settings = { sender_name: string; glossary: string; auto_send: boolean };

/** 무료 사용량 한도에 걸림. waitSec 뒤에 이어서 한다. */
export class RateLimited extends Error {
  constructor(public waitSec: number, message: string) { super(message); }
}
/** 한 번에 보내기에는 요청이 너무 큼. 더 잘게 나눠서 다시 한다. */
export class TooLarge extends Error {}

// ───────────────────────── 작은 도구 ─────────────────────────

const pad = (n: number, w: number) => String(n).padStart(w, "0");
export const segFolder = (owner: string, meetingId: string, seg: number) => `${owner}/${meetingId}/s${pad(seg, 3)}`;

export function hms(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(t / 3600), 2)}:${pad(Math.floor((t % 3600) / 60), 2)}:${pad(t % 60, 2)}`;
}

export function fmtDate(iso: string): string {
  const d = new Date(iso);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("ko-KR", {
      timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(d).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}(${p.weekday}) ${p.hour}:${p.minute}`;
}

export function fmtRange(startIso: string, endIso: string | null): string {
  if (!endIso) return fmtDate(startIso);
  const mins = Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60000);
  return `${fmtDate(startIso)} ~ ${fmtDate(endIso).slice(-5)} (${mins}분)`;
}

const esc = (s: string) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export const isEmail = (s: string) => /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(String(s ?? "").trim());

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function background(p: Promise<unknown>) {
  const safe = p.catch((e) => console.error("background error:", e));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(safe);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const later = (sec: number) => new Date(Date.now() + sec * 1000).toISOString();

// ───────────────────────── 녹음 파일 나누기 ─────────────────────────
// 무료 플랜은 한 번에 25MB, 한 시간에 30분 분량까지만 받아 주므로 녹음을 약 10분 단위로 잘라 보낸다.
// 휴대폰 녹음은 조각(fragment) 단위로 저장된 MP4나 WebM이라, 앞부분의 파일 머리(init)를
// 각 덩어리 앞에 붙이면 따로 재생할 수 있는 파일이 된다.

/**
 * init: 파일 머리, units: 독립적으로 이어 붙일 수 있는 조각들의 [시작, 끝) 바이트 위치,
 * times: 각 조각이 녹음 시작부터 몇 ms 지점에서 시작하는지(읽을 수 없으면 null)
 */
export type Split = { init: Uint8Array; units: [number, number][]; times: (number | null)[] };

/** MP4 상자(box) 안의 하위 상자를 찾는다. */
function mp4Child(b: Uint8Array, start: number, end: number, type: string): [number, number] | null {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(b, o);
    if (size === 1) size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12);
    else if (size === 0) size = end - o;
    if (size < 8) return null;
    if (String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]) === type) return [o, Math.min(o + size, end)];
    o += size;
  }
  return null;
}
function mp4Path(b: Uint8Array, box: [number, number] | null, path: string[]): [number, number] | null {
  for (const t of path) {
    if (!box) return null;
    box = mp4Child(b, box[0] + 8, box[1], t);
  }
  return box;
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];

export function splitMp4(b: Uint8Array): Split | null {
  const boxes: { type: string; start: number }[] = [];
  let o = 0;
  while (o + 8 <= b.length) {
    let size = u32(b, o);
    const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;
    if (size === 1) {
      if (o + 16 > b.length) break;
      size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12);
    } else if (size === 0) size = b.length - o;
    if (size < 8) break;
    boxes.push({ type, start: o });
    o += size;
  }
  const first = boxes.findIndex((x) => x.type === "moof");
  if (first < 0 || !boxes.slice(0, first).some((x) => x.type === "moov")) return null;
  const lead = ["styp", "sidx", "prft", "emsg"];
  const units: [number, number][] = [];
  let cur = boxes[first].start;
  for (let i = first + 1; i < boxes.length; i++) {
    if (boxes[i].type !== "moof") continue;
    let s = boxes[i].start;
    for (let j = i - 1; j > first && lead.includes(boxes[j].type); j--) s = boxes[j].start;
    if (s > cur) units.push([cur, s]);
    cur = s;
  }
  units.push([cur, b.length]);
  // 시간: moov/trak/mdia/mdhd의 timescale과 각 moof/traf/tfdt의 시작 시각
  const moov = boxes.slice(0, first).find((x) => x.type === "moov")!;
  const moovBox = mp4Child(b, moov.start, b.length, "moov");
  const mdhd = mp4Path(b, moovBox, ["trak", "mdia", "mdhd"]);
  let scale = 0;
  if (mdhd) scale = b[mdhd[0] + 8] === 1 ? u32(b, mdhd[0] + 28) : u32(b, mdhd[0] + 20);
  const times = units.map(([s, e]) => {
    if (!scale) return null;
    const moof = mp4Child(b, s, e, "moof");
    const tfdt = mp4Path(b, moof, ["traf", "tfdt"]);
    if (!tfdt) return null;
    const t = b[tfdt[0] + 8] === 1 ? u32(b, tfdt[0] + 12) * 2 ** 32 + u32(b, tfdt[0] + 16) : u32(b, tfdt[0] + 12);
    return Math.round((t / scale) * 1000);
  });
  return { init: b.subarray(0, boxes[first].start), units, times };
}

function ebmlId(b: Uint8Array, o: number): { id: number; len: number } | null {
  const x = b[o];
  const len = x >= 0x80 ? 1 : x >= 0x40 ? 2 : x >= 0x20 ? 3 : x >= 0x10 ? 4 : 0;
  if (!len || o + len > b.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[o + i];
  return { id, len };
}

function ebmlSize(b: Uint8Array, o: number): { val: number; len: number; unknown: boolean } | null {
  const x = b[o];
  let len = 1;
  while (len <= 8 && !(x & (0x80 >> (len - 1)))) len++;
  if (len > 8 || o + len > b.length) return null;
  let val = x & (0xff >> len);
  let allOnes = val === (0xff >> len);
  for (let i = 1; i < len; i++) {
    val = val * 256 + b[o + i];
    if (b[o + i] !== 0xff) allOnes = false;
  }
  return { val, len, unknown: allOnes };
}

const EBML_HEADER = 0x1a45dfa3, SEGMENT = 0x18538067, CLUSTER = 0x1f43b675;
// Segment 바로 아래에 오는 요소들. 크기를 모르는 Cluster의 끝을 찾을 때 쓴다.
const TOP = new Set([CLUSTER, 0x114d9b74, 0x1549a966, 0x1654ae6b, 0x1c53bb6b, 0x1043a770, 0x1254c367, 0x1941a469]);

export function splitWebm(b: Uint8Array): Split | null {
  const h = ebmlId(b, 0);
  if (!h || h.id !== EBML_HEADER) return null;
  const hs = ebmlSize(b, h.len);
  if (!hs || hs.unknown) return null;
  let p = h.len + hs.len + hs.val;
  const seg = ebmlId(b, p);
  if (!seg || seg.id !== SEGMENT) return null;
  const ss = ebmlSize(b, p + seg.len);
  if (!ss) return null;
  p += seg.len + ss.len;
  const end = ss.unknown ? b.length : Math.min(b.length, p + ss.val);
  let firstCluster = -1;
  const starts: number[] = [];
  while (p < end) {
    const id = ebmlId(b, p);
    const sz = id && ebmlSize(b, p + id.len);
    if (!id || !sz) break;
    const data = p + id.len + sz.len;
    if (id.id === CLUSTER) {
      if (firstCluster < 0) firstCluster = p;
      starts.push(p);
      if (!sz.unknown) { p = data + sz.val; continue; }
      // 크기를 모르는 Cluster: 다음 상위 요소가 나올 때까지 하위 요소를 건너뛴다
      let q = data;
      while (q < end) {
        const cid = ebmlId(b, q);
        if (!cid || TOP.has(cid.id)) break;
        const cs = ebmlSize(b, q + cid.len);
        if (!cs || cs.unknown) { q = end; break; }
        q += cid.len + cs.len + cs.val;
      }
      p = q;
    } else {
      if (sz.unknown) break;
      p = data + sz.val;
    }
  }
  if (firstCluster < 0) return null;
  const units: [number, number][] = starts.map((s, i) => [s, i + 1 < starts.length ? starts[i + 1] : b.length]);
  // 시간: Cluster의 Timecode(기본 단위 1ms. Info의 TimecodeScale이 있으면 그 값)
  let scaleNs = 1_000_000;
  const tsAt = findEbml(b, 0, firstCluster, 0x2ad7b1);
  if (tsAt) scaleNs = readUint(b, tsAt[0], tsAt[1]) || scaleNs;
  const times = units.map(([s, e]) => {
    const id = ebmlId(b, s)!;
    const sz = ebmlSize(b, s + id.len)!;
    const tc = findEbml(b, s + id.len + sz.len, Math.min(e, s + 64), 0xe7);
    return tc ? Math.round((readUint(b, tc[0], tc[1]) * scaleNs) / 1_000_000) : null;
  });
  return { init: b.subarray(0, firstCluster), units, times };
}

function readUint(b: Uint8Array, o: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[o + i];
  return v;
}

/** [start, end) 범위를 훑어 id 요소의 값 위치 [값 시작, 길이]를 찾는다(하위 요소로도 들어감). */
function findEbml(b: Uint8Array, start: number, end: number, target: number): [number, number] | null {
  let p = start;
  while (p < end) {
    const id = ebmlId(b, p);
    const sz = id && ebmlSize(b, p + id.len);
    if (!id || !sz) return null;
    const data = p + id.len + sz.len;
    if (id.id === target) return sz.unknown ? null : [data, sz.val];
    // 마스터 요소(Segment, Info, Cluster 등)는 안으로 들어가고, 나머지는 건너뛴다
    if (sz.unknown || id.id === SEGMENT || id.id === 0x1549a966 || id.id === CLUSTER) p = data;
    else p = data + sz.val;
  }
  return null;
}

/**
 * 녹음을 Groq에 보낼 덩어리로 나눈다. ranges는 원본에서의 [시작, 끝) 위치,
 * startMs는 각 덩어리가 녹음 구간 시작부터 몇 ms 지점인지(모르면 null).
 */
export function planChunks(b: Uint8Array, mime: string, partCount: number, chunkSec: number): { init: Uint8Array; ranges: [number, number][]; startMs: (number | null)[] } {
  const kind = String(mime).split(";")[0].trim();
  const split = kind === "audio/webm" ? splitWebm(b) : kind === "audio/mp4" ? splitMp4(b) : (splitMp4(b) ?? splitWebm(b));
  if (!split || !split.units.length) {
    if (b.length > MAX_UPLOAD_BYTES) {
      throw new Error(`이 녹음 형식(${kind || "알 수 없음"})은 나눠서 보낼 수 없는데 크기가 ${(b.length / 1048576).toFixed(1)}MB라 무료 한도(25MB)를 넘습니다.`);
    }
    return { init: new Uint8Array(0), ranges: [[0, b.length]], startMs: [0] };
  }
  const media = b.length - split.init.length;
  const seconds = Math.max(1, (partCount - 0.5) * SLICE_SECONDS);
  const target = Math.min(MAX_UPLOAD_BYTES - split.init.length, Math.max(16 * 1024, (media / seconds) * chunkSec));
  const ranges: [number, number][] = [];
  const startMs: (number | null)[] = [];
  const t0 = split.times[0];
  split.units.forEach(([s, e], i) => {
    const last = ranges[ranges.length - 1];
    if (last && e - last[0] <= target) { last[1] = e; return; }
    ranges.push([s, e]);
    const t = split.times[i];
    startMs.push(t != null && t0 != null ? Math.max(0, t - t0) : null);
  });
  return { init: split.init, ranges, startMs };
}

// ───────────────────────── 녹취록 ─────────────────────────

// 조용한 구간에서 Whisper가 지어내는 대표적인 문장
const HALLUCINATION = /(시청\s*해\s*주셔서\s*감사|구독과\s*좋아요|좋아요와\s*구독|구독\s*부탁|MBC\s*뉴스|다음\s*영상에서|자막\s*제공|자막\s*by)/i;

/** Whisper 결과를 저장용으로 줄인다. 시간은 회의 시작 기준(ms). 화자 구분은 없다. */
// deno-lint-ignore no-explicit-any
export function compactWhisper(raw: any[], offsetMs: number): Line[] {
  const out: Line[] = [];
  let prev = "";
  for (const s of raw ?? []) {
    const t = String(s?.text ?? "").trim();
    if (!t) continue;
    const silence = Number(s.no_speech_prob ?? 0);
    const logprob = Number(s.avg_logprob ?? 0);
    if (silence > 0.6 && logprob < -0.7) continue;
    if (HALLUCINATION.test(t) && silence > 0.1) continue;
    if (t === prev) continue; // 같은 말이 반복되는 인식 오류
    prev = t;
    out.push({ s: Math.round(Number(s.start ?? 0) * 1000) + offsetMs, e: Math.round(Number(s.end ?? 0) * 1000) + offsetMs, spk: "", t });
  }
  return out;
}

/** 구간이 여러 개면 구간마다 화자 번호가 따로 매겨지므로 "구간-화자"로 구분한다. (예전 녹음 호환) */
export function speakerKey(seg: number, spk: string, segCount: number): string {
  return segCount > 1 ? `${seg + 1}-${spk}` : spk;
}

export function buildTranscript(rows: SegmentRow[], names: Record<string, string> = {}): string {
  const sorted = [...rows].sort((a, b) => a.seg - b.seg);
  const out: string[] = [];
  for (const r of sorted) {
    for (const l of r.transcript ?? []) {
      if (!l.spk) { out.push(`[${hms(l.s)}] ${l.t}`); continue; }
      const key = speakerKey(r.seg, l.spk, sorted.length);
      out.push(`[${hms(l.s)}] ${(names[key] || "").trim() || `화자 ${key}`}: ${l.t}`);
    }
  }
  return out.join("\n");
}

/** 녹취록을 줄 단위로 maxChars 이하 덩어리로 나눈다. */
export function splitTranscript(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if (cur && cur.length + 1 + line.length > maxChars) { out.push(cur); cur = ""; }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

/** 용어집 단어 목록. "표기|발음" 형식이면 표기만 쓴다. */
export function glossaryTerms(glossary: string): string[] {
  const seen = new Set<string>();
  for (const raw of String(glossary ?? "").split(/[\n,]/)) {
    const w = raw.split("|")[0].trim();
    if (w.replace(/\s/g, "").length >= 2) seen.add(w);
  }
  return [...seen];
}

/** Whisper에 넘기는 힌트(최대 224토큰). 앞쪽 단어부터 200자까지. */
export function whisperPrompt(glossary: string): string {
  let p = "";
  for (const w of glossaryTerms(glossary)) {
    const next = p ? `${p}, ${w}` : w;
    if (next.length > 200) break;
    p = next;
  }
  return p;
}

// ───────────────────────── Groq ─────────────────────────

function retryAfter(r: Response, d = 60): number {
  const v = Number(r.headers.get("retry-after"));
  return Number.isFinite(v) && v > 0 ? Math.ceil(v) : d;
}

const EXT: Record<string, string> = { "audio/mp4": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav", "audio/webm": "webm" };
export const extFor = (mime: string) => EXT[String(mime).split(";")[0].trim()] ?? "m4a";

// deno-lint-ignore no-explicit-any
async function groqTranscribe(audio: Uint8Array<ArrayBuffer>, mime: string, prompt: string): Promise<{ duration: number; segments: any[] }> {
  let wait = Infinity;
  for (const model of STT_MODELS()) {
    const fd = new FormData();
    fd.append("file", new Blob([audio], { type: mime.split(";")[0] }), `audio.${extFor(mime)}`);
    fd.append("model", model);
    fd.append("language", "ko");
    fd.append("response_format", "verbose_json");
    fd.append("temperature", "0");
    if (prompt) fd.append("prompt", prompt);
    const r = await fetch(`${GROQ_BASE()}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env("GROQ_API_KEY")}` },
      body: fd,
    });
    const text = await r.text();
    if (r.status === 429) { wait = Math.min(wait, retryAfter(r)); continue; } // 다음 모델로
    // deno-lint-ignore no-explicit-any
    let j: any = null;
    try { j = JSON.parse(text); } catch { /* 아래에서 처리 */ }
    if (r.status >= 500) throw new RateLimited(60, `음성 인식 서버 오류 (HTTP ${r.status})`);
    if (!r.ok) throw new Error(`음성 인식 실패 (HTTP ${r.status}) ${j?.error?.message ?? text.slice(0, 200)}`);
    return { duration: Number(j?.duration) || 0, segments: j?.segments ?? [] };
  }
  throw new RateLimited(Number.isFinite(wait) ? wait : 60, "음성 인식 무료 사용량 한도");
}

export const MINUTES_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "agenda", "decisions", "pending", "action_items", "next_meeting"],
  properties: {
    summary: { type: "string" },
    agenda: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "points"],
        properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" } } },
      },
    },
    decisions: { type: "array", items: { type: "string" } },
    pending: { type: "array", items: { type: "string" } },
    action_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["task", "owner", "due"],
        properties: { task: { type: "string" }, owner: { type: "string" }, due: { type: "string" } },
      },
    },
    next_meeting: { type: "string" },
  },
} as const;

async function groqMinutes(system: string, user: string, maxTokens: number): Promise<Minutes> {
  // deno-lint-ignore no-explicit-any
  const body: Record<string, any> = {
    model: LLM_MODEL(),
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    response_format: { type: "json_schema", json_schema: { name: "minutes", strict: true, schema: MINUTES_SCHEMA } },
    max_completion_tokens: maxTokens,
  };
  if (REASONING()) body.reasoning_effort = REASONING();
  const r = await fetch(`${GROQ_BASE()}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("GROQ_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  // deno-lint-ignore no-explicit-any
  let j: any = null;
  try { j = JSON.parse(text); } catch { /* 아래에서 처리 */ }
  const msg = j?.error?.message ?? text.slice(0, 200);
  if (r.status === 413 || /request too large/i.test(msg)) throw new TooLarge(msg);
  if (r.status === 429) throw new RateLimited(retryAfter(r), "회의록 작성 무료 사용량 한도");
  if (r.status >= 500) throw new RateLimited(60, `회의록 작성 서버 오류 (HTTP ${r.status})`);
  if (!r.ok) throw new Error(`회의록 작성 실패 (HTTP ${r.status}) ${msg}`);
  const choice = j?.choices?.[0];
  if (choice?.finish_reason === "length") throw new TooLarge("출력이 길어 중간에 끊겼습니다.");
  console.log("groq usage", JSON.stringify(j?.usage));
  return JSON.parse(choice?.message?.content ?? "") as Minutes;
}

// ───────────────────────── 회의록 작성 지시문 ─────────────────────────

const RULES = `녹취록은 휴대폰으로 녹음한 음성을 음성 인식으로 옮긴 것이라 오탈자와 잘못 인식된 고유명사가 섞여 있고, 누가 말했는지는 구분되어 있지 않습니다. 앞뒤 맥락으로 뜻이 분명한 오인식은 바로잡아 쓰고, 용어집에 발음이 비슷한 단어가 있으면 용어집 표기를 따르세요. 뜻을 확정할 수 없는 부분은 지어내지 말고 빼거나 "(확인 필요)"를 붙이세요.

작성 기준
- 한국어로 씁니다. 녹취록에 근거한 내용만 씁니다. 언급되지 않은 수치, 날짜, 담당자를 채워 넣지 않습니다.
- agenda: 논의 흐름에 따라 안건별로 묶습니다. points에는 핵심 의견, 근거, 수치, 반대 의견을 개조식으로 적습니다.
- decisions: 합의되거나 확정된 것만. 의견만 나왔거나 "검토해 보자"로 끝난 것은 pending에 넣습니다.
- action_items: 누가, 무엇을, 언제까지. 발언자가 구분되지 않으므로 대화에서 이름이나 직함으로 담당자가 분명히 언급된 경우에만 owner를 적고, 아니면 "미정". 기한이 언급되지 않았으면 due는 "미정". "다음 주 금요일"처럼 상대적인 기한은 회의 날짜를 기준으로 YYYY-MM-DD(요일)로 바꾸고, 계산할 수 없으면 들은 표현 그대로 씁니다.
- next_meeting: 다음 회의 일정이 언급됐으면 적고, 없으면 빈 문자열.
- 개조식 문장은 "~함", "~하기로 함", "~필요" 형태로 간결하게 씁니다.
- 인사, 잡담, 회의와 관계없는 대화는 뺍니다.`;

const SYSTEM_FINAL = `당신은 회의 녹취록을 읽고 회의록을 작성하는 담당자입니다. 이 회의록은 참석자 전원에게 메일로 발송되어 업무 기록과 후속 조치의 근거로 쓰입니다.

${RULES}
- summary: 회의 목적과 핵심 결론을 3~5문장의 평서문으로.`;

const SYSTEM_MAP = `당신은 긴 회의 녹취록을 여러 부분으로 나눠 정리하는 담당자입니다. 지금 받은 것은 전체 녹취록 중 한 부분이고, 부분별 정리는 나중에 하나의 회의록으로 합쳐집니다. 이 부분에 나온 내용만 정리하세요. 이 부분에서 결론이 나지 않은 안건은 pending에 넣으면, 합칠 때 뒷부분에서 결정된 것과 함께 정리됩니다.

${RULES}
- summary: 이 부분의 요지를 2~3문장으로.`;

const SYSTEM_REDUCE = `당신은 같은 회의를 시간 순서대로 나눠 정리한 부분 회의록들을 하나로 합치는 담당자입니다. 합친 결과는 참석자 전원에게 메일로 발송되는 회의록이 됩니다.

합치는 기준
- 한국어로 씁니다. 부분 회의록에 없는 내용은 추가하지 않습니다.
- 같은 안건은 하나로 묶고, 논의 순서는 유지합니다. 중복된 항목은 하나만 남깁니다.
- 앞부분에서 보류(pending)됐다가 뒷부분에서 결정된 것은 decisions로 옮기고 pending에서 뺍니다.
- 같은 할 일이 여러 번 나오면 담당자와 기한이 가장 구체적인 것 하나로 합칩니다.
- summary: 합친 범위 전체의 목적과 핵심 결론을 3~5문장의 평서문으로 새로 씁니다.
- next_meeting: 언급된 것이 있으면 가장 마지막 언급을 씁니다.`;

function meetingHeader(m: Meeting, glossary: string): string {
  const att = (m.attendees ?? []).map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ") || "(입력 없음)";
  return [
    "<meeting>", `회의명: ${m.title}`, `일시: ${fmtRange(m.started_at, m.ended_at)}`, `참석자: ${att}`, "</meeting>",
    "", "<glossary>", glossary.trim() || "(없음)", "</glossary>",
  ].join("\n");
}

export function buildUserContent(m: Meeting, transcript: string, glossary: string, part?: { i: number; n: number }): string {
  return [
    meetingHeader(m, glossary), "",
    part ? `<transcript part="${part.i + 1}/${part.n}">` : "<transcript>", transcript, "</transcript>", "",
    part ? "위 부분을 정리하세요." : "위 녹취록으로 회의록을 작성하세요.",
  ].join("\n");
}

function reduceContent(m: Meeting, glossary: string, notes: Minutes[]): string {
  return [
    meetingHeader(m, glossary), "",
    ...notes.map((n, i) => `<part index="${i + 1}">\n${JSON.stringify(n)}\n</part>`), "",
    "위 부분 회의록들을 하나의 회의록으로 합치세요.",
  ].join("\n");
}

/** 한 번에 합칠 부분 회의록 개수. 글자 수 한도 안에서 최대한, 최소 2개. */
export function reduceCount(notes: Minutes[], maxChars: number): number {
  let n = 2;
  while (n < notes.length && JSON.stringify(notes.slice(0, n + 1)).length <= maxChars) n++;
  return Math.min(n, notes.length);
}

/**
 * 회의록 작성을 한 단계 진행한다(Groq 호출 한 번). 무료 플랜의 분당 토큰 한도 때문에
 * 긴 녹취록은 부분별로 정리(map)한 뒤 합친다(reduce). 끝나면 minutes를 돌려준다.
 */
export async function summarizeStep(m: Meeting, transcript: string, glossary: string): Promise<{ minutes: Minutes | null; work: Work }> {
  const fresh = (chars: number, reduceChars: number): Work => {
    const n = splitTranscript(transcript, chars).length;
    return { n, chars, reduceChars, stage: n > 1 ? "map" : "reduce", notes: [] };
  };
  let work = m.work ?? fresh(MAP_CHARS(), REDUCE_CHARS());
  const parts = splitTranscript(transcript, work.chars);
  if (parts.length !== work.n) work = fresh(work.chars, work.reduceChars); // 녹취록이 바뀜

  try {
    if (parts.length === 1) {
      return { minutes: await groqMinutes(SYSTEM_FINAL, buildUserContent(m, transcript, glossary), 4000), work };
    }
    if (work.stage === "map") {
      const i = work.notes.length;
      const note = await groqMinutes(SYSTEM_MAP, buildUserContent(m, parts[i], glossary, { i, n: parts.length }), 3000);
      const notes = [...work.notes, note];
      return { minutes: null, work: { ...work, notes, stage: notes.length >= parts.length ? "reduce" : "map" } };
    }
    const k = reduceCount(work.notes, work.reduceChars);
    const merged = await groqMinutes(SYSTEM_REDUCE, reduceContent(m, glossary, work.notes.slice(0, k)), 4000);
    if (k >= work.notes.length) return { minutes: merged, work };
    return { minutes: null, work: { ...work, notes: [merged, ...work.notes.slice(k)] } };
  } catch (e) {
    if (!(e instanceof TooLarge)) throw e;
    // 한 번에 보내기에 너무 크면 더 잘게 나눠 처음부터 다시 정리
    if (parts.length === 1 || work.stage === "map") {
      const chars = Math.floor(work.chars * 0.7);
      if (chars < Math.min(1200, MAP_CHARS() / 4)) throw new Error(`회의록 작성 요청이 무료 한도에 비해 너무 큽니다: ${e.message}`);
      return { minutes: null, work: fresh(chars, work.reduceChars) };
    }
    const reduceChars = Math.floor(work.reduceChars * 0.7);
    if (reduceCount(work.notes, reduceChars) <= 2 && reduceChars < Math.min(2000, REDUCE_CHARS() / 2)) {
      throw new Error(`부분 회의록을 합치는 요청이 무료 한도에 비해 너무 큽니다: ${e.message}`);
    }
    return { minutes: null, work: { ...work, reduceChars } };
  }
}

// ───────────────────────── 메일 ─────────────────────────

export function mailSubject(m: Meeting): string {
  return `[회의록] ${m.title} (${fmtDate(m.started_at).slice(0, 13)})`;
}

const list = (items: string[]) =>
  items.length ? `<ul style="margin:4px 0 0;padding-left:20px">${items.map((x) => `<li style="margin:2px 0">${esc(x)}</li>`).join("")}</ul>` : `<p style="margin:4px 0 0;color:#666">없음</p>`;

export function mailHtml(m: Meeting, mins: Minutes, senderName: string): string {
  const h = (t: string) => `<h3 style="font-size:15px;margin:22px 0 6px;padding-bottom:4px;border-bottom:1px solid #e5e5e5;color:#005b45">${esc(t)}</h3>`;
  const att = (m.attendees ?? []).map((a) => a.name || a.email).join(", ");
  const td = 'style="padding:6px 8px;border-bottom:1px solid #e5e5e5;vertical-align:top"';
  const th = 'style="padding:6px 8px;border-bottom:1px solid #86cab6;text-align:left;font-weight:600;background:#e8f3ef;color:#005b45"';
  const actions = mins.action_items.length
    ? `<table style="border-collapse:collapse;width:100%;font-size:14px"><tr><th ${th}>할 일</th><th ${th}>담당</th><th ${th}>기한</th></tr>${
      mins.action_items.map((a) => `<tr><td ${td}>${esc(a.task)}</td><td ${td}>${esc(a.owner)}</td><td ${td}>${esc(a.due)}</td></tr>`).join("")
    }</table>`
    : `<p style="margin:4px 0 0;color:#666">없음</p>`;
  const agenda = mins.agenda.map((a) => `<p style="margin:12px 0 0;font-weight:600">${esc(a.title)}</p>${list(a.points)}`).join("");
  return `<!doctype html><html><body style="margin:0;padding:16px;font-family:-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:14px;line-height:1.6;color:#111">
<div style="max-width:720px">
<h2 style="font-size:19px;margin:0 0 10px;color:#005b45">${esc(m.title)}</h2>
<table style="border-collapse:collapse;font-size:14px">
<tr><td style="padding:2px 12px 2px 0;color:#666">일시</td><td>${esc(fmtRange(m.started_at, m.ended_at))}</td></tr>
<tr><td style="padding:2px 12px 2px 0;color:#666;vertical-align:top">참석자</td><td>${esc(att || "-")}</td></tr>
</table>
${h("요약")}<p style="margin:4px 0 0">${esc(mins.summary)}</p>
${h("결정 사항")}${list(mins.decisions)}
${mins.pending.length ? h("보류 · 추가 검토") + list(mins.pending) : ""}
${h("실행 항목")}${actions}
${h("안건별 논의")}${agenda || '<p style="margin:4px 0 0;color:#666">없음</p>'}
${mins.next_meeting ? h("다음 회의") + `<p style="margin:4px 0 0">${esc(mins.next_meeting)}</p>` : ""}
<p style="margin:28px 0 0;font-size:12px;color:#777">전체 녹취록은 첨부 파일에 있습니다. 음성 인식과 AI로 정리한 회의록이므로 사실과 다른 부분이 있으면 회신해 주세요.${senderName ? ` (작성: ${esc(senderName)})` : ""}</p>
</div></body></html>`;
}

export function mailText(m: Meeting, mins: Minutes): string {
  const b = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- 없음");
  return [
    m.title,
    `일시: ${fmtRange(m.started_at, m.ended_at)}`,
    `참석자: ${(m.attendees ?? []).map((a) => a.name || a.email).join(", ")}`,
    "",
    "[요약]", mins.summary, "",
    "[결정 사항]", b(mins.decisions), "",
    ...(mins.pending.length ? ["[보류 · 추가 검토]", b(mins.pending), ""] : []),
    "[실행 항목]",
    mins.action_items.length ? mins.action_items.map((a) => `- ${a.task} / ${a.owner} / ${a.due}`).join("\n") : "- 없음",
    "",
    "[안건별 논의]",
    ...mins.agenda.flatMap((a) => [`* ${a.title}`, b(a.points), ""]),
    ...(mins.next_meeting ? ["[다음 회의]", mins.next_meeting, ""] : []),
    "전체 녹취록은 첨부 파일에 있습니다.",
  ].join("\n");
}

function mailer() {
  return nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: env("GMAIL_USER"), pass: env("GMAIL_APP_PASSWORD").replace(/\s/g, "") },
  });
}

// ───────────────────────── DB 도우미 ─────────────────────────

async function getSettings(db: SupabaseClient, owner: string): Promise<Settings> {
  const { data } = await db.from("settings").select("sender_name,glossary,auto_send").eq("owner", owner).maybeSingle();
  return { sender_name: data?.sender_name ?? "", glossary: data?.glossary ?? "", auto_send: !!data?.auto_send };
}

/** 상태가 from일 때만 to로 바꾼다(동시에 두 번 처리되는 것 방지). 성공하면 바뀐 행을 돌려준다. */
async function claim(db: SupabaseClient, id: string, from: string, to: string, lockMin: number): Promise<Meeting | null> {
  const { data, error } = await db.from("meetings")
    .update({ status: to, locked_until: new Date(Date.now() + lockMin * 60000).toISOString(), error: null })
    .eq("id", id).eq("status", from).select().maybeSingle();
  if (error) throw error;
  return data as Meeting | null;
}

/** 지금 처리할 수 있는(대기 시간이 지난) 회의 하나 */
async function pick(db: SupabaseClient, statuses: string[]): Promise<{ id: string; status: string } | null> {
  const { data } = await db.from("meetings").select("id,status").in("status", statuses)
    .or(`next_try_at.is.null,next_try_at.lte.${new Date().toISOString()}`)
    .order("updated_at").limit(1).maybeSingle();
  return data;
}

async function fail(db: SupabaseClient, id: string, from: string, retryStatus: string, message: string) {
  console.error(`meeting ${id} failed at ${from}: ${message}`);
  await db.from("meetings")
    .update({ status: "error", error: message, retry_status: retryStatus, locked_until: null, next_try_at: null })
    .eq("id", id).eq("status", from);
}

/** 한도에 걸렸거나 서버가 잠시 응답하지 않음: 상태를 되돌리고 나중에 이어서 한다. */
async function postpone(db: SupabaseClient, m: Meeting, from: string, back: string, e: RateLimited, progressed: boolean) {
  const transient = /서버 오류/.test(e.message);
  const attempts = progressed ? 0 : (m.attempts ?? 0) + (transient ? 1 : 0);
  if (attempts >= 5) return fail(db, m.id, from, back, `${e.message}가 계속되어 멈췄습니다. 잠시 뒤 다시 시도하세요.`);
  console.log(`meeting ${m.id}: ${e.message}, ${e.waitSec}s 뒤 재개`);
  await db.from("meetings").update({ status: back, locked_until: null, next_try_at: later(e.waitSec + 2), attempts })
    .eq("id", m.id).eq("status", from);
}

async function loadSegmentAudio(db: SupabaseClient, owner: string, meetingId: string, seg: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; parts: number } | null> {
  const folder = segFolder(owner, meetingId, seg);
  const { data: files, error } = await db.storage.from(BUCKET).list(folder, { limit: 1000, sortBy: { column: "name", order: "asc" } });
  if (error) throw new Error(`녹음 파일 목록을 읽지 못했습니다: ${error.message}`);
  const names = (files ?? []).map((f) => f.name).filter((n) => /^p\d+\./.test(n)).sort();
  if (!names.length) return null;
  const parts: Uint8Array[] = [];
  for (const n of names) {
    const { data, error: e } = await db.storage.from(BUCKET).download(`${folder}/${n}`);
    if (e || !data) throw new Error(`녹음 조각 ${n}을 내려받지 못했습니다: ${e?.message ?? ""}`);
    parts.push(new Uint8Array(await data.arrayBuffer()));
  }
  return { bytes: concat(...parts), parts: names.length };
}

// ───────────────────────── 단계별 처리 ─────────────────────────

/** 시간 초과로 멈춘 작업을 되살린다. 진행 상황은 저장돼 있으므로 이어서 한다. */
async function reclaimStale(db: SupabaseClient) {
  const { data } = await db.from("meetings").select("id,status,attempts")
    .in("status", ["submitting", "summarizing", "sending"]).lt("locked_until", new Date().toISOString());
  for (const m of data ?? []) {
    if (m.status === "sending") {
      await db.from("meetings").update({
        status: "review", locked_until: null,
        error: "메일 발송 결과를 확인하지 못했습니다. 보낸편지함을 확인한 뒤 필요하면 다시 발송하세요.",
      }).eq("id", m.id).eq("status", "sending");
      continue;
    }
    const back = m.status === "submitting" ? "transcribing" : "transcribed";
    const attempts = (m.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await fail(db, m.id, m.status, back, `${m.status === "submitting" ? "음성 인식" : "회의록 작성"} 단계가 ${MAX_ATTEMPTS}번 시간 초과로 멈췄습니다.`);
    } else {
      await db.from("meetings").update({ status: back, locked_until: null, attempts }).eq("id", m.id).eq("status", m.status);
    }
  }
}

/** 음성 인식 대기 중인 회의 하나를 시간이 허락하는 만큼 진행한다. */
async function transcribeOne(db: SupabaseClient, deadline: number) {
  const p = await pick(db, ["uploaded", "transcribing"]);
  if (!p) return;
  const c = await claim(db, p.id, p.status, "submitting", 4);
  if (!c) return;
  let progressed = false;
  try {
    const { data: segs } = await db.from("meeting_segments")
      .select("seg,mime,status,offset_ms,done_bytes,audio_ms,transcript").eq("meeting_id", c.id).order("seg");
    if (!segs?.length) throw new Error("녹음 파일이 없습니다.");
    const prompt = whisperPrompt((await getSettings(db, c.owner)).glossary);
    for (const s of segs) {
      if (s.status === "done") continue;
      const audio = await loadSegmentAudio(db, c.owner, c.id, s.seg);
      if (!audio) {
        await db.from("meeting_segments").update({ status: "done", transcript: [] }).eq("meeting_id", c.id).eq("seg", s.seg);
        continue;
      }
      const { init, ranges, startMs } = planChunks(audio.bytes, s.mime, audio.parts, CHUNK_SECONDS());
      let transcript: Line[] = s.transcript ?? [];
      let audioMs = Number(s.audio_ms) || 0;
      let i = ranges.findIndex(([a]) => a >= (Number(s.done_bytes) || 0));
      if (i < 0) i = ranges.length;
      for (; i < ranges.length; i++) {
        if (Date.now() > deadline) {
          await db.from("meetings").update({ status: "transcribing", locked_until: null, attempts: 0 }).eq("id", c.id).eq("status", "submitting");
          return;
        }
        const [a, b] = ranges[i];
        const body = concat(init, audio.bytes.subarray(a, b));
        const r = await groqTranscribe(body, s.mime, prompt);
        // 덩어리 시작 시각은 녹음 파일 안의 시간 정보로 정한다(없으면 지금까지 인식한 길이의 합)
        const at = startMs[i] ?? audioMs;
        transcript = transcript.concat(compactWhisper(r.segments, (Number(s.offset_ms) || 0) + at));
        audioMs = at + Math.round(r.duration * 1000);
        const { error } = await db.from("meeting_segments")
          .update({ transcript, done_bytes: b, audio_ms: audioMs, status: i === ranges.length - 1 ? "done" : "submitted", error: null })
          .eq("meeting_id", c.id).eq("seg", s.seg);
        if (error) throw new Error(`녹취록 저장 실패: ${error.message}`);
        progressed = true;
      }
      if (i >= ranges.length) await db.from("meeting_segments").update({ status: "done" }).eq("meeting_id", c.id).eq("seg", s.seg);
    }
    await db.from("meetings").update({ status: "transcribed", work: null, attempts: 0, locked_until: null, next_try_at: null })
      .eq("id", c.id).eq("status", "submitting");
  } catch (e) {
    if (e instanceof RateLimited) await postpone(db, c, "submitting", "transcribing", e, progressed);
    else await fail(db, c.id, "submitting", "transcribing", errMsg(e));
  }
}

/** 음성 인식이 끝난 회의 하나의 회의록 작성을 한 단계 진행한다. */
async function summarizeOne(db: SupabaseClient) {
  const p = await pick(db, ["transcribed"]);
  if (!p) return;
  const c = await claim(db, p.id, "transcribed", "summarizing", 4);
  if (!c) return;
  try {
    const { data: rows } = await db.from("meeting_segments").select("seg,transcript").eq("meeting_id", c.id);
    const transcript = buildTranscript((rows ?? []) as SegmentRow[], c.speaker_names ?? {});
    if (!transcript.trim()) throw new Error("녹음에서 인식된 말소리가 없습니다. 마이크 권한과 녹음 상태를 확인하세요.");
    const settings = await getSettings(db, c.owner);
    const { minutes, work } = await summarizeStep(c, transcript, settings.glossary);
    if (!minutes) {
      // 분당 토큰 한도가 풀리도록 1분 가까이 쉬었다가 다음 단계
      await db.from("meetings").update({ status: "transcribed", work, attempts: 0, locked_until: null, next_try_at: later(55) })
        .eq("id", c.id).eq("status", "summarizing");
      return;
    }
    const { data: done } = await db.from("meetings")
      .update({ minutes, work: null, status: "review", attempts: 0, locked_until: null, next_try_at: null, error: null, retry_status: null })
      .eq("id", c.id).eq("status", "summarizing").select().maybeSingle();
    if (done && settings.auto_send && (c.attendees ?? []).some((a) => isEmail(a.email))) {
      try { await sendMeeting(db, c.id, null); } catch (e) { console.error("auto send failed", e); }
    }
  } catch (e) {
    if (e instanceof RateLimited) await postpone(db, c, "summarizing", "transcribed", e, false);
    else await fail(db, c.id, "summarizing", "transcribed", errMsg(e));
  }
}

async function tick() {
  const db = admin();
  const deadline = Date.now() + TICK_BUDGET_MS;
  await reclaimStale(db);
  await transcribeOne(db, deadline - 20_000);
  if (Date.now() < deadline - 30_000) await summarizeOne(db);
}

/** 회의록 메일 발송. userId가 있으면 그 사람의 회의인지 확인한다. */
async function sendMeeting(db: SupabaseClient, id: string, userId: string | null) {
  const { data: m } = await db.from("meetings").select("*").eq("id", id).maybeSingle();
  if (!m || (userId && m.owner !== userId)) throw new Error("회의를 찾을 수 없습니다.");
  if (!m.minutes) throw new Error("아직 회의록이 없습니다.");
  if (m.status !== "review" && m.status !== "sent") throw new Error("발송할 수 있는 상태가 아닙니다.");
  const prev = m.status;
  const recipients = (m.attendees as Attendee[] ?? []).filter((a) => isEmail(a.email));
  if (!recipients.length) throw new Error("메일 주소가 입력된 참석자가 없습니다.");
  const c = await claim(db, m.id, prev, "sending", 3);
  if (!c) throw new Error("다른 곳에서 이미 처리 중입니다. 잠시 후 다시 확인하세요.");
  try {
    const settings = await getSettings(db, c.owner);
    const { data: rows } = await db.from("meeting_segments").select("seg,transcript").eq("meeting_id", c.id);
    const transcript = buildTranscript((rows ?? []) as SegmentRow[], c.speaker_names ?? {});
    const mins = c.minutes as Minutes;
    const from = env("GMAIL_USER");
    await mailer().sendMail({
      from: { name: settings.sender_name || from, address: from },
      to: recipients.map((a) => ({ name: a.name || a.email, address: a.email.trim() })),
      replyTo: from,
      subject: mailSubject(c),
      text: mailText(c, mins),
      html: mailHtml(c, mins, settings.sender_name),
      attachments: [{
        filename: `${c.title.replace(/[\\/:*?"<>|]/g, "_")}_녹취록.txt`,
        content: "\uFEFF" + `${c.title}\n${fmtRange(c.started_at, c.ended_at)}\n\n${transcript}\n`,
        contentType: "text/plain; charset=utf-8",
      }],
    });
    await db.from("meetings").update({
      status: "sent", sent_at: new Date().toISOString(), sent_to: recipients, attempts: 0, locked_until: null, error: null,
    }).eq("id", c.id);
    return { sent_to: recipients.length };
  } catch (e) {
    await db.from("meetings").update({ status: prev, locked_until: null, error: `메일 발송 실패: ${errMsg(e)}` }).eq("id", c.id);
    throw e;
  }
}

/** 보관 기간이 지난 녹음 파일 삭제 */
async function cleanup() {
  const db = admin();
  const cutoff = new Date(Date.now() - RETENTION_DAYS() * 86400000).toISOString();
  const { data } = await db.from("meetings").select("id,owner")
    .is("audio_deleted_at", null).lt("created_at", cutoff).in("status", ["review", "sent", "error"]).limit(50);
  for (const m of data ?? []) {
    const { data: segs } = await db.from("meeting_segments").select("seg").eq("meeting_id", m.id);
    for (const s of segs ?? []) {
      const folder = segFolder(m.owner, m.id, s.seg);
      const { data: files } = await db.storage.from(BUCKET).list(folder, { limit: 1000 });
      const paths = (files ?? []).map((f) => `${folder}/${f.name}`);
      if (paths.length) await db.storage.from(BUCKET).remove(paths);
    }
    await db.from("meetings").update({ audio_deleted_at: new Date().toISOString() }).eq("id", m.id);
  }
}

/** 설치 점검 */
async function check(sendTest: boolean) {
  const need = ["GROQ_API_KEY", "GMAIL_USER", "GMAIL_APP_PASSWORD"];
  const missing = need.filter((k) => !env(k));
  const out: Record<string, string> = {};
  out.secrets = missing.length ? `빠짐: ${missing.join(", ")}` : "OK";

  if (env("GROQ_API_KEY")) {
    try {
      const r = await fetch(`${GROQ_BASE()}/models`, { headers: { Authorization: `Bearer ${env("GROQ_API_KEY")}` } });
      if (r.status === 401 || r.status === 403) out.groq = "API 키가 올바르지 않습니다";
      else if (!r.ok) out.groq = `확인 필요 (HTTP ${r.status})`;
      else {
        const ids = new Set(((await r.json())?.data ?? []).map((x: { id: string }) => x.id));
        const absent = [LLM_MODEL(), ...STT_MODELS()].filter((x) => !ids.has(x));
        out.groq = absent.length ? `확인 필요: 모델을 찾지 못했습니다 (${absent.join(", ")})` : "OK";
      }
    } catch (e) {
      out.groq = `연결 실패: ${errMsg(e)}`;
    }
  }
  if (env("GMAIL_USER") && env("GMAIL_APP_PASSWORD")) {
    try {
      const t = mailer();
      await t.verify();
      if (sendTest) {
        await t.sendMail({
          from: env("GMAIL_USER"), to: env("GMAIL_USER"),
          subject: "[회의록 앱] 메일 발송 점검", text: "이 메일이 보이면 회의록 메일 발송 설정이 끝난 것입니다.",
        });
        out.gmail = "OK (점검 메일을 보냈습니다)";
      } else out.gmail = "OK";
    } catch (e) {
      out.gmail = /Invalid login|BadCredentials|535/i.test(errMsg(e)) ? "Gmail 주소 또는 앱 비밀번호가 올바르지 않습니다" : `연결 실패: ${errMsg(e)}`;
    }
  }
  return out;
}

// ───────────────────────── 요청 처리 ─────────────────────────

async function userFrom(req: Request): Promise<string | null> {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data, error } = await admin().auth.getUser(jwt);
  return error ? null : data.user?.id ?? null;
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  // deno-lint-ignore no-explicit-any
  let body: any = {};
  let action = url.searchParams.get("action");
  if (!action) {
    try { body = await req.json(); } catch { body = {}; }
    action = body.action ?? "tick";
  }

  try {
    switch (action) {
      case "tick":
        background(tick());
        return json({ ok: true });
      case "cleanup":
        background(cleanup());
        return json({ ok: true });
      case "send": {
        const uid = await userFrom(req);
        if (!uid) return json({ error: "로그인이 필요합니다." }, 401);
        if (typeof body.meeting_id !== "string") return json({ error: "meeting_id가 없습니다." }, 400);
        return json(await sendMeeting(admin(), body.meeting_id, uid));
      }
      case "check": {
        const uid = await userFrom(req);
        if (!uid) return json({ error: "로그인이 필요합니다." }, 401);
        return json(await check(!!body.send_test));
      }
      default:
        return json({ error: "알 수 없는 요청입니다." }, 400);
    }
  } catch (e) {
    return json({ error: errMsg(e) }, 400);
  }
}

// 테스트용: 실제 처리 함수
export const _internal = { tick, transcribeOne, summarizeOne, groqTranscribe, groqMinutes };

if (!Deno.env.get("MEETING_TEST")) Deno.serve(handler);
