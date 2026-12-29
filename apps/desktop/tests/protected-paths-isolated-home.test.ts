import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReadPathPolicy, checkWritePathPolicy, getProtectedPathRules } from "../src/main/safety/pathPolicy";
import { buildWorkspaceSeatbeltProfile } from "../src/main/safety/seatbeltSandbox";

const realHome = process.env.HOME;

afterEach(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
});

/**
 * An isolated profile runs with another `HOME` (every acceptance launch does), but the account's
 * `~/.ssh`, `~/.aws`, the other agents' sign-in files and Jinn's own real vault stay where they
 * are. Until 2026-12-18 the protected paths were built for the override home alone, so in such a
 * run nothing stopped a real model from reading them.
 */
describe("protected paths under an overridden HOME", () => {
  it("still deny the account's own credentials, the other agents' state and Jinn's real control plane", () => {
    if (!realHome) return;
    const fakeHome = mkdtempSync(join(tmpdir(), "jinn-fake-home-"));
    try {
      process.env.HOME = fakeHome;
      for (const rule of [
        { path: join(realHome, ".ssh", "id_ed25519"), read: false, write: false },
        { path: join(realHome, ".aws", "credentials"), read: false, write: false },
        { path: join(realHome, ".claude", ".credentials.json"), read: false, write: false },
        { path: join(realHome, ".zcode", "settings.json"), read: false, write: false },
        { path: join(realHome, "Library", "Application Support", "@jinn", "desktop", "jinn", "vault", "secrets.enc"), read: false, write: false },
        { path: join(realHome, ".jinn", "MEMORY.md"), read: false, write: false },
        { path: join(realHome, ".zshrc"), read: false, write: false },
      ]) {
        expect(checkReadPathPolicy(rule.path).allowed, `read ${rule.path}`).toBe(rule.read);
        expect(checkWritePathPolicy(rule.path).allowed, `write ${rule.path}`).toBe(rule.write);
      }
      // The override home's own files are protected exactly as before.
      expect(checkReadPathPolicy(join(fakeHome, ".ssh", "id_ed25519")).allowed).toBe(false);
      expect(checkWritePathPolicy(join(fakeHome, ".jinn", "MEMORY.md")).allowed).toBe(false);
      // The rest of the account's home is off limits too. A real-model run (2026-12-19, run G) ran
      // under another HOME, found the person's earlier archives with Spotlight, read their memory
      // file and asset inventory, and passed by importing what an earlier run had written. An
      // instance on another HOME has no business in the account's home at all.
      const ordinary = checkReadPathPolicy(join(realHome, "Documents", "notes.md"));
      expect(ordinary.allowed).toBe(false);
      expect(ordinary.reason).toContain("真实家目录");
      expect(checkWritePathPolicy(join(realHome, "Documents", "notes.md")).allowed).toBe(false);

      // A directory the person authorized under that home is theirs to give: it stays readable and writable.
      const granted = join(realHome, "Documents", "granted-project");
      expect(checkReadPathPolicy(join(granted, "src", "main.ts"), granted).allowed).toBe(true);
      expect(checkWritePathPolicy(join(granted, "src", "main.ts"), granted).allowed).toBe(true);
      expect(checkReadPathPolicy(join(realHome, "Documents", "other", "a.txt"), granted).allowed).toBe(false);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("keep the rules of the override home alone when it is the account's own", () => {
    if (!realHome) return;
    process.env.HOME = realHome;
    expect(getProtectedPathRules().length).toBe(getProtectedPathRules(realHome).length);
    // The person's own Jinn, on their own home, reads and writes ordinary files exactly as before.
    expect(checkReadPathPolicy(join(realHome, "Documents", "notes.md")).allowed).toBe(true);
    expect(getProtectedPathRules().some((rule) => rule.category === "other-home")).toBe(false);
  });

  it("keep the home in use open when a profile is nested inside the account's home", () => {
    if (!realHome) return;
    const nested = join(realHome, "jinn-isolated-profile-probe");
    process.env.HOME = nested;
    expect(checkReadPathPolicy(join(nested, ".jinn", "MEMORY.md")).allowed).toBe(true);
    expect(checkReadPathPolicy(join(realHome, "Documents", "notes.md")).allowed).toBe(false);
  });

  it("carry the account's protected paths into the shell sandbox profile as well", () => {
    if (!realHome) return;
    const fakeHome = mkdtempSync(join(tmpdir(), "jinn-fake-home-"));
    try {
      process.env.HOME = fakeHome;
      // Seatbelt matches on-disk paths: a temporary directory is a link to a private one.
      // The agent's shell is where the closure applies; a server or worker process keeps its own code readable.
      const closed = { closeOtherHome: true };
      const profile = buildWorkspaceSeatbeltProfile([fakeHome], undefined, closed);
      expect(profile).toContain(`(subpath "${realpathSync.native(fakeHome)}")`);
      expect(buildWorkspaceSeatbeltProfile([fakeHome])).not.toContain(`(subpath "${realpathSync.native(realHome)}")`);
      expect(profile).toContain(`(subpath "${realpathSync.native(join(realHome, ".ssh"))}")`);
      expect(profile).toContain(`(subpath "${realpathSync.native(join(realHome, ".claude"))}")`);
      // The account's rules are in it as many times as for the account's home alone: said once,
      // not once per home asked about. (A rule that denies reading is in both groups by design.)
      const sshLines = (text: string): number => text.split("\n").filter((line) => line.includes(`${realHome}/.ssh"`)).length;
      expect(sshLines(profile)).toBeGreaterThan(0);
      expect(sshLines(profile)).toBe(sshLines(buildWorkspaceSeatbeltProfile([realHome])));
      // The whole of the account's home is closed to the shell, and Spotlight with it: its index
      // gives away what is there even where the files cannot be read.
      expect(profile).toContain(`(subpath "${realpathSync.native(realHome)}")`);
      expect(profile).toContain("com.apple.metadata.mds");
      // The person's own Jinn keeps Spotlight: there the home in use is the account's.
      expect(buildWorkspaceSeatbeltProfile([realHome], realHome, closed)).not.toContain("com.apple.metadata.mds");
      // An authorized directory under that home is given back, after the denial that would cover it.
      // A directory that certainly exists under the account's home but is not the home itself —
      // granting the closed root is a no-op by design (givenBack excludes it). The checkout may
      // live anywhere (e.g. a /tmp worktree), so the test's own folder is not a valid stand-in.
      const granted = join(realHome, "Library");
      const withGrant = buildWorkspaceSeatbeltProfile([granted], undefined, closed);
      const deniedAt = withGrant.indexOf(`(subpath "${realpathSync.native(realHome)}")`);
      const allowedAt = withGrant.lastIndexOf(`(subpath "${realpathSync.native(granted)}")`);
      expect(allowedAt).toBeGreaterThan(deniedAt);
      expect(withGrant.lastIndexOf("(allow file-read*")).toBeGreaterThan(deniedAt);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
