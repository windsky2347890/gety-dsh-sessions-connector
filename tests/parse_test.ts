// Unit tests for the DSH session parser. No network, no filesystem:
// every fixture is an inline JSONL string.
//
// Run with the bundled Deno (the project deno.json points the SDK at vendor/):
//   deno task test
import {
  approxBytes,
  capContent,
  fileUrl,
  fileVersion,
  isoOrNull,
  parseSession,
  redact,
  redactSecrets,
  SessionStore,
  truncateSafe,
  UnsupportedFormatError,
} from "../src/main.ts";

function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

function assertIncludes(haystack: string, needle: string, label: string): void {
  assert(
    haystack.includes(needle),
    `${label}: expected to include ${JSON.stringify(needle)}`,
  );
}

function assertExcludes(haystack: string, needle: string, label: string): void {
  assert(
    !haystack.includes(needle),
    `${label}: expected NOT to include ${JSON.stringify(needle)}`,
  );
}

const V4 = [
  '{"type":"session","version":4,"id":"session-1","createdAt":1700000000000,"cwd":"D:\\\\x"}',
  '{"type":"session/title","time":1700000000001,"data":{"title":"V4 标题"}}',
  '{"type":"turn/start","time":1700000000002,"data":{"turn":1}}',
  '{"type":"user/message","time":1700000000003,"data":{"content":[{"type":"text","text":"你好 V4"}]}}',
  '{"type":"assistant/attempt","time":1700000000004,"data":{"stream":[{"type":"usage"},{"type":"chunk","chunk":{"type":"text","text":"回答一"}}]}}',
  '{"type":"user/message","time":1700000000005,"data":{"content":[{"type":"text","text":"<environment_context>注入</environment_context>第二问"}]}}',
].join("\n");

Deno.test("v4: title, user and assistant text", () => {
  const parsed = parseSession(V4, "fallback");
  assert(parsed.title === "V4 标题", `title was ${parsed.title}`);
  assert(parsed.turns === 1, `turns was ${parsed.turns}`);
  assertIncludes(parsed.body, "## User\n你好 V4", "v4 body");
  assertIncludes(parsed.body, "## DSH\n回答一", "v4 body");
  assertIncludes(parsed.body, "第二问", "v4 second user message");
  assertExcludes(parsed.body, "注入", "injected context is stripped");
  assertIncludes(parsed.body, "session-1", "session id");
});

Deno.test("v4: harness-injected user messages stay out", () => {
  // Every kind observed in the real corpus (23 at the last full scan), which is
  // why the filter is an allowlist of "user" rather than a list of the kinds we
  // happened to know.
  const kinds = [
    "agent-instructions",
    "skill-catalog",
    "runtime-context",
    "time-context",
    "plugin",
    "plugin:dsh-workspace-brief",
    "plugin:dsh-protocol-status",
    "subagent-settled",
    "agent-message",
    "compact-checkpoint",
    "user-approval",
    "tool-jobs",
    "repeat-tool-reminder",
    "auto-review",
    "coordinator",
    "goal",
    "model-selection",
    "schedule",
    "subagent-report",
    "team-message",
    "tool-goal",
    "working-directory",
  ];
  const injected = kinds.map((kind, i) =>
    `{"type":"user/message","data":{"source":{"kind":"${kind}"},"content":[{"type":"text","text":"INJECTED ${kind} ${i} <system-reminder>AGENTS.md 全文</system-reminder>"}]}}`
  );
  const raw = [
    '{"type":"session","version":4,"id":"session-inj","createdAt":1700000000000}',
    '{"type":"turn/start","data":{"turn":1}}',
    ...injected,
    "null",
    '{"type":"user/message","data":{"source":{"kind":"user"},"content":[{"type":"text","text":"真正的问题"}]}}',
    // An older log may carry no source at all; that is still the user.
    '{"type":"user/message","data":{"content":[{"type":"text","text":"没有 source 的老日志"}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "真正的问题", "real user message kept");
  assertIncludes(parsed.body, "没有 source 的老日志", "untagged message kept");
  assertExcludes(parsed.body, "AGENTS.md", "agent instructions dropped");
  for (const kind of kinds) {
    assertExcludes(parsed.body, `INJECTED ${kind}`, `${kind} dropped`);
  }
  assert(parsed.messages === 2, `messages was ${parsed.messages}`);
});

Deno.test("v4: text-chunks frames are indexed", () => {
  const raw = [
    '{"type":"session","version":4,"id":"session-tc","createdAt":1700000000000}',
    '{"type":"turn/start","data":{"turn":1}}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"问"}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"step":1,"stream":[' +
    '{"type":"text-chunks","index":0,"texts":["正文上"]},' +
    '{"type":"usage"},' +
    '{"type":"text-chunks","index":1,"texts":["半","，正文下"]}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "## DSH\n正文上半，正文下", "streamed body");
});

Deno.test("v4: assistant/message wins over the same turn's stream", () => {
  // Real v4 logs can carry both the streamed deltas and the finished message.
  const raw = [
    '{"type":"session","version":4,"id":"session-dup","createdAt":1700000000000}',
    '{"type":"turn/start","data":{"turn":1}}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"问"}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[{"type":"text-chunks","texts":["最终回答"]}]}}',
    '{"type":"assistant/message","data":{"turn":1,"message":{"content":[{"type":"text","text":"最终回答"}]}}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  const count = parsed.body.split("最终回答").length - 1;
  assert(count === 1, `assistant text must appear once, got ${count}`);
});

Deno.test("v4: reasoning-chunks never reach the body", () => {
  const raw = [
    '{"type":"session","version":4,"id":"session-r","createdAt":1700000000000}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"问"}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[' +
    '{"type":"reasoning-chunks","texts":["私有推理"]},' +
    '{"type":"text-chunks","texts":["公开回答"]}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "公开回答", "assistant text kept");
  assertExcludes(parsed.body, "私有推理", "reasoning dropped");
});

Deno.test("v4: stream and message that differ are both kept", () => {
  // A retried turn can stream text the finished message never repeats.
  const raw = [
    '{"type":"session","version":4,"id":"session-diff","createdAt":1700000000000}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[{"type":"text-chunks","texts":["流式独有段落"]}]}}',
    '{"type":"assistant/message","data":{"turn":1,"message":{"content":[{"type":"text","text":"成品消息段落"}]}}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "流式独有段落", "streamed text is not dropped");
  assertIncludes(parsed.body, "成品消息段落", "finished message kept");
});

Deno.test("v4: a subset message keeps the fuller stream", () => {
  const raw = [
    '{"type":"session","version":4,"id":"session-sub","createdAt":1700000000000}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[{"type":"text-chunks","texts":["完整回答，尾巴"]}]}}',
    '{"type":"assistant/message","data":{"turn":1,"message":{"content":[{"type":"text","text":"完整回答"}]}}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "完整回答，尾巴", "fuller stream kept");
  assert(
    !parsed.body.includes("完整回答\n\n完整回答"),
    "the shorter message must not be appended",
  );
});

Deno.test("v4: replayed stream frames do not duplicate the body", () => {
  // A retried attempt replays its text: a repeated delta and a cumulative
  // snapshot both must leave the body unchanged.
  const raw = [
    '{"type":"session","version":4,"id":"session-replay","createdAt":1700000000000}',
    '{"type":"turn/start","data":{"turn":1}}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"问"}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[' +
    '{"type":"text-chunks","texts":["甲"]},' +
    '{"type":"text-chunks","texts":["甲"]},' +
    '{"type":"text-chunks","texts":["甲乙"]}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[' +
    '{"type":"text-chunks","texts":["甲乙"]}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"stream":[' +
    '{"type":"text-chunks","texts":["甲乙丙"]}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(
    parsed.body,
    "## DSH\n甲乙丙",
    "snapshot replaces earlier text",
  );
  const count = parsed.body.split("## DSH").length - 1;
  assert(count === 1, `one assistant block expected, got ${count}`);
  assert(
    !parsed.body.includes("甲乙甲乙"),
    "replayed frames must not concatenate",
  );
});

Deno.test("v4: a retry of the same step supersedes the earlier attempt", () => {
  const raw = [
    '{"type":"session","version":4,"id":"session-retry","createdAt":1700000000000}',
    '{"type":"assistant/attempt","data":{"turn":1,"step":3,"stream":[' +
    '{"type":"text-chunks","index":1,"texts":["第一次草稿"]}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"step":3,"stream":[' +
    '{"type":"text-chunks","index":1,"texts":["第二次草稿"]}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "第二次草稿", "latest attempt kept");
  assertExcludes(parsed.body, "第一次草稿", "superseded attempt dropped");
});

Deno.test("v4: a new step continues the same turn", () => {
  const raw = [
    '{"type":"session","version":4,"id":"session-step","createdAt":1700000000000}',
    '{"type":"assistant/attempt","data":{"turn":1,"step":1,"stream":[' +
    '{"type":"text-chunks","index":1,"texts":["先看文件"]}]}}',
    '{"type":"assistant/attempt","data":{"turn":1,"step":2,"stream":[' +
    '{"type":"text-chunks","index":1,"texts":["改完了"]}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "先看文件", "earlier step kept");
  assertIncludes(parsed.body, "改完了", "later step kept");
});

Deno.test("v0: top-level text-chunks is a fallback when no message exists", () => {
  const raw = [
    '{"type":"session","version":0,"id":"session-tc0","createdAt":1700000000000}',
    '{"type":"turn/start","data":{"turn":1}}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"问"}]}}',
    '{"type":"text-chunks","data":{"turn":1,"texts":["只有流式片段"]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "只有流式片段", "top-level stream fallback");
});

Deno.test("v3: assistant/message keeps text but drops reasoning", () => {
  const raw = [
    '{"type":"session","version":3,"id":"session-3","createdAt":1700000000000,"cwd":"D:\\\\w"}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"你好 V3"}]}}',
    '{"type":"assistant/message","data":{"message":{"content":[{"type":"reasoning","text":"内部推理"},{"type":"text","text":"回答三"}]}}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "你好 V3", "v3 user");
  assertIncludes(parsed.body, "回答三", "v3 assistant");
  assertExcludes(parsed.body, "内部推理", "v3 reasoning dropped");
  assert(parsed.title === "你好 V3", `v3 fallback title was ${parsed.title}`);
});

Deno.test("v0: assistant/message is parsed like v3", () => {
  const raw = [
    '{"type":"session","version":0,"id":"session-0","createdAt":1700000000000}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"零版问题"}]}}',
    '{"type":"assistant/message","data":{"message":{"content":[{"type":"text","text":"零版回答"}]}}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "零版问题", "v0 user");
  assertIncludes(parsed.body, "零版回答", "v0 assistant");
});

Deno.test("torn trailing line is tolerated", () => {
  const parsed = parseSession(V4 + '\n{"type":"assistant/att', "fallback");
  assert(parsed.title === "V4 标题", "torn line must not break parsing");
});

Deno.test("garbage timestamps do not throw", () => {
  assert(isoOrNull(1e20) === null, "1e20 is out of range");
  assert(isoOrNull(Number.NaN) === null, "NaN is not a time");
  assert(isoOrNull("1700000000000") === null, "a string is not a time");
  assert(
    isoOrNull(1700000000000) === "2023-11-14T22:13:20.000Z",
    "a real time still converts",
  );

  const raw = [
    '{"type":"session","version":4,"id":"session-t","createdAt":1e20}',
    '{"type":"user/message","time":1e20,"data":{"content":[{"type":"text","text":"时间坏掉"}]}}',
    '{"type":"assistant/attempt","time":1e20,"data":{"turn":1,"stream":[{"type":"text-chunks","texts":["照常回答"]}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertIncludes(parsed.body, "照常回答", "body still parsed");
  assert(parsed.createdAt === 1e20, "raw createdAt is still reported");
});

Deno.test("a non-string header field does not abort the poll", () => {
  const raw = [
    '{"type":"session","version":4,"id":123,"cwd":{"x":1},"createdAt":1700000000000}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"还能解析"}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback-id");
  assert(parsed.sessionId === "fallback-id", "bad id falls back to the key");
  assert(parsed.cwd === "", "bad cwd is dropped");
  assertIncludes(parsed.body, "还能解析", "body still parsed");
});

Deno.test("approval-policy notices are not user messages", () => {
  const raw = [
    '{"type":"session","version":4,"id":"s","createdAt":1700000000000}',
    '{"type":"user/message","data":{"source":{"kind":"user-approval"},"content":[{"type":"text","text":"The approval policy changed"}]}}',
    '{"type":"user/message","data":{"content":[{"type":"text","text":"真的问题"}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assertExcludes(parsed.body, "approval policy", "injected notice dropped");
  assertIncludes(parsed.body, "真的问题", "real message kept");
});

Deno.test("the newest event time wins", () => {
  const raw = [
    '{"type":"session","version":4,"id":"s","createdAt":1700000000000}',
    '{"type":"user/message","time":1700000005000,"data":{"content":[{"type":"text","text":"a"}]}}',
    '{"type":"user/message","time":1700000003000,"data":{"content":[{"type":"text","text":"b"}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assert(parsed.updatedAt === 1700000005000, `got ${parsed.updatedAt}`);
});

Deno.test("unknown version fails loudly", () => {
  let threw = false;
  try {
    parseSession('{"type":"session","version":9,"id":"x"}', "bad.jsonl.zstd");
  } catch (error) {
    threw = true;
    assert(
      error instanceof UnsupportedFormatError,
      "unknown version must throw UnsupportedFormatError so the poll aborts",
    );
    assertIncludes(
      String(error),
      "unsupported DSH session format",
      "error message",
    );
    assertIncludes(String(error), "bad.jsonl.zstd", "error names the file");
  }
  assert(threw, "v9 must throw");
});

Deno.test("missing header is a malformed file, not a format change", () => {
  let threw = false;
  try {
    parseSession('{"type":"user/message","data":{}}', "empty.jsonl.zstd");
  } catch (error) {
    threw = true;
    assert(
      !(error instanceof UnsupportedFormatError),
      "a headerless file must not abort the whole poll",
    );
  }
  assert(threw, "no header must throw");
});

Deno.test("redaction removes common secret shapes", () => {
  const text =
    "key sk-abcdefghijklmnop1234 token hf_ABCDEFGHIJKLMNOPQRSTUVWX " +
    "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 " + "a".repeat(64);
  const out = redact(text);
  assertExcludes(out, "sk-abcdefghijklmnop1234", "openai key");
  assertExcludes(out, "hf_ABCDEFGHIJKLMNOPQRSTUVWX", "hf key");
  assertExcludes(out, "ghp_", "github token");
  assertIncludes(out, "<redacted-key>", "marker");

  // A 40-hex git SHA is an identifier, not a secret: it must survive.
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert(redact(sha) === sha, "git SHA must not be redacted");

  // Shapes caught by the rules added after review R1.
  assertExcludes(
    redact("AKIAIOSFODNN7EXAMPLE"),
    "AKIAIOSFODNN7EXAMPLE",
    "aws key",
  );
  assertExcludes(
    redact("github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123456789"),
    "github_pat_",
    "github PAT",
  );
  // Real shapes: the earlier fixtures were placeholders that matched nothing,
  // so these assertions passed even with redaction disabled.
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7bq9\n" +
    "-----END RSA PRIVATE KEY-----";
  assertExcludes(redact(pem), "MIIEowIBAAKCAQEA7bq9", "pem private key");
  assertIncludes(redact(pem), "<redacted-private-key>", "pem marker");

  const pgp = "-----BEGIN PGP PRIVATE KEY BLOCK-----\nxyz\n" +
    "-----END PGP PRIVATE KEY BLOCK-----";
  assertExcludes(redact(pgp), "BEGIN PGP PRIVATE KEY", "pgp private key");

  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc";
  assertExcludes(redact(jwt), "eyJhbGciOiJIUzI1NiJ9", "jwt");
  assertIncludes(redact(jwt), "<redacted-jwt>", "jwt marker");
  assertExcludes(redact("sk_abcdef1234567890abcdef"), "sk_abcdef", "sk_ key");
  assertExcludes(
    redact("sk-anticat-abc123xyz"),
    "sk-anticat-abc123xyz",
    "sk-anticat key",
  );
  assert(
    redactSecrets("sk-abcdefghijklmnop1234").includes("<redacted-key>"),
    "redactSecrets alias",
  );
});

Deno.test("key blocks are bounded and an unterminated one still redacts", () => {
  const begin = "-----BEGIN RSA PRIVATE KEY-----";
  const body = `MIIEowIBAAKCAQEA${"Q2x4dW1w".repeat(8)}`;

  // A torn log can end before END: the label line and key lines must still go.
  const truncated = `${begin}\n${body}`;
  const cut = redact(truncated);
  assertExcludes(cut, "MIIEowIBAAKCAQEA", "unterminated key body");
  assertIncludes(cut, "<redacted-private-key>", "unterminated marker");

  // A stray BEGIN followed by prose and an unrelated END once swallowed 46k
  // characters of a transcript; the block must stop at the first non-key line.
  const prose = "lorem ipsum dolor sit amet ".repeat(200);
  const stray = `${begin}\n${prose}\n-----END CERTIFICATE-----`;
  const kept = redact(stray);
  assertIncludes(kept, prose, "prose after a stray BEGIN survives");
  assertExcludes(kept, begin, "the stray BEGIN line is redacted");

  // PKCS#8: no algorithm word before PRIVATE KEY.
  const keyBody = "Zm9vYmFy".repeat(10);
  const bare =
    `-----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----`;
  assertExcludes(redact(bare), keyBody, "bare PKCS#8 body");

  // A torn log can leave the whole key on one long line with no newline.
  const longLine = `-----BEGIN PRIVATE KEY-----\n${"Zm9vYmFy".repeat(200)}`;
  assertExcludes(redact(longLine), "Zm9vYmFy", "long unclosed line");
});

Deno.test("state format change discards old fingerprints", () => {
  const files = {
    "a/b/session.v4.jsonl.zstd": { mtime: 1, size: 2, docId: "dsh-session:a" },
  };
  const same = new SessionStore({ format: "dsh-session/v4", files });
  assert(
    Object.keys(same.files).length === 1,
    "same format keeps fingerprints",
  );
  assert(!same.needsRescan(), "same format does not need rescan");

  const changed = new SessionStore({ format: "dsh-session/v3", files });
  assert(
    Object.keys(changed.files).length === 0,
    "format change drops fingerprints",
  );
  assert(changed.needsRescan(), "format change needs rescan");

  assert(new SessionStore(undefined).needsRescan(), "no state needs rescan");
});

Deno.test("approxBytes counts UTF-8 bytes exactly", () => {
  assert(approxBytes("a") === 513, `ascii: ${approxBytes("a")}`);
  assert(approxBytes("你") === 515, `cjk: ${approxBytes("你")}`);
  assert(approxBytes("😀") === 516, `astral: ${approxBytes("😀")}`);
});

Deno.test("capContent truncates only oversized documents", () => {
  const small = "x".repeat(1000);
  assert(capContent(small) === small, "small content unchanged");
  const big = "x".repeat(700_000);
  const capped = capContent(big);
  assert(capped.length < big.length, "big content truncated");
  assertIncludes(capped, "truncated by connector", "truncation marker");
  assert(capped.length === 600_000, `capped length was ${capped.length}`);

  // An emoji straddling the cut must not leave a lone surrogate behind.
  const straddle = "a".repeat(599_999) + "😀" + "b";
  const cut = capContent(straddle);
  const beforeMarker = cut.slice(0, cut.indexOf("\n\n…"));
  const lastCode = beforeMarker.charCodeAt(beforeMarker.length - 1);
  assert(
    !(lastCode >= 0xd800 && lastCode <= 0xdbff),
    "truncation must not split a surrogate pair",
  );
});

Deno.test("fileUrl keeps the drive colon literal", () => {
  assert(
    fileUrl("C:\\Users\\QMasleepy\\a b\\文件.md") ===
      "file:///C:/Users/QMasleepy/a%20b/%E6%96%87%E4%BB%B6.md",
    `unexpected url: ${fileUrl("C:\\Users\\QMasleepy\\a b\\文件.md")}`,
  );
  assert(
    fileUrl("D:/Tools/x.md") === "file:///D:/Tools/x.md",
    "forward slashes keep working",
  );
  assert(
    fileUrl("\\\\server\\share\\a b.md") === "file://server/share/a%20b.md",
    "UNC keeps the server as authority",
  );
  assert(
    fileUrl("\\\\?\\C:\\a b\\c.md") === "file:///C:/a%20b/c.md",
    "the long-path prefix is dropped",
  );
});

Deno.test("truncateSafe never splits a surrogate pair", () => {
  const text = "a".repeat(59) + "😀" + "tail";
  const cut = truncateSafe(text, 60);
  const last = cut.charCodeAt(cut.length - 1);
  assert(!(last >= 0xd800 && last <= 0xdbff), "no lone high surrogate");
  assert(cut.length === 59, `expected 59 units, got ${cut.length}`);
});

Deno.test("SessionStore ignores malformed state entries", () => {
  const good = { mtime: 1, size: 2, docId: "dsh-session:a" };
  const store = new SessionStore({
    format: "dsh-session/v4",
    files: {
      "a/b/session.v4.jsonl.zstd": good,
      "missing-id/session.v4.jsonl.zstd": { mtime: 1, size: 2 },
      "bad-mtime/session.v4.jsonl.zstd": { mtime: "x", size: 2, docId: "d" },
    },
  });
  assert(
    Object.keys(store.files).length === 1,
    `only valid fingerprints survive, got ${Object.keys(store.files).length}`,
  );
  const arrayState = new SessionStore({
    format: "dsh-session/v4",
    files: [good],
  });
  assert(
    Object.keys(arrayState.files).length === 0,
    "an array is not a fingerprint map",
  );
});

Deno.test("fileVersion picks the newest log in a session directory", () => {
  assert(fileVersion("session.jsonl.zstd") === 0, "unversioned log is 0");
  assert(fileVersion("session.v3.jsonl.zstd") === 3, "v3 log");
  assert(fileVersion("session.v4.jsonl.zstd") === 4, "v4 log");
  // 14 > 9 numerically, even though "14" < "9" as a string.
  assert(
    fileVersion("session.v14.jsonl.zstd") >
      fileVersion("session.v9.jsonl.zstd"),
    "numeric order",
  );
});

Deno.test("a mid-file session event does not replace the header", () => {
  const raw = [
    '{"type":"session","version":4,"id":"session-real","createdAt":1700000000000}',
    '{"type":"session/title","time":1700000000001,"data":{"title":"真标题"}}',
    '{"type":"user/message","time":1700000000002,"data":{"content":[{"type":"text","text":"问题"}]}}',
    '{"type":"assistant/message","time":1700000000003,"data":{"message":{"content":[{"type":"text","text":"回答"}]}}}',
    // A stray record mid-file must not switch the version or the title.
    '{"type":"session","version":9,"id":"session-impostor"}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  assert(parsed.title === "真标题", `title was ${parsed.title}`);
  assert(parsed.sessionId === "session-real", `id was ${parsed.sessionId}`);
  assertIncludes(parsed.body, "回答", "assistant text survives");
});

Deno.test("a title cut out of an injected message is not a title", () => {
  // DSH titles are the first ~40 characters of a turn; when the turn starts
  // with an injected message the title keeps the opening tag and loses the
  // closing one, which the block rule cannot match.
  const raw = [
    '{"type":"session","version":4,"id":"session-cut","createdAt":1700000000000}',
    '{"type":"session/title","time":1700000000001,"data":{"title":"<system-reminder> You are teammate \\"refu"}}',
    '{"type":"user/message","time":1700000000002,"data":{"content":[{"type":"text","text":"正常问题"}]}}',
  ].join("\n");
  const parsed = parseSession(raw, "fallback");
  // The injected title is dropped; the title falls back to the first user line,
  // and to the session id when even that is empty.
  assert(parsed.title === "正常问题", `title was ${parsed.title}`);
  assertExcludes(parsed.body, "<system-reminder>", "tag stays out of the body");
  assertIncludes(parsed.body, "正常问题", "body still has the question");

  // A title that carried a complete injected block loses it and keeps the rest.
  const mixed = [
    '{"type":"session","version":4,"id":"session-mixed","createdAt":1700000000000}',
    '{"type":"session/title","time":1700000000001,"data":{"title":"修复连接器 <system-reminder>x</system-reminder> 审核"}}',
  ].join("\n");
  const parsedMixed = parseSession(mixed, "fallback");
  assert(
    parsedMixed.title === "修复连接器  审核",
    `mixed title was ${JSON.stringify(parsedMixed.title)}`,
  );

  // `<workspace-brief>` is another injected tag a title can be cut out of.
  const brief = [
    '{"type":"session","version":4,"id":"session-brief","createdAt":1700000000000}',
    '{"type":"session/title","time":1700000000001,"data":{"title":"<workspace-brief> 工作区规则 \\"refu"}}',
  ].join("\n");
  const parsedBrief = parseSession(brief, "fallback");
  assert(
    parsedBrief.title === "session-brief",
    `title was ${parsedBrief.title}`,
  );
});
