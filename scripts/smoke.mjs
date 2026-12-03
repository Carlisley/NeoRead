import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
const data = await mkdtemp(join(tmpdir(), "neoread-smoke-"));
const token = randomBytes(32).toString("hex");
const child = spawn(
  `./apps/desktop/bin/neoread-server${process.platform === "win32" ? ".exe" : ""}`,
  [
    "--port",
    "0",
    "--data",
    data,
    "--web",
    "apps/web/dist",
    "--connector=false",
    "--shutdown-on-stdin",
  ],
  {
    env: { ...process.env, NEOREAD_TOKEN: token },
    stdio: ["pipe", "pipe", "inherit"],
  },
);
// Closing stdin takes the same graceful shutdown path as Electron.
const exited = once(child, "exit");
try {
  const lines = createInterface({ input: child.stdout });
  let line;
  try {
    [line] = await once(lines, "line", { signal: AbortSignal.timeout(15_000) });
  } finally {
    lines.close();
  }
  const { url } = JSON.parse(line);
  const api = async (path, init = {}) => {
    const res = await fetch(url + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res;
  };
  const initial = await (await api("/api/documents")).json();
  assert.equal(initial.length, 1, "Fresh library should seed one example");
  assert.equal(initial[0].type, "pdf");
  const expected = new Set([initial[0].id]);
  for (const name of ["the-art-of-reading.epub", "reading-notes.pdf"]) {
    const form = new FormData();
    form.append(
      "file",
      new Blob([await readFile("apps/web/public/samples/" + name)]),
      name,
    );
    const doc = await (
      await api("/api/documents", { method: "POST", body: form })
    ).json();
    expected.add(doc.id);
    console.log(`Imported ${doc.type}: ${doc.title}`);
  }
  const docs = await (await api("/api/documents")).json();
  assert.equal(expected.size, 3);
  assert.deepEqual(new Set(docs.map((doc) => doc.id)), expected);
  const providers = await (await api("/api/providers")).json();
  console.log(
    "Model connections:",
    providers.map(({ id, installed, authenticated }) => ({
      id,
      configured: installed,
      authenticated,
    })),
  );
  const root = await fetch(url);
  if (!root.ok || !(await root.text()).includes("root"))
    throw new Error("web entrypoint unavailable");
  console.log("HTTP smoke passed.");
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin.end();
    const watchdog = setTimeout(() => child.kill(), 5_000);
    try {
      await exited;
    } finally {
      clearTimeout(watchdog);
    }
  }
  await rm(data, { recursive: true, force: true });
  console.log("Sidecar stopped and temporary library removed.");
}
