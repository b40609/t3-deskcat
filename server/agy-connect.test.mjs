import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAgyConnect, googleLoginLink } from "./agy-connect.mjs";

const url = "https://accounts.google.com/o/oauth2/auth?state=state&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";

test("auth accepts only the Google authorization origin and recognized callback routes", () => {
  assert.equal(googleLoginLink(url).method, "code");
  assert.equal(googleLoginLink(url.replace("https%3A%2F%2Fantigravity.google%2Foauth-callback", "http%3A%2F%2F127.0.0.1%3A11111")).method, "automatic");
  assert.equal(googleLoginLink(url.replace("accounts.google.com", "accounts.google.com.invalid")), null);
  assert.equal(googleLoginLink(url.replace("antigravity.google", "bad.example")), null);
});

test("an existing sign-in creates no child; a new flow completes once with the official process", async () => {
  const root = await mkdtemp(join(tmpdir(), "deskcat-connect-test-"));
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  let calls = 0;
  let connected = false;
  let sent = "";
  child.stdin.on("data", (data) => { sent += data; });
  const service = createAgyConnect({
    executable: () => "agy",
    alreadyConnected: (id) => id === "existing" || connected,
    profile: (id) => join(root, id),
    spawnLogin: (_exe, args) => {
      assert.deepEqual(args, ["acp", "--login"]);
      calls += 1;
      return child;
    },
  });
  assert.equal(service.start("existing", true).phase, "connected");
  assert.equal(calls, 0);
  const flow = service.start("new");
  assert.equal(service.start("new").id, flow.id);
  assert.throws(() => service.start("other"));
  child.stdout.write("Visit Google: " + url + "\n");
  assert.equal(service.update(flow.id, "status").method, "code");
  assert.throws(() => service.update(flow.id, "complete", "rejected\nsecond"));
  assert.equal(service.update(flow.id, "complete", "one-time-fixture").phase, "submitting");
  assert.equal(sent, "one-time-fixture\n");
  connected = true;
  child.emit("close", 0);
  assert.equal(service.update(flow.id, "status").phase, "connected");
  assert.equal(service.update(flow.id, "status").url, null);
});

test("a newly signed-in profile completes without waiting for the CLI to exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "deskcat-connect-auto-"));
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let kills = 0;
  child.kill = () => { kills += 1; };
  let connected = false;
  const service = createAgyConnect({
    executable: () => "agy",
    alreadyConnected: () => connected,
    profile: () => root,
    spawnLogin: () => child,
    signinPollMs: 5,
  });
  const flow = service.start("new");
  connected = true;
  for (let attempt = 0; attempt < 50 && service.update(flow.id, "status").phase === "waiting"; attempt++) {
    await delay(5);
  }
  assert.equal(service.update(flow.id, "status").phase, "connected");
  assert.equal(kills, 1);
  assert.equal(child.stdin.destroyed, true);
});
