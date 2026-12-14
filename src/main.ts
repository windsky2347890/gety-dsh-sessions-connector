/**
 * DSH Sessions — a Gety custom connector.
 *
 * Indexes DeepSeek Harness (DSH) session transcripts stored under
 * ~/.dsh/sessions/<workspace-projection>/<session-id>/session*.jsonl.zstd
 * as one markdown document per session.
 *
 * Format contract (verified against DSH 2026-12): the first `session` event is
 * {"type":"session","version":N} with N in {0,3,4}; messages appear as
 * user/message plus assistant/attempt (v4) or assistant/message (v0/v3).
 * Any other format version fails the poll loudly instead of indexing garbage
 * or clearing the index.
 */
import {
  Connector,
  del,
  type DocUpdate,
  type PollResult,
  upsert,
} from "@gety-ai/connector-sdk";
import { decompress } from "fzstd";

type Config = {
  redact_secrets?: boolean;
};

type FileFingerprint = {
  mtime: number;
  size: number;
  docId: string;
};

type State = {
  /** "dsh-session/v4" — bump when the extraction changes shape. */
  format: string;
  /** relative path (forward slashes) -> fingerprint */
  files?: Record<string, FileFingerprint>;
};

const STATE_FORMAT = "dsh-session/v4";
/** DSH session log header versions this connector understands. */
const SUPPORTED_VERSIONS = new Set([0, 3, 4]);
const DOC_TYPE = "dsh:session";
const ROOT = "~/.dsh/sessions";
/** Cap per document (UTF-16 units, about 2 bytes each) to stay well below the
 * host's 10 MB per-document limit and keep one document out of a single frame. */
const MAX_DOC_CHARS = 600_000;
/** Heading that opens every assistant block; also the prefix used when
 * de-duplicating streamed repeats. */
const HEADING = "## DSH\n";
/** Target batch size; the host rejects a frame above 16 MiB, so flush at 4 MiB. */
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* path helpers (Deno sandbox: no node:path)                           */
/* ------------------------------------------------------------------ */

const SEP = Deno.build.os === "windows" ? "\\" : "/";

function join(...parts: string[]): string {
  const filtered = parts.filter((p) => p !== "");
  if (filtered.length === 0) return "";
  let out = filtered[0].replace(/[\\/]+$/, "");
  for (const part of filtered.slice(1)) {
    out += SEP + part.replace(/^[\\/]+/, "");
  }
  return out;
}

function relKey(rel: string): string {
  return rel.split(/[\\/]+/).join("/");
}

/** `file:///` URL for a local path. Each segment is percent-encoded, but the
 * drive letter keeps its colon: `file:///C%3A/Users/...` is not a form Windows
 * tools resolve back to `C:\`, `file:///C:/Users/...` is. UNC paths keep their
 * server as the authority (`file://server/share/...`), and a `\\?\` long-path
 * prefix — which is not part of the address — is dropped. */
export function fileUrl(path: string): string {
  const longPath = /^\\\\\?\\/.test(path);
  const unc = /^\\\\[^\\?]/.test(path);
  let normalized = path.replace(/\\/g, "/");
  if (longPath) normalized = normalized.replace(/^\/\/\?\//, "");
  normalized = normalized.replace(/^\/+/, "");
  const parts = normalized.split("/");
  const encoded = parts.map((part, index) =>
    index === 0 && (/^[A-Za-z]:$/.test(part) || unc)
      ? part
      : encodeURIComponent(part)
  );
  return unc ? `file://${encoded.join("/")}` : `file:///${encoded.join("/")}`;
}

/* ------------------------------------------------------------------ */
/* text helpers                                                        */
/* ------------------------------------------------------------------ */

const INJECTED_BLOCK =
  /<(environment_context|user_instructions|agents_md|system|system_prompt|system-reminder)[^>]*>[\s\S]*?<\/\1>/gi;

/* A `session/title` can be a harness-injected message cut to ~40 characters,
 * so it keeps the opening tag and loses the closing one; the block regex above
 * cannot match it. Such a title is not a session name. */
const INJECTED_LEAD =
  /^<(environment_context|user_instructions|agents_md|system|system_prompt|system-reminder|workspace-brief)\b/i;

/* `data.source.kind` on a `user/message`. Only "user" is something the user
 * typed; everything else is injected by the harness and would otherwise be
 * indexed as their words: `agent-instructions` (the whole AGENTS.md card),
 * `time-context` / `runtime-context` (time samples, reminders),
 * `plugin:dsh-workspace-brief` (workspace rules), `plugin` (runtime snapshot),
 * `skill-catalog`, `subagent-settled`, `agent-message`,
 * `compact-checkpoint`, `user-approval`. A message with no `kind` at all is
 * kept: an older log format may not tag source at all. */
const USER_KIND = "user";

function stripInjected(text: string): string {
  return text.replace(INJECTED_BLOCK, "").trim();
}

const REDACTIONS: Array<[RegExp, string]> = [
  // A closed key block, bounded to a realistic size and closed by the *same*
  // label it opened with: an unbounded `[\s\S]*?` once swallowed 46k ordinary
  // characters between a stray `BEGIN` and an unrelated `END` line.
  [
    /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----[\s\S]{0,8192}?-----END \1-----/g,
    "<redacted-private-key>",
  ],
  // A block that was never closed (a torn log) still leaks key material: take
  // the label line plus the base64-looking lines that follow it, and stop at the
  // first line that is not key material.
  [
    /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\r?\n[A-Za-z0-9+/=]{16,4096}){0,64}/g,
    "<redacted-private-key>",
  ],
  [
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{1,}\b/g,
    "<redacted-jwt>",
  ],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "<redacted-key>"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<redacted-key>"],
  [/\bsk-anticat-[A-Za-z0-9_-]{8,}\b/g, "<redacted-key>"],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "<redacted-key>"],
  [/\bsk_[A-Za-z0-9_-]{16,}\b/g, "<redacted-key>"],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, "<redacted-key>"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "<redacted-key>"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "<redacted-key>"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted-key>"],
  [/\bBearer\s+[A-Za-z0-9._~+\/-]{20,}/g, "Bearer <redacted-token>"],
  // 64+ hex only: 40-hex is a git commit SHA (a public identifier, not a
  // secret), and redacting those mangled ordinary prose about commits.
  [/\b[0-9a-fA-F]{64,}\b/g, "<redacted-hex>"],
];

export function redact(text: string): string {
  if (typeof text !== "string") return "";
  let out = text;
  for (const [re, replacement] of REDACTIONS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function redactSecrets(text: string): string {
  return redact(text);
}

function collectText(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const item of content) {
    if (
      item && typeof item === "object" &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
    ) {
      parts.push((item as { text: string }).text);
    }
  }
  return parts;
}

/** Text carried by one streamed assistant frame.
 *
 * Only the shapes that carry assistant text are read: `{type:"text-chunks",
 * texts:[…]}` (v4 deltas) and `{chunk:{type:"text", text:"…"}}` (one-shot
 * frames). The same stream also carries `{type:"reasoning-chunks", texts:[…]}`,
 * which must never reach the index — reading every `texts` array dragged
 * 7.4 MB of private reasoning into 76 documents. */
function frameText(frame: unknown): string {
  if (!frame || typeof frame !== "object") return "";
  const f = frame as Record<string, unknown>;
  const chunk = f.chunk as Record<string, unknown> | undefined;
  if (chunk && chunk.type === "text" && typeof chunk.text === "string") {
    return chunk.text;
  }
  if (f.type !== "text-chunks") return "";
  const texts = f.texts ??
    (f.data as Record<string, unknown> | undefined)?.texts;
  if (Array.isArray(texts)) {
    return texts.filter((t) => typeof t === "string").join("");
  }
  if (typeof f.text === "string") return f.text;
  return "";
}

/** Thrown when a log is self-consistent but its format version is unknown.
 * The poll rethrows this on purpose: a new DSH format must be loud, not
 * silently skipped, so the old index stays intact and Gety shows `retrying`. */
export class UnsupportedFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedFormatError";
  }
}

/** Largest millisecond value `Date` can represent (about year 275760). */
const MAX_TIME_MS = 8.64e15;

/** A log can carry a non-time where a timestamp belongs (`time:1e20` exists in
 * the wild); `Date#toISOString` throws RangeError on it, and that throw used to
 * escape the parse guard and fail the whole poll. Return null instead so the
 * caller can fall back to mtime. */
export function isoOrNull(ms: unknown): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  if (Math.abs(ms) > MAX_TIME_MS) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Truncate without splitting a surrogate pair (a lone surrogate reaches the
 * host as U+FFFD or is dropped, shifting everything after it). */
export function truncateSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = max;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return text.slice(0, cut);
}

/* ------------------------------------------------------------------ */
/* DSH event parsing                                                   */
/* ------------------------------------------------------------------ */

export type Parsed = {
  sessionId: string;
  createdAt: number | null;
  cwd: string;
  title: string;
  updatedAt: number | null;
  turns: number;
  messages: number;
  body: string;
};

type SessionHeader = {
  type?: string;
  id?: string;
  version?: number;
  createdAt?: number;
  cwd?: string;
};

export class SessionStore {
  files: Record<string, FileFingerprint> = {};

  constructor(state?: unknown) {
    if (state && typeof state === "object") {
      const s = state as { format?: unknown; files?: unknown };
      if (
        s.format === STATE_FORMAT && s.files &&
        typeof s.files === "object" && s.files !== null &&
        !Array.isArray(s.files)
      ) {
        // Keep only entries that can drive a poll: a path, a size/mtime and a
        // document id. A malformed fingerprint would otherwise produce
        // `del(undefined)` or a spurious re-index.
        for (const [key, value] of Object.entries(s.files)) {
          const fp = value as Partial<FileFingerprint> | null;
          if (
            fp && typeof fp === "object" &&
            typeof fp.mtime === "number" && Number.isFinite(fp.mtime) &&
            typeof fp.size === "number" && Number.isFinite(fp.size) &&
            typeof fp.docId === "string" && fp.docId.length > 0
          ) {
            this.files[key] = fp as FileFingerprint;
          }
        }
      }
    }
  }

  needsRescan(): boolean {
    return Object.keys(this.files).length === 0;
  }
}

export function parseSession(raw: string, fallbackId: string): Parsed {
  const lines = raw.split("\n");
  let header: SessionHeader | null = null;
  let title = "";
  let updatedAt: number | null = null;
  let turns = 0;
  let messages = 0;
  let cwd = "";
  const blocks: string[] = [];
  const push = (heading: string, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    blocks.push(`${heading}\n${clean}`);
    messages += 1;
  };
  /** Where the streamed text of a turn currently lives, so a repeated attempt
   * of the same step can supersede it and a new step can start a new block. */
  type StreamState = {
    blockIdx: number;
    step: number | null;
    frame: number;
    attempt: number;
  };
  const streams = new Map<number, StreamState>();
  /** How many `assistant/attempt` events each turn has seen. */
  const attempts = new Map<number, number>();
  /** Synthetic frame counter for top-level `text-chunks` events. */
  const topFrames = new Map<number, number>();

  const openStream = (text: string): number => {
    blocks.push(`${HEADING}${text}`);
    messages += 1;
    return blocks.length - 1;
  };

  /** Append one streamed text fragment.
   *
   * Real v4 logs replay a step: 8 turns in this corpus carry several
   * `assistant/attempt` events, each restarting `frame.index` at 0. Two rules
   * keep the body honest without dropping real prose:
   * - same turn + same `step` → the new attempt supersedes the old one (a
   *   retry, not a continuation), so its text replaces the block;
   * - same turn + different `step` → a continuation, so it opens a new block.
   * Within one attempt a frame index that does not advance is a cumulative
   * snapshot and replaces the text instead of appending to it. */
  const appendStreamed = (
    turnKey: number,
    step: number | null,
    frameIndex: number,
    attempt: number,
    text: string,
  ) => {
    if (!text) return;
    const current = streams.get(turnKey);
    if (!current) {
      const blockIdx = openStream(text.trim());
      streams.set(turnKey, { blockIdx, step, frame: frameIndex, attempt });
      return;
    }
    if (current.attempt !== attempt) {
      if (current.step === step) {
        // Same turn and step, new attempt: a retry supersedes the previous one.
        blocks[current.blockIdx] = `${HEADING}${text.trim()}`;
        current.attempt = attempt;
        current.frame = frameIndex;
        return;
      }
      // A new step (for example after a tool call) continues the turn.
      const blockIdx = openStream(text.trim());
      streams.set(turnKey, { blockIdx, step, frame: frameIndex, attempt });
      return;
    }
    if (frameIndex > current.frame) {
      blocks[current.blockIdx] += text;
    } else {
      // A frame index that does not advance is a cumulative snapshot.
      blocks[current.blockIdx] = `${HEADING}${text.trim()}`;
    }
    current.frame = frameIndex;
  };

  /** Reconcile the streamed text of a turn with a finished message.
   *
   * Keeping both duplicates the common case (the message is built from the
   * stream), so drop the stream when the message contains it. Real logs also
   * hold turns where the stream is a status line and the message is the report,
   * or the stream is the final answer and the message is a short preface: 34
   * documents / 158 KB were lost by always overwriting. So when neither text
   * contains the other, keep both: a paraphrase is duplicated, but nothing the
   * model actually said disappears. */
  const pushAssistant = (turnKey: number, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const current = streams.get(turnKey);
    if (!current) {
      openStream(clean);
      return;
    }
    streams.delete(turnKey);
    const streamedText = blocks[current.blockIdx].slice(HEADING.length);
    if (streamedText === clean || clean.includes(streamedText)) {
      blocks[current.blockIdx] = `${HEADING}${clean}`;
      return;
    }
    if (streamedText.includes(clean)) return;
    openStream(clean);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue; // tolerate a torn trailing line
    }
    // A literal `null` (or a number/string) parses fine but has no `.type`.
    if (!event || typeof event !== "object") continue;
    const type = event.type;
    const data = (event.data ?? {}) as Record<string, unknown>;
    // The newest event time wins; logs are ordered, but a copied or clock-
    // skewed tail can carry an older stamp and must not rewind the document.
    if (
      isoOrNull(event.time) && (event.time as number) > (updatedAt ?? 0)
    ) {
      updatedAt = event.time as number;
    }

    // The first `session` event is the header, wherever it sits; any later one
    // would let a stray record retitle the document or switch its format
    // version.
    if (type === "session" && header === null) {
      header = event as SessionHeader;
      continue;
    }
    if (type === "session/title") {
      const t = data.title;
      if (typeof t === "string") {
        const cleaned = stripInjected(t);
        title = INJECTED_LEAD.test(cleaned) ? "" : cleaned;
      }
      continue;
    }
    if (type === "turn/start") {
      turns += 1;
      if (turns > 1) blocks.push("---");
      continue;
    }
    if (type === "user/message") {
      // Messages the harness injects (workspace instructions, runtime-context
      // reminders, skill catalogs, approval notices) are not something the user
      // said; keep them out of the transcript.
      const source = data.source as { kind?: unknown } | undefined;
      if (
        source && typeof source.kind === "string" &&
        source.kind !== USER_KIND
      ) {
        continue;
      }
      const text = collectText(data.content).map(stripInjected).join("\n\n");
      push("## User", text);
      continue;
    }
    if (type === "assistant/attempt") {
      // v4: streamed attempt frames; text arrives as `text-chunks` fragments
      const turnKey = typeof data.turn === "number" ? data.turn : -1;
      const step = typeof data.step === "number" ? data.step : null;
      const attempt = (attempts.get(turnKey) ?? 0) + 1;
      attempts.set(turnKey, attempt);
      const stream = data.stream;
      if (!Array.isArray(stream)) continue;
      for (const frame of stream) {
        const raw = frame as { index?: unknown } | null;
        const frameIndex = typeof raw?.index === "number"
          ? raw.index
          : (streams.get(turnKey)?.frame ?? -1) + 1;
        appendStreamed(turnKey, step, frameIndex, attempt, frameText(frame));
      }
      continue;
    }
    if (type === "text-chunks") {
      // Older logs also emit deltas as a top-level event. Kept as a fallback:
      // the matching `assistant/message` replaces it when there is one.
      const turnKey = typeof data.turn === "number" ? data.turn : -1;
      const texts = data.texts;
      if (Array.isArray(texts)) {
        const frameIndex = (topFrames.get(turnKey) ?? -1) + 1;
        topFrames.set(turnKey, frameIndex);
        appendStreamed(
          turnKey,
          null,
          frameIndex,
          0,
          texts
            .filter((t) => typeof t === "string").join(""),
        );
      }
      continue;
    }
    if (type === "assistant/message") {
      // v0 / v3: a finished assistant message with reasoning + text parts
      const message = (data.message ?? {}) as Record<string, unknown>;
      const texts = collectText(message.content);
      const turnKey = typeof data.turn === "number" ? data.turn : -1;
      pushAssistant(turnKey, texts.join("\n\n"));
    }
  }

  if (
    header && header.type === "session" &&
    !SUPPORTED_VERSIONS.has(header.version as number)
  ) {
    // A readable header with a version we do not know means DSH changed the
    // shape. Fail the whole poll so the old index survives and the sync shows
    // as retrying, instead of quietly indexing nothing from the new files.
    throw new UnsupportedFormatError(
      `unsupported DSH session format in ${fallbackId} ` +
        `(type=session version=${header.version}); ` +
        `expected version in {0,3,4}. ` +
        `The connector refuses to index or delete anything until it is updated.`,
    );
  }
  if (!header || header.type !== "session") {
    throw new Error(
      `malformed DSH session log ${fallbackId}: no {"type":"session"} event`,
    );
  }
  // Header fields are attacker-shaped input in the sense that a corrupt or
  // hand-edited log can put any JSON type here; a non-string must not reach
  // `redact()` and abort the whole poll.
  if (typeof header.cwd === "string") cwd = header.cwd;
  const sessionId = typeof header.id === "string" && header.id.length > 0
    ? header.id
    : fallbackId;

  if (!title) {
    const firstUser = blocks.find((b) => b.startsWith("## User"));
    const line = (firstUser ?? "").replace(/^## User\n/, "").split("\n")[0] ??
      "";
    title = truncateSafe(line, 60);
  }
  if (!title) title = sessionId;

  const head = [
    `# ${title}`,
    "",
    "## Session",
    `- Session ID: \`${sessionId}\``,
    `- Created: ${isoOrNull(header.createdAt) ?? "unknown"}`,
    `- Workspace: \`${cwd || "unknown"}\``,
    `- Turns: ${turns}`,
    "",
    "---",
    "",
  ].join("\n");

  return {
    sessionId,
    createdAt: typeof header.createdAt === "number" ? header.createdAt : null,
    cwd,
    title,
    updatedAt,
    turns,
    messages,
    body: head + blocks.join("\n\n") + "\n",
  };
}

/** Exact UTF-8 byte length, used for batch framing decisions. */
export function approxBytes(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes + 512;
}

export function capContent(content: string): string {
  if (content.length <= MAX_DOC_CHARS) return content;
  // Reserve room for the marker so the finished document never exceeds the cap.
  const marker = "\n\n…(truncated by connector)\n";
  return truncateSafe(content, MAX_DOC_CHARS - marker.length) + marker;
}

/** Log format version encoded in the file name: `session.v4.jsonl.zstd` → 4,
 * `session.jsonl.zstd` → 0. A session upgraded in place can leave several of
 * these side by side; only the newest one is the current transcript. */
export function fileVersion(name: string): number {
  const match = /\.v(\d+)\.jsonl\.zstd$/.exec(name);
  return match ? Number(match[1]) : 0;
}

/* ------------------------------------------------------------------ */
/* connector                                                           */
/* ------------------------------------------------------------------ */

export default class DshSessionsConnector extends Connector<Config, State> {
  /** One entry per session directory, its log files newest version first.
   *
   * Every candidate is kept, not just the newest: an in-place upgrade can leave
   * `session.v3` beside a half-written `session.v4`, and the newest file being
   * unreadable must not cost the session its document. */
  private async listFiles(
    root: string,
  ): Promise<Map<string, Array<{ key: string; path: string }>>> {
    const dirs = new Map<string, Array<{ key: string; path: string }>>();
    for await (const proj of Deno.readDir(root)) {
      if (!proj.isDirectory) continue;
      const projPath = join(root, proj.name);
      for await (const sess of Deno.readDir(projPath)) {
        if (!sess.isDirectory) continue;
        const sessPath = join(projPath, sess.name);
        const dirKey = relKey(`${proj.name}/${sess.name}`);
        const candidates: Array<
          { key: string; path: string; version: number }
        > = [];
        for await (const entry of Deno.readDir(sessPath)) {
          if (!entry.isFile || !entry.name.endsWith(".jsonl.zstd")) continue;
          candidates.push({
            key: relKey(`${proj.name}/${sess.name}/${entry.name}`),
            path: join(sessPath, entry.name),
            version: fileVersion(entry.name),
          });
        }
        if (candidates.length > 0) {
          candidates.sort((a, b) => b.version - a.version);
          dirs.set(
            dirKey,
            candidates.map(({ key, path }) => ({ key, path })),
          );
        }
      }
    }
    return dirs;
  }

  async *poll(): AsyncGenerator<PollResult, void, unknown> {
    const root = this.expandHome(ROOT);
    const redactEnabled = this.config.redact_secrets !== false;

    let dirs: Map<string, Array<{ key: string; path: string }>>;
    try {
      dirs = await this.listFiles(root);
    } catch (error) {
      throw new Error(
        `cannot list ${root}: ${
          error instanceof Error ? error.message : String(error)
        }. ` +
          `Index left untouched.`,
      );
    }
    if (dirs.size === 0) {
      const had = Object.keys(this.lastState?.files ?? {}).length;
      if (had > 0) {
        throw new Error(
          `found no session logs under ${root}, but ${had} were indexed before. ` +
            `Refusing to delete the index — check that DSH still stores sessions there, ` +
            `then restart the connector.`,
        );
      }
      yield { updates: [], state: { format: STATE_FORMAT, files: {} } };
      return;
    }

    const store = new SessionStore(this.lastState);
    const formatChanged = !!this.lastState &&
      this.lastState.format !== STATE_FORMAT;
    if (formatChanged) {
      console.info(
        `state format changed (${this.lastState?.format} -> ${STATE_FORMAT}), full resync`,
      );
    }
    // A format change means the extraction shape changed: fingerprints from
    // the old format must not suppress re-indexing, and the stored paths must
    // not be mistaken for deletions of the new format's documents.
    const previous: Record<string, FileFingerprint> = store.files;
    // Start from the previous state so *every* batch carries a complete
    // snapshot: a poll interrupted halfway must not drop the fingerprints of
    // sessions it had not reached yet — their documents would become orphans if
    // they disappear before the next poll.
    const next: Record<string, FileFingerprint> = { ...previous };
    const dirKeyOf = (key: string): string =>
      key.slice(0, key.lastIndexOf("/"));
    const previousByDir = new Map<string, string[]>();
    for (const key of Object.keys(previous)) {
      const dir = dirKeyOf(key);
      const keys = previousByDir.get(dir);
      if (keys) keys.push(key);
      else previousByDir.set(dir, [key]);
    }
    const vanishedKeys: string[] = [];
    for (const key of Object.keys(previous)) {
      if (!dirs.has(dirKeyOf(key))) vanishedKeys.push(key);
    }
    // A partially mounted disk or a permissions change can hide most of the
    // tree while still listing a few sessions; deleting on that basis would
    // wipe the index. Refuse and let the host retry instead.
    const previousCount = Object.keys(previous).length;
    if (previousCount >= 50 && vanishedKeys.length > previousCount * 0.2) {
      throw new Error(
        `refusing to delete ${vanishedKeys.length} of ${previousCount} indexed ` +
          `sessions: ${dirs.size} directories are still visible under ${root}. ` +
          `Index left untouched — check the mount or permissions.`,
      );
    }

    console.info(`scanning ${dirs.size} session directories under ${root}`);
    let batch: DocUpdate[] = [];
    let batchBytes = 0;
    let examined = 0;
    let updated = 0;
    let skipped = 0;
    let unchanged = 0;
    let deleted = 0;

    const flush = (): PollResult[] => {
      if (batch.length === 0) return [];
      const out = [{
        updates: batch,
        state: { format: STATE_FORMAT, files: { ...next } },
      }];
      batch = [];
      batchBytes = 0;
      return out;
    };

    // Emit deletions first, in the same batch as the state that forgets them.
    // If a later batch's state were persisted before its `del` reached the
    // host, the stale key would already be gone from `next` and the document
    // would linger as an orphan forever.
    for (const key of vanishedKeys) {
      const fp = previous[key];
      if (!fp) continue;
      delete next[key];
      batch.push(del(fp.docId));
      deleted += 1;
    }

    for (const candidates of dirs.values()) {
      this.signal.throwIfAborted();
      let indexedKey: string | null = null;

      // Newest version first; if it is unreadable or torn, fall back to an
      // older readable version of the same session instead of dropping it.
      for (const candidate of candidates) {
        const { key, path } = candidate;
        let stat: Deno.FileInfo;
        try {
          stat = await Deno.stat(path);
        } catch (error) {
          // The log may rotate away between listing and reading; that is not a
          // reason to abort the whole poll.
          console.error(
            `skipping unreadable session log ${path}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          // Carry the old fingerprint forward: dropping it would make the next
          // poll treat this file as new and re-index everything it holds.
          if (previous[key]) next[key] = previous[key];
          continue;
        }
        const mtime = stat.mtime?.getTime() ?? 0;
        const size = stat.size;
        const known = previous[key];
        const docId = known?.docId ??
          `dsh-session:${
            key.replace(/\.jsonl\.zstd$/, "").replace(/\//g, "~")
          }`;
        if (known && known.mtime === mtime && known.size === size) {
          next[key] = known;
          unchanged += 1;
          indexedKey = key;
          break;
        }

        let bytes: Uint8Array;
        try {
          bytes = await Deno.readFile(path);
        } catch (error) {
          console.error(
            `skipping unreadable session log ${path}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );

          if (known) next[key] = known;
          continue;
        }
        let parsed: Parsed;
        try {
          // A torn tail (caught mid-write) or a corrupt frame must not abort the
          // whole poll; the next poll will see a complete file.
          parsed = parseSession(
            new TextDecoder().decode(decompress(bytes)),
            key,
          );
        } catch (error) {
          // An unknown format version is not a torn file: rethrow so the sync
          // fails loudly and the previous index is kept.
          if (error instanceof UnsupportedFormatError) throw error;
          console.error(
            `skipping malformed session log ${path}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );

          if (known) next[key] = known;
          continue;
        }
        // A brand-new log that only got as far as its header would replace a
        // complete older version with an empty document; prefer the version
        // that actually has messages when there is one.
        if (
          parsed.messages === 0 &&
          candidate !== candidates[candidates.length - 1]
        ) {
          console.info(
            `session ${key} has no messages yet, trying the previous version`,
          );

          if (known) next[key] = known;
          continue;
        }
        // Redact before capping: a secret straddling the cut would otherwise
        // keep a prefix that no rule matches.
        let content = redactEnabled ? redact(parsed.body) : parsed.body;
        content = capContent(content);

        const url = fileUrl(path);
        const title = (redactEnabled ? redact(parsed.title) : parsed.title) ||
          parsed.sessionId || key;
        batch.push(upsert({
          id: docId,
          title: `${truncateSafe(title, 194)} (DSH)`,
          content,
          content_format: "markdown",
          doc_updated_at: isoOrNull(parsed.updatedAt) ?? isoOrNull(mtime) ??
            new Date(0).toISOString(),
          doc_type: DOC_TYPE,
          metadata: {
            url,
            created_at: isoOrNull(parsed.createdAt) ?? undefined,
            source: "dsh-sessions",
            session_id: redactEnabled
              ? redact(parsed.sessionId)
              : parsed.sessionId,
            cwd: redactEnabled ? redact(parsed.cwd) : parsed.cwd,
            turns: parsed.turns,
            messages: parsed.messages,
          },
        }));
        next[key] = { mtime, size, docId };
        batchBytes += approxBytes(content);
        updated += 1;
        indexedKey = key;
        if (batchBytes >= MAX_BATCH_BYTES) {
          for (const result of flush()) yield result;
        }
        break;
      }

      // Supersede the other versions of this session, but only after one of
      // them indexed successfully: the whole point of the fallback is that a
      // corrupt newest log must not cost the session its document. Every
      // previous key under this directory goes, including versions that no
      // longer exist on disk — otherwise their documents linger forever.
      if (indexedKey) {
        for (const key of previousByDir.get(dirKeyOf(indexedKey)) ?? []) {
          if (key === indexedKey) continue;
          const fp = previous[key];
          if (!fp) continue;
          delete next[key];
          batch.push(del(fp.docId));
          deleted += 1;
        }
      }
      // Every session directory counts, not just the ones that produced an
      // upsert: an incremental poll with mostly unchanged or skipped files must
      // still keep the host's 10-minute no-progress watchdog fed.
      // Counters are per session directory (updated / unchanged / skipped), so
      // they add up to `examined`; a directory whose newest version failed but
      // whose older version indexed is an update, not a skip.
      if (!indexedKey) skipped += 1;
      examined += 1;
      if (examined % 200 === 0) {
        console.info(
          `examined ${examined}/${dirs.size} sessions (${updated} updated, ${unchanged} unchanged, ${skipped} skipped)`,
        );
      }
    }

    for (const result of flush()) yield result;
    console.info(
      `done: ${updated} updated, ${unchanged} unchanged, ${skipped} skipped, ${deleted} deleted`,
    );
    yield { updates: [], state: { format: STATE_FORMAT, files: next } };
  }
}
