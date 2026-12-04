const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { CodexRpcClient } = require("../src/adapters/runtime/codex/rpc-client");

test("codex rpc client uses turn/interrupt for stop requests", async () => {
  const client = new CodexRpcClient({ endpoint: "ws://127.0.0.1:8765" });
  const calls = [];
  client.sendRequest = async (method, params) => {
    calls.push({ method, params });
    return { ok: true };
  };

  await client.cancelTurn({
    threadId: "thread-1",
    turnId: "turn-1",
  });

  assert.deepEqual(calls, [{
    method: "turn/interrupt",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
    },
  }]);
});

test("codex rpc client sends image attachments as local images", async () => {
  const client = new CodexRpcClient({ endpoint: "ws://127.0.0.1:8765" });
  const calls = [];
  client.sendRequest = async (method, params) => {
    calls.push({ method, params });
    return { result: { turn: { id: "turn-1" } } };
  };

  await client.sendUserMessage({
    threadId: "thread-1",
    text: "what is this image?",
    attachments: [{
      absolutePath: path.join("/tmp", "cyberboss image.jpg"),
      contentType: "image/jpeg",
    }],
  });

  assert.equal(calls[0].method, "turn/start");
  assert.deepEqual(calls[0].params.input, [
    { type: "text", text: "what is this image?" },
    {
      type: "localImage",
      path: "/tmp/cyberboss image.jpg",
    },
  ]);
});

test("codex rpc client applies stable developer instructions without adding them to user input", async () => {
  const client = new CodexRpcClient({ endpoint: "ws://127.0.0.1:8765" });
  const calls = [];
  client.sendRequest = async (method, params) => {
    calls.push({ method, params });
    return { result: { turn: { id: "turn-1" } } };
  };

  await client.sendUserMessage({
    threadId: "thread-1",
    text: "你好",
    model: "gpt-5.6-luna",
    effort: "medium",
    developerInstructions: "compact stable behavior",
    outputSchema: { type: "object" },
  });

  assert.deepEqual(calls[0].params.input, [{ type: "text", text: "你好" }]);
  assert.deepEqual(calls[0].params.outputSchema, { type: "object" });
  assert.deepEqual(calls[0].params.collaborationMode, {
    mode: "default",
    settings: {
      model: "gpt-5.6-luna",
      reasoning_effort: "medium",
      developer_instructions: "compact stable behavior",
    },
  });
});


test("explicit full-access delegation disables routine approval prompts", async () => {
  const client = new CodexRpcClient({ endpoint: "ws://127.0.0.1:8765" });
  const calls = [];
  client.sendRequest = async (method, params) => {
    calls.push({ method, params });
    return { result: { turn: { id: "turn-1" } } };
  };
  await client.sendUserMessage({ threadId: "thread-1", text: "plan today", accessMode: "full-access", workspaceRoot: "/workspace" });
  assert.equal(calls[0].params.approvalPolicy, "never");
  assert.deepEqual(calls[0].params.sandboxPolicy, { type: "dangerFullAccess" });
  await client.sendUserMessage({ threadId: "thread-1", text: "hello", workspaceRoot: "/workspace" });
  assert.equal(calls[1].params.approvalPolicy, "on-request");
  assert.equal(calls[1].params.sandboxPolicy.type, "workspaceWrite");
});
