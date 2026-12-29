// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { registerToolExecutionContext } from "./index.js";
import {
  activeToolExecution,
  activeToolFsRoute,
  activeToolSessionId,
  runInToolExecution,
} from "./tool-execution.js";

test("tools/execute marks the dispatch with its agent session and call id", async () => {
  const listeners = new Map<string, (...args: any[]) => any>();
  const ctx = {
    on(event: string, listener: (...args: any[]) => any) {
      listeners.set(event, listener);
    },
  };
  registerToolExecutionContext(ctx);
  const listener = listeners.get("tools/execute");
  assert.ok(listener);
  let seenSession: string | undefined;
  let seenCallId: string | undefined;
  let seenRoute: string | undefined;
  const result = await listener(
    { name: "bash", agent: { session: { id: "session-1" } }, callId: "call-1" },
    async () => {
      seenSession = activeToolSessionId();
      seenCallId = activeToolExecution()?.callId;
      seenRoute = activeToolFsRoute();
      return "ok";
    },
  );
  assert.equal(result, "ok");
  assert.equal(seenSession, "session-1");
  assert.equal(seenCallId, "call-1");
  assert.equal(seenRoute, "container");
  assert.equal(activeToolExecution(), undefined);
  assert.equal(activeToolFsRoute(), undefined);
});

test("the skill tool is marked host-read-only and restores nested scopes", async () => {
  const listeners = new Map<string, (...args: any[]) => any>();
  registerToolExecutionContext({
    on(event: string, listener: (...args: any[]) => any) {
      listeners.set(event, listener);
    },
  });
  const listener = listeners.get("tools/execute");
  assert.ok(listener);
  let innerRoute: string | undefined;
  await runInToolExecution(
    { fsRoute: "container", sessionId: "outer" },
    async () => {
      await listener(
        {
          name: "skill",
          agent: { session: { id: "session-1" } },
          callId: "skill-1",
        },
        async () => {
          innerRoute = activeToolFsRoute();
          assert.equal(activeToolSessionId(), "session-1");
          return "loaded";
        },
      );
      assert.equal(activeToolFsRoute(), "container");
    },
  );
  assert.equal(innerRoute, "host-read-only");
  assert.equal(activeToolFsRoute(), undefined);
});

test("a tool dispatch without an agent has no session and cannot fall back", async () => {
  await runInToolExecution({}, () => {
    assert.throws(() => activeToolSessionId(), /no session context/);
    assert.equal(activeToolFsRoute(), "container");
    return Promise.resolve();
  });
  assert.equal(activeToolExecution(), undefined);
});
