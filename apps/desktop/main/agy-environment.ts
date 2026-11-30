import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { posix, win32 } from "node:path";

// Finder and Start Menu launches may not inherit the terminal's PATH. Resolve
// just agy: changing PATH here would also change how every other worker starts.
export async function agyEnvironment(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
) {
  if (env.NEOREAD_AGY_BIN) return env;
  try {
    if (platform === "win32") {
      if (!env.LOCALAPPDATA) return env;
      // Prefer an installation already on PATH over the per-user default.
      const onPath = (env.Path ?? env.PATH ?? "")
        .split(";")
        .filter(win32.isAbsolute);
      for (const dir of [
        ...onPath,
        win32.join(env.LOCALAPPDATA, "Programs", "antigravity", "bin"),
      ]) {
        const path = win32.join(dir, "agy.exe");
        try {
          await access(path, constants.X_OK);
          return { ...env, NEOREAD_AGY_BIN: path };
        } catch {
          /* try next directory */
        }
      }
    } else {
      const { stdout } = await promisify(execFile)(
        env.SHELL || "/bin/sh",
        ["-lc", "command -v agy"],
        { env, timeout: 2000, maxBuffer: 16384 },
      );
      const path = stdout.trim().split("\n").at(-1)?.trim();
      if (path && posix.isAbsolute(path))
        return { ...env, NEOREAD_AGY_BIN: path };
    }
  } catch {
    /* An optional CLI must never prevent the reader from starting. */
  }
  return env;
}
