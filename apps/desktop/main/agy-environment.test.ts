import { beforeEach, expect, it, vi } from "vitest";
import { promisify } from "node:util";
const { execute, access } = vi.hoisted(() => ({
  execute: vi.fn(),
  access: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }),
}));
vi.mock("node:fs/promises", () => ({ access }));
import { agyEnvironment } from "./agy-environment";
beforeEach(() => vi.resetAllMocks());
it("finds the per-user Windows installation without changing PATH", async () => {
  const env = {
    LOCALAPPDATA: "C:/Users/reader/AppData/Local",
    Path: "C:/other",
  };
  access
    .mockRejectedValueOnce(new Error("missing"))
    .mockResolvedValueOnce(undefined);
  const result = await agyEnvironment(env, "win32");
  expect(result.NEOREAD_AGY_BIN?.replaceAll("\\", "/")).toBe(
    env.LOCALAPPDATA + "/Programs/antigravity/bin/agy.exe",
  );
  expect(result.Path).toBe(env.Path);
});
it("uses an absolute login-shell result without replacing inherited environment", async () => {
  execute.mockResolvedValue({ stdout: "/custom/bin/agy\n" });
  expect(
    (await agyEnvironment({ SHELL: "/bin/zsh" }, "darwin")).NEOREAD_AGY_BIN,
  ).toBe("/custom/bin/agy");
  const override = { NEOREAD_AGY_BIN: "/local/agy" };
  expect(await agyEnvironment(override, "darwin")).toBe(override);
  execute.mockRejectedValue(new Error("unavailable"));
  const env = {};
  expect(await agyEnvironment(env, "linux")).toBe(env);
});
