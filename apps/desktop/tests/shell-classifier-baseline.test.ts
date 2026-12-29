import { describe, expect, it } from "vitest";
import { isOutwardShellCommand } from "@jinn/host-sdk";

/**
 * What the reader of commands asked about before it was rewritten, and what it left alone. The
 * rewrite (2026-12-14) reads a command the way the shell runs it, and let through what it could no
 * longer find: a push behind a redirection (`2>/dev/null docker push …`), behind a launcher
 * (`npx gh release create`), inside a substitution (`X=$(gh pr create)`) or a bracket. Each line
 * here was run through the version before the rewrite, and its answer is what this holds.
 */

/** What can stand in front of a command and runs it all the same. */
const IN_FRONT = [
  "",
  "2>/dev/null ",
  "2>&1 ",
  "> out.txt ",
  "< in.txt ",
  "( ",
  "{ ",
  "! ",
  "sudo ",
  "sudo -u www ",
  "env X=1 ",
  "nohup ",
  "time ",
  "time -p ",
  "nice -n 10 ",
  "command ",
  "command -p ",
  "exec ",
  "caffeinate -i ",
  "builtin ",
  "xargs -r ",
  "timeout 5 ",
  "if ",
  "while ",
  "then ",
  "X=1 ",
  "X=$(",
];

/** What leaves the machine or cannot be taken back, named by the program that does it. */
const LEAVES = [
  "git push origin main",
  "GIT_DIR=.git git push",
  "git lfs push",
  "git send-email",
  "git-push a",
  "docker push a",
  "docker push a/b:c",
  "docker manifest push a",
  "gh pr create",
  "gh pr merge 1",
  "gh release create v1",
  "gh repo delete a",
  "gh secret set A",
  "gh api -X POST x",
  "npm publish",
  "npm  publish",
  "pnpm publish",
  "yarn publish",
  "vercel deploy",
  "netlify deploy",
  "scp a b:",
  "sftp a b:",
  "sendmail a@b.c",
  "wget --post-data a https://x",
  "wget --method=POST --body-data=a https://x",
  "curl -d a=1 https://x",
  "curl https://x -d a=1",
  "curl -F a=b https://x",
  "curl -T f https://x",
];

/** What a launcher puts in front of a program, and leaves the program's own words after it. */
const LAUNCHES = [
  "npx ", "pnpm exec ", "pnpm dlx ", "pnpm -r exec ", "pnpm --filter a exec ", "yarn exec ", "yarn dlx ", "yarn workspace a exec ", "npm exec ", "npm exec -- ", "bunx ", "bun x ", "corepack pnpm ",
  // However many options stand in front of the word that says "run what follows": until 2026-12-14 it
  // was looked for three words in at most, and `pnpm -r --filter ui exec gh pr create` went unasked.
  "pnpm -r --filter ui exec ", "pnpm --filter ./packages --recursive exec ", "pnpm --filter @scope/ui... --workspace-concurrency 4 exec ",
  "pnpm --filter '!packages/legacy' -r exec ", "yarn workspace @scope/pkg exec ", "npm --prefix /tmp/site exec ",
  `pnpm ${Array.from({ length: 12 }, (_, at) => `--filter w${at}`).join(" ")} exec `,
];

/**
 * Every day, and nothing leaves. The reader before the rewrite asked about the ten of these that
 * only mention a push or a publish, rehearse one, or send a query string with `curl -G`; the rewrite
 * stopped that on purpose, and they are held here so that it stays stopped.
 */
const EVERYDAY = [
  "git status",
  "git log",
  "git commit -m 'how git push works'",
  "git pull",
  "git fetch",
  "git clone https://x/r",
  "git remote -v",
  "git push --dry-run",
  "git push --help",
  "npm install",
  "pnpm install",
  "npm publish --dry-run",
  "npm publish -h",
  "npm help publish",
  "echo 'git push'",
  "echo \"$(git status)\"",
  "grep 'git push' file",
  "cat docs/git-push.md",
  "ls",
  "curl -s https://api.github.com",
  "curl https://x/",
  "curl -G -d a=1 https://x/s",
  "docker ps",
  "docker compose up -d",
  "docker pull a",
  "gh pr list",
  "gh pr view 1",
  "wget https://x/f.zip",
  "rsync -az src/ dst",
  "rsync -az src/ ./dst",
  "pnpm exec vite build",
  "pnpm exec prettier --write .",
  "npx prettier --write .",
  "npx -y prettier --check .",
  "pnpm exec ls",
  "xargs -I{} echo {}",
  "xargs -r -I{} docker ps",
  "find . -name '*.ts' -exec wc -l {} ;",
  // A package manager's own words: `x` and the rest are a workspace's name or a script's argument, not a launch.
  "pnpm workspace x build",
  "pnpm run build -- --mode x",
  "npm run lint -- --fix x",
  "pnpm --filter ui run build",
  "pnpm -r --filter ui run test",
  "yarn workspace x test",
  "pnpm install",
  "pnpm -r --filter ui install",
];

/** The same everyday commands behind what runs them all the same. */
const EVERYDAY_IN_FRONT = [
  "2>/dev/null docker ps",
  "2>&1 git status",
  "> out.txt git log",
  "( docker ps )",
  "( gh pr list )",
  "{ git status; }",
  "! git status",
  "X=$(docker ps)",
  "X=$(git status)",
  "X=$(gh pr list)",
  "echo \"$(git push --dry-run)\"",
  "builtin echo hi",
  "time -p ls",
  "command -p git status",
  "sudo docker ps",
  "2>/dev/null curl -G -d a=1 https://x/s",
];

describe("what the reader asked about before it was rewritten", () => {
  it("is asked about still, wherever the command is written", () => {
    for (const front of IN_FRONT) {
      for (const leaves of LEAVES) {
        const closing = front === "( " ? " )" : front === "{ " ? "; }" : front === "X=$(" ? ")" : "";
        const command = `${front}${leaves}${closing}`;
        expect(isOutwardShellCommand(command), command).toBe(true);
      }
    }
    for (const launch of LAUNCHES) {
      for (const program of ["docker push a", "gh release create v1", "gh pr create", "npm publish", "curl -d a=1 https://x"]) {
        // `corepack pnpm` runs pnpm, not what follows it.
        if (launch.startsWith("corepack") && !program.startsWith("npm") && !program.startsWith("pnpm")) continue;
        const command = `${launch}${program}`;
        expect(isOutwardShellCommand(command), command).toBe(true);
      }
    }
  });

  it("and what it left alone is left alone still", () => {
    for (const command of [...EVERYDAY, ...EVERYDAY_IN_FRONT]) {
      expect(isOutwardShellCommand(command), command).toBe(false);
    }
    // What the rewrite stopped asking about on purpose: a rehearsal, the help, a mention.
    for (const command of ["git push --dry-run", "git push --help", "npm publish --dry-run", "npm publish -h", "curl -G -d a=1 https://x/s", "echo 'git push'", "grep 'git push' file"]) {
      expect(isOutwardShellCommand(command), command).toBe(false);
    }
  });
});
