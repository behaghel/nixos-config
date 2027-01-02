import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, copyFileSync, existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const templates = readdirSync("templates").filter((name) =>
  existsSync(join("templates", name, "devenv.nix")),
);

describe("repository agent-session adoption", () => {
  test("adopts the local module with explicit Pi and ignored local configuration links", () => {
    const devenv = readFileSync("devenv.nix", "utf8");
    const ignore = readFileSync(".gitignore", "utf8").split("\n");
    expect(devenv).toMatch(/imports\s*=\s*\[[^\]]*\.\/modules\/flake\/agent-session\/devenv\.nix(?:\s|\])/);
    expect(devenv).toContain("./modules/flake/agent-session/devenv.nix");
    const evaluated = spawnSync("nix-instantiate", ["--eval", "--strict", "--json", "--expr",
      '(import ./devenv.nix { pkgs = {}; lib = {}; inputs = {}; }).agentSession',
    ], { encoding: "utf8" });
    expect(evaluated.status).toBe(0);
    expect(JSON.parse(evaluated.stdout)).toMatchObject({
      enable: true,
      harness: "pi",
      peer: { enable: true, defaultGroup: "nixos-config" },
      pullRequests: { babysitting: "on" },
    });
    expect(devenv).toContain("localLinks = [");
    for (const name of [".envrc.local", "devenv.local.nix", "devenv.local.yaml", ".workon-assistant"]) {
      expect(devenv).toContain(`"${name}"`);
      expect(ignore.some((pattern) => pattern === name || pattern === `/${name}`)).toBe(true);
    }
    expect(ignore.includes("/.worktrees/")).toBe(true);
    expect(existsSync(".agent-session.toml")).toBe(false);
    expect(existsSync("scripts/agent-session")).toBe(false);
  });

  test("points future Pi sessions at the shared worktree skill without a custom extension", () => {
    const instructions = readFileSync("AGENTS.md", "utf8");
    expect(instructions).toContain("## Coding-agent sessions (Pi)");
    expect(instructions).toContain("marketplace/plugins/devenv-workflow/skills/agent-session/SKILL.md");
    expect(instructions).toContain("Managed worktrees are required");
    expect(instructions.includes("as <task-slug> create --json")).toBe(false);
  });
});

describe("Pi-only marketplace distribution", () => {
  for (const name of templates) {
    test(`${name} retains managed sessions without legacy generation`, () => {
      const path = resolve("templates", name, "devenv.nix");
      const expression = `builtins.attrNames (import ${path} { pkgs = {}; lib = {}; config.env.GREETING = ""; inputs = {}; })`;
      const evaluated = spawnSync("nix-instantiate", ["--eval", "--strict", "--json", "--expr", expression], { encoding: "utf8" });
      expect(evaluated.status).toBe(0);
      const keys = JSON.parse(evaluated.stdout);
      expect(keys).toContain("agentSession");
      expect(keys).not.toContain("claude");
      expect(keys).not.toContain("opencode");
      const source = readFileSync(path, "utf8");
      expect(source).not.toMatch(/claude|opencode|marketplace\/lib\.nix/i);
      expect(readFileSync(join("templates", name, ".gitignore"), "utf8")).not.toMatch(/claude|opencode/i);
    });
  }
});

describe("default-on agent sessions in project templates", () => {
  for (const name of ["scala-basic", "guile-hall"]) {
    test(`${name} preserves worktree ignores after project generation`, () => {
      const root = mkdtempSync(join(tmpdir(), "agent-session-bootstrap-"));
      try {
        const bin = join(root, "bin");
        mkdirSync(bin);
        copyFileSync(join("templates", name, ".gitignore"), join(root, ".gitignore"));
        // Nix store inputs are read-only; a freshly generated project is not.
        chmodSync(join(root, ".gitignore"), 0o644);
        spawnSync("git", ["init", root]);
        // Stub language scaffolding, not the template's copy/ignore behavior.
        const generator = `#!/usr/bin/env bash
if [[ "$1" == new || "$1" == init ]]; then
  mkdir -p generated
  printf '*.generated\\n' > generated/.gitignore
  touch generated/build.sbt generated/hall.scm
  printf '#!/usr/bin/env bash\\nexit 0\\n' > generated/configure
  chmod +x generated/configure
  mv generated "${name === "scala-basic" ? "scala-basic" : "guile-hall-project"}"
fi
`;
        for (const command of ["sbt", "hall"]) {
          writeFileSync(join(bin, command), generator, { mode: 0o755 });
        }
        for (const command of ["autoreconf", "make"]) {
          writeFileSync(join(bin, command), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
        }
        const expression = `(import ${resolve("templates", name, "devenv.nix")} { pkgs = {}; lib = {}; config.env.GREETING = ""; inputs = {}; }).enterShell`;
        const evaluated = spawnSync("nix-instantiate", ["--eval", "--strict", "--json", "--expr", expression], { encoding: "utf8" });
        expect(evaluated.status).toBe(0);
        const script = JSON.parse(evaluated.stdout);
        const bootstrap = spawnSync("bash", ["-e", "-c", script], {
          cwd: root,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GREETING: "" },
        });
        expect(bootstrap.status).toBe(0);
        expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain("*.generated");
        expect(spawnSync("git", ["check-ignore", "--quiet", ".worktrees/probe"], { cwd: root }).status).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  for (const name of templates) {
    test(`${name} imports the shared module and ignores managed worktrees`, () => {
      const directory = join("templates", name);
      const yaml = readFileSync(join(directory, "devenv.yaml"), "utf8");
      const nix = readFileSync(join(directory, "devenv.nix"), "utf8");
      const input = name === "mele-vite-app" ? "nixos-config" : "agent-marketplace";
      expect(yaml).toContain(`- ${input}/modules/flake/agent-session`);
      expect(nix).toContain("agentSession.enable = true;");
      const parsed = spawnSync("nix-instantiate", ["--parse", join(directory, "devenv.nix")]);
      expect(parsed.status).toBe(0);

      const root = mkdtempSync(join(tmpdir(), "agent-session-template-"));
      try {
        copyFileSync(join(directory, ".gitignore"), join(root, ".gitignore"));
        expect(spawnSync("git", ["init", root]).status).toBe(0);
        const ignored = spawnSync("git", ["check-ignore", "--quiet", ".worktrees/probe"], { cwd: root });
        expect(ignored.status).toBe(0);
        for (const source of [".pi/settings.json", ".pi/mcp.json", ".agents/skills/project/SKILL.md"]) {
          const visible = spawnSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--quiet", source], { cwd: root });
          expect(visible.status).toBe(1);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
