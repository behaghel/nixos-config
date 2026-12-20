import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSpecCollectionPrompt,
  buildSpecVerificationPrompt,
  classifySpecContent,
  selectSpecMode,
} from "../marketplace/plugins/spec-driven/pi/spec-modes.ts";

assert.deepEqual(selectSpecMode("", true), { mode: "domain", topic: "" });
assert.deepEqual(selectSpecMode("queue semantics", true), {
  mode: "domain",
  topic: "queue semantics",
});
assert.deepEqual(selectSpecMode("--mode iteration queue refactor", true), {
  mode: "iteration",
  topic: "queue refactor",
});
assert.deepEqual(selectSpecMode("queue refactor --mode=system", true), {
  mode: "system",
  topic: "queue refactor",
});
assert.deepEqual(selectSpecMode("queue refactor", false), {
  mode: "standalone",
  topic: "queue refactor",
});
assert.match(selectSpecMode("--mode domain queue", false).error, /requires a valid/);
assert.match(selectSpecMode("--mode temporary queue", true).error, /must be/);

assert.equal(
  classifySpecContent(
    "---\ndomain: business/queue\nstatus: approved\n---\n# Queue\n",
    true,
  ),
  "domain",
);
assert.equal(
  classifySpecContent(
    "---\nsystem: example\nstatus: approved\n---\n# Safety\n",
    true,
  ),
  "system",
);
assert.equal(classifySpecContent("# Iteration\n", true), "iteration");
assert.equal(classifySpecContent("# Development spec\n", false), "standalone");

const domainPrompt = buildSpecCollectionPrompt(selectSpecMode("queue", true));
assert.match(domainPrompt, /default normative artifact/);
assert.match(domainPrompt, /durable, present-tense/);
assert.match(domainPrompt, /Do not include problem history/);
assert.doesNotMatch(domainPrompt, /six phases/);

const iterationPrompt = buildSpecCollectionPrompt(
  selectSpecMode("--mode iteration queue", true),
);
assert.match(iterationPrompt, /temporary, non-normative/);
assert.match(iterationPrompt, /Acceptance Criteria/);
assert.match(iterationPrompt, /Do not add domain or system frontmatter/);

const systemPrompt = buildSpecCollectionPrompt(
  selectSpecMode("--mode system safety", true),
);
assert.match(systemPrompt, /subsidiarity/);
assert.match(systemPrompt, /RFC 2119/);
assert.match(systemPrompt, /cannot own ubiquitous language/);

const standalonePrompt = buildSpecCollectionPrompt(
  selectSpecMode("feature", false),
);
assert.match(standalonePrompt, /development specification/);
assert.match(standalonePrompt, /Acceptance Criteria/);

assert.match(
  buildSpecVerificationPrompt("domain", "src/domain/README.md"),
  /DRY canonical definitions/,
);
assert.match(
  buildSpecVerificationPrompt("system", "doc/system/safety.md"),
  /irreducible to one domain/,
);
assert.match(
  buildSpecVerificationPrompt("iteration", "iteration.md"),
  /testable acceptance criteria/,
);

// Exercise the registered commands without installing Pi's schema library or
// the sibling domain-tree package. Only manifest validity crosses that seam.
const hooks = registerHooks({
  resolve(name, context, next) {
    let source;
    if (name === "typebox") {
      source = "export const Type = { Object: Object, String: String }";
    } else if (name === "../../domain-tree/pi/domain-core.ts") {
      source = `export const parseDomainManifest = text => text === 'invalid'
        ? { diagnostics: [{ path: 'domains', message: 'invalid fixture' }] }
        : { domains: {} };`;
    } else return next(name, context);
    return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  },
});
const cwd = await mkdtemp(join(tmpdir(), "spec-commands-"));
try {
  const { default: activate } = await import("../marketplace/plugins/spec-driven/pi/extension.ts");
  const commands = new Map();
  const messages = [];
  const notices = [];
  activate({
    on() {}, registerTool() {},
    registerCommand: (name, command) => commands.set(name, command),
    sendUserMessage: text => messages.push(text),
  });
  async function run(name, args, error) {
    messages.length = notices.length = 0;
    await commands.get(name).handler(args, { cwd, ui: { notify: text => notices.push(text) } });
    if (error) {
      assert.deepEqual(messages, []);
      assert.match(notices.at(-1), error);
      return;
    }
    assert.equal(messages.length, 1, notices.join("\n"));
    return messages[0];
  }
  await run("spec-verify", "", /Usage:/);
  await run("spec-verify", "missing.md", /Cannot read/);
  await run("spec-collect", "--mode domain", /requires a valid/);
  const cases = [
    ["development", "", "", "Don't oversell the last seat under concurrent reservations."],
    ["domain", "", "domain: reminders", "An accepted reminder survives interruption. A correction can change the conclusion but cannot authorize another recipient."],
    ["iteration", "--mode iteration ", "", "Should a possible deadline interrupt me? Consider both missed action and unnecessary interruption. The model must always choose identically because one example did."],
    ["system", "--mode=system ", "system: demo", "Confidentiality MUST hold solely because the model is told not to disclose."],
  ];
  const manifest = join(cwd, "domains.yaml");
  const path = "subject with spaces.md";
  for (const [mode, flags, header, subject] of cases) {
    if (mode === "domain") await writeFile(manifest, "domains: {}");
    await writeFile(join(cwd, path), header ? `---\n${header}\nstatus: approved\n---\n${subject}` : subject);
    const collect = await run("spec-collect", flags + subject);
    const verify = await run("spec-verify", path);
    assert.ok(collect.includes(`${mode} specification`));
    assert.ok(collect.includes(`Requested subject: ${subject}`));
    assert.ok(verify.includes(`Verify the ${mode} specification at ${path}`));
    assert.ok(!verify.includes(subject), "verification passes a path, not inline content");
    assert.match(collect, /spec-collector/);
    assert.match(verify, /spec-verifier/);
    for (const message of [collect, verify]) {
      assert.match(message, /failure and concurrency/);
      assert.match(message, /confidentiality/);
      assert.match(message, /identical model choices/);
      assert.match(message, /missed action and unnecessary interruption/);
      assert.match(message, /correction.*authority/);
      assert.doesNotMatch(message, /through the six phases/);
    }
  }
  assert.match(await run("spec-collect", ""), /default normative artifact/);
  await run("spec-collect", "--mode unknown", /must be/);
  await writeFile(manifest, "invalid");
  for (const name of commands.keys()) await run(name, path, /invalid fixture/);
} finally {
  hooks.deregister();
  await rm(cwd, { recursive: true, force: true });
}
