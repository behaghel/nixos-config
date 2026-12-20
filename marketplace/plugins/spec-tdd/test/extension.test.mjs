import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import activate from "../pi/extension.ts";

const guidance = readFileSync(new URL("../skills/tdd-planner/references/evidence.md", import.meta.url), "utf8").trim();

// Capture Pi's user messages, not a simulated model verdict.
function commands() {
  const handlers = new Map();
  const messages = [];
  activate({
    on() {},
    registerCommand: (name, { handler }) => handlers.set(name, handler),
    sendUserMessage: text => messages.push(text),
  });
  return async (name, args) => {
    const notices = [];
    messages.length = 0;
    await handlers.get(name)(args, { ui: { notify: text => notices.push(text) } });
    return { messages: [...messages], notices };
  };
}

test("empty commands show usage without starting a turn", async () => {
  const run = commands();
  for (const name of ["tdd-plan", "tdd-iterate"]) {
    const { messages, notices } = await run(name, "  ");
    assert.deepEqual(messages, []);
    assert.ok(notices[0].startsWith(`Usage: /${name} `));
  }
});

for (const [path, slice] of [
  ["spec/limits.md", "Reject negative quantities"],
  ["spec/deadline reminders.md", "Block unauthorized delivery; distinguish a corrected drill from a deadline even after an interrupted acknowledgment"],
]) {
  test(`plan and execute a single slice for ${path}`, async () => {
    const run = commands();
    const plan = await run("tdd-plan", `  ${path}  `);
    const execute = await run("tdd-iterate", `  ${slice}  `);
    assert.equal(plan.messages.length, 1);
    assert.equal(execute.messages.length, 1);
    assert.ok(plan.messages[0].includes(`spec at ${path}.`));
    assert.ok(execute.messages[0].includes(`iteration: ${slice}.`));
    assert.match(plan.messages[0], /approv/i);
    assert.match(execute.messages[0], /acceptance/i);
    assert.ok(guidance.length > 0);
    for (const message of [...plan.messages, ...execute.messages]) {
      assert.ok(message.includes(guidance), "both commands deliver the planner's evidence guidance");
    }
  });
}

test("continue resumes the approved plan rather than starting a new slice by default", async () => {
  const { messages } = await commands()("tdd-iterate", " continue ");
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes(guidance));
  assert.match(messages[0], /approved plan/i);
  assert.match(messages[0], /pending acceptance/i);
  assert.doesNotMatch(messages[0], /iteration: continue\./);
});
