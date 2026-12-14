# Changelog

## 0.1.1

- Documentation only: README now documents installing from npm
  (`gety connector install --npm gety-dsh-sessions-connector`) and from the
  GitHub Release
  (`gety connector install --github
  windsky2347890/gety-dsh-sessions-connector`),
  plus the Gety UI path, before the local-folder developer instructions.
- No connector code, manifest schema, index content or `sync_version` changed
  (`sync_version` stays 10); no index rebuild is required.

## 0.1.0

- First release (publishable form).
- Indexes `~/.dsh/sessions/**/session*.jsonl.zstd` (header versions 0, 3 and 4)
  as one markdown document per session.
- Keeps user messages and assistant text only; skips system prompts, request
  context, tool calls/results, reasoning and retry noise.
- Secret redaction on by default (`sk-`, `hf_`, `ghp_`, `AIza`, `xox*`,
  `Bearer <token>` at 20+ chars, 64+ hex strings, JWT and PEM/PGP key blocks).
- Byte-aware batching: documents are capped at 600k characters and a batch is
  flushed at ~4 MiB, so a frame never approaches the host's 16 MiB limit.
- Fails loudly (poll error, index untouched) on unknown session log versions, an
  unreadable session root, or an unexpectedly empty session root.
- `sync_version: 10`; connector id is prefixed (`qmasleepy-dsh-sessions`).
- Unit tests for the parser, redaction and content cap; `tools/package.mjs`
  builds the GitHub Release assets (byte-identical manifest + zip).
- v4 streamed text (`{type:"text-chunks",texts:[…]}`) is indexed; only that
  frame type carries assistant text (`reasoning-chunks` shares the shape and
  must never reach a document). Older top-level `text-chunks` events act as a
  fallback.
- A turn where the stream and the finished message differ keeps both, so a short
  preface no longer overwrites the streamed answer (34 documents / 158 KB of
  assistant text used to disappear); when one contains the other only the longer
  one survives.
- Retries of the same `step` supersede each other, a new `step` continues the
  turn, and a cumulative snapshot replaces instead of appending.
- Only an unknown header version aborts the whole poll; a torn or corrupt file
  is skipped so one bad log cannot stop the sync.
- Unchanged, unreadable or skipped files keep their fingerprint in `state`, so
  the next poll does not re-index them (`state` no longer shrinks to empty).
- `tools/package.mjs` refuses to package when `package-lock.json` disagrees with
  `package.json`.
- `capContent` never splits a surrogate pair; `file:///` links keep the drive
  colon literal; deletions travel in the first batch so a crash cannot orphan a
  document; malformed `state` entries are ignored instead of issuing
  `del(undefined)`; redaction covers title/metadata and leaves 40-hex git SHAs
  alone; zip entries get a fixed timestamp, so builds are reproducible.
- A session directory with several log versions falls back to the newest
  readable one when the newest is torn or corrupt, and only deletes the other
  versions' documents after one version indexed successfully. A newest version
  that has no messages yet (header-only) falls back to an older _file still on
  disk_; if none is left there is nothing to fall back to.
- A poll refuses to run when it would delete more than 20% of the indexed
  sessions (≥50 indexed), which is what a missing mount looks like.
- Header fields of the wrong JSON type (`cwd`, `id`) no longer abort the poll;
  they fall back to empty / the file key.
- Approval-policy notices (`source.kind == "user-approval"`) are not indexed as
  user messages; `doc_updated_at` takes the newest event time, not the last one;
  titles fall back to the session id and never split a surrogate pair.
- A session that indexed from an older log version deletes the documents of
  every other version in its directory, including versions already removed from
  disk (they used to linger as orphans).
- Every batch now carries a complete state snapshot, so a poll interrupted
  halfway keeps the fingerprints of the sessions it had not reached yet.
- `capContent` reserves room for its truncation marker, so a capped document is
  exactly 600k characters rather than slightly over.
- The first `session` event in the log is the header, wherever it sits; a stray
  later one can no longer retitle a document or switch its format version.
- Private-key redaction is bounded: a block must close with the same label
  within 8 KB (an unbounded match once swallowed 46k characters of ordinary
  transcript between two unrelated lines), and an unterminated block still loses
  its label line and the key lines that follow it.
- Bare `-----BEGIN PRIVATE KEY-----` (PKCS#8) is redacted like the labelled
  variants; the label prefix is optional.
- Harness-injected `user/message` events are dropped unless `source.kind` is
  `user`: the filter is an allowlist, because the corpus holds 23 kinds
  (`agent-instructions`, `time-context`, `runtime-context`,
  `plugin:dsh-workspace-brief`, `plugin`, `skill-catalog`, `subagent-settled`,
  `agent-message`, `compact-checkpoint`, `user-approval`, …) and non-user kinds
  were 33% of body characters. Messages without `source` — or with a `kind` that
  is not a string — are kept, and a line that parses to `null` no longer aborts
  the file.
- A `session/title` that is a truncated injected message (opening tag, no
  closing tag, so the block rule cannot match) is discarded and the title falls
  back to the first user line, then to the session id; 7 documents used to start
  with `<system-reminder> …`. The guard also covers `<workspace-brief>` (no
  title in the corpus matched it at the time).
- `tools/package.mjs` reports a non-object `package-lock.json` instead of
  throwing a `TypeError`.
- Progress lines count every examined session directory
  (`examined N/M
  sessions`), so an incremental poll whose files are mostly
  unchanged or skipped still feeds the host's 10-minute no-progress watchdog.
  `updated`, `unchanged` and `skipped` are counted per session directory too, so
  they add up to `examined` (a session whose newest log failed but whose older
  version indexed counts as updated, not skipped).
- The completion line reports unchanged files apart from skipped ones: a cold
  run no longer claims "unchanged" for a log it had to skip.
