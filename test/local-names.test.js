import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { initWorkspace, readIndex, writeIndex } from "../src/core/config.js";
import { ChangeType, computeDiff } from "../src/core/diff.js";
import { partitionRepresentable, unrepresentableNameReason } from "../src/core/local-names.js";
import { executeStaged } from "../src/core/sync.js";
import { md5 } from "../test-support/fake-drive.js";
import { createTempDirectory } from "../test-support/workspace.js";

// Drive allows names Windows cannot store. Such an item can never be
// downloaded, so it must be skipped and reported — not failed on every sync.

test("Windows-forbidden characters make a name unrepresentable", () => {
  for (const name of ['a?b.json', "a:b", "a*b", 'a"b', "a<b", "a>b", "a|b", "a\\b", "a\u0001b"]) {
    assert.match(
      unrepresentableNameReason(`docs/${name}`, "win32") ?? "",
      /Windows does not allow/,
      name
    );
  }
});

test("the reason names the offending segment and character", () => {
  const reason = unrepresentableNameReason("sim/captures/002_v1_messages?beta=true.json", "win32");
  assert.equal(reason, 'name contains "?", which Windows does not allow');
});

test("a folder in the middle of the path makes everything beneath it unrepresentable", () => {
  assert.equal(
    unrepresentableNameReason("what?/inside/ok.txt", "win32"),
    'folder "what?" contains "?", which Windows does not allow'
  );
});

test("trailing dots and spaces, and reserved device names, are unrepresentable on Windows", () => {
  for (const name of ["notes.", "notes ", "CON", "con.txt", "Nul", "aux.log", "COM1", "lpt9.dat"]) {
    assert.ok(unrepresentableNameReason(`docs/${name}`, "win32"), name);
  }
});

test("ordinary names, including Chinese, spaces and leading dots, are fine", () => {
  for (const name of [
    "講義.pdf", "ch06 (E3 245401).pdf", ".gitignore", "a b.txt", "console.log", "COM10", "auxiliary.txt", "a-b_c.json",
  ]) {
    assert.equal(unrepresentableNameReason(`當期課程/${name}`, "win32"), null, name);
  }
});

test("other systems store any name Drive allows", () => {
  for (const platform of ["linux", "darwin"]) {
    assert.equal(unrepresentableNameReason("a?b/CON/c:d.txt", platform), null);
  }
});

test("partitionRepresentable separates storable items from the rest", () => {
  const items = [{ path: "ok.txt" }, { path: "bad?.txt" }, { path: "dir/CON" }];

  const win = partitionRepresentable(items, "win32");
  assert.deepEqual(win.kept, [{ path: "ok.txt" }]);
  assert.deepEqual(win.skipped.map((entry) => entry.path), ["bad?.txt", "dir/CON"]);
  assert.ok(win.skipped.every((entry) => entry.reason));

  assert.deepEqual(partitionRepresentable(items, "linux"), { kept: items, skipped: [] });
});

// ── diff ─────────────────────────────────────────────────────────────

const remote = (id, filePath, extra = {}) => ({ id, path: filePath, md5Checksum: `${id}-md5`, ...extra });

test("computeDiff does not stage a download for a name Windows cannot store", () => {
  const remoteFiles = [
    remote("a", "docs/ok.txt"),
    remote("b", "captures/002_v1_messages?beta=true.json"),
  ];

  const diff = computeDiff(null, remoteFiles, {}, { platform: "win32" });

  assert.deepEqual(
    diff.changes.map((change) => `${change.changeType} ${change.path}`),
    [`${ChangeType.REMOTE_ADDED} docs/ok.txt`]
  );
  assert.deepEqual(diff.skippedNames.map((entry) => entry.path), ["captures/002_v1_messages?beta=true.json"]);
});

test("computeDiff skips everything under a folder Windows cannot store", () => {
  const remoteFiles = [
    remote("f", "bad?dir", { isFolder: true }),
    remote("c", "bad?dir/inner.txt"),
    remote("d", "good/inner.txt"),
  ];

  const diff = computeDiff(null, remoteFiles, {}, { platform: "win32" });

  assert.deepEqual(
    diff.changes.map((change) => change.path),
    ["good/inner.txt"]
  );
  assert.equal(diff.skippedNames.length, 2);
});

test("computeDiff on a system that can store the name syncs it as usual", () => {
  const diff = computeDiff(null, [remote("b", "captures/a?b.json")], {}, { platform: "linux" });

  assert.deepEqual(diff.changes.map((change) => change.path), ["captures/a?b.json"]);
  assert.deepEqual(diff.skippedNames, []);
});

test("a skipped name never turns into a deletion on Drive", () => {
  // Nothing exists locally for it, which must not read as a local deletion.
  const snapshot = { files: {}, localFiles: {} };
  const diff = computeDiff(snapshot, [remote("b", "a?b.json")], {}, { platform: "win32" });

  assert.deepEqual(diff.changes, []);
  assert.equal(diff.isClean, true);
});

// ── folders that Drive holds only through items left out of the sync ─────

const emptyLocalFolder = (folderPath) => ({ [folderPath]: { localPath: folderPath, isFolder: true, size: 0, md5: null } });

test("an empty local folder is not new when Drive holds it only through unstorable names", () => {
  // On Windows the folder exists but cannot hold the files Drive has in it.
  const diff = computeDiff(null, [remote("b", "captures/a?b.json")], emptyLocalFolder("captures"), { platform: "win32" });

  assert.deepEqual(diff.changes, []);
});

test("an empty local folder is not new when Drive holds it only through ignored files", (t) => {
  const root = createTempDirectory(t, "aethel-names-");
  fs.writeFileSync(path.join(root, ".aethelignore"), "*.log\n");

  const diff = computeDiff(null, [remote("l", "logs/run.log")], emptyLocalFolder("logs"), { root, platform: "linux" });

  assert.deepEqual(diff.changes, []);
});

test("an empty local folder that Drive does not have at all is still a local addition", (t) => {
  const root = createTempDirectory(t, "aethel-names-");
  fs.writeFileSync(path.join(root, ".aethelignore"), "*.log\n");

  const diff = computeDiff(null, [remote("l", "logs/run.log")], emptyLocalFolder("fresh"), { root, platform: "linux" });

  assert.deepEqual(
    diff.changes.map((change) => `${change.changeType} ${change.path}`),
    [`${ChangeType.LOCAL_ADDED} fresh`]
  );
});
// ── executor ─────────────────────────────────────────────────────────

async function asWindows(fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

test("executeStaged drops a staged download it can never perform and still does the rest", async (t) => {
  const root = createTempDirectory(t, "aethel-names-");
  initWorkspace(root, null, "My Drive");
  const body = Buffer.from("fine");
  writeIndex(root, {
    staged: [
      { action: "download", path: "ok.txt", localPath: "ok.txt", fileId: "ok", remoteMimeType: "text/plain", remoteMd5Checksum: md5(body) },
      { action: "download", path: "caps/a?b.json", localPath: "caps/a?b.json", fileId: "bad", remoteMimeType: "text/plain", remoteMd5Checksum: md5(body) },
    ],
  });
  const drive = { files: { async get() { return { data: Readable.from([body]) }; } } };

  const result = await asWindows(() => executeStaged(drive, root));

  assert.deepEqual(result.errors, []);
  assert.equal(result.downloaded, 1);
  assert.deepEqual(result.skipped.map((entry) => entry.path), ["caps/a?b.json"]);
  assert.match(result.summary, /1 skipped \(name not valid on this system\)/);
  assert.equal(fs.readFileSync(path.join(root, "ok.txt"), "utf8"), "fine");
  assert.deepEqual(readIndex(root).staged, [], "the dropped entry does not stay staged");
});

test("executeStaged drops a folder move to a name Windows cannot store", async (t) => {
  const root = createTempDirectory(t, "aethel-names-");
  initWorkspace(root, null, "My Drive");
  fs.mkdirSync(path.join(root, "old"));
  writeIndex(root, {
    staged: [{ action: "move_local", path: "new?dir", localPath: "new?dir", sourcePath: "old" }],
  });

  const result = await asWindows(() => executeStaged({ files: {} }, root));

  assert.deepEqual(result.errors, []);
  assert.equal(result.skipped.length, 1);
  assert.equal(fs.existsSync(path.join(root, "old")), true, "the source is left where it is");
  assert.deepEqual(readIndex(root).staged, []);
});
