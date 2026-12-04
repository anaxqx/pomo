const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createChannelAdapter } = require("../src/adapters/channel");

function createConfig(overrides = {}) {
  return {
    channel: "telegram",
    telegramBotToken: "123:test-token",
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-telegram-test-")),
    allowedUserIds: ["chat-1"],
    workspaceId: "default",
    ...overrides,
  };
}

test("channel factory selects Telegram from config", () => {
  const adapter = createChannelAdapter(createConfig());
  assert.equal(adapter.describe().id, "telegram");
});

test("Telegram sends saved GIF stickers as inline animations", async () => {
  const config = createConfig();
  const adapter = createChannelAdapter(config);
  const gifPath = path.join(config.stateDir, "reaction.gif");
  fs.writeFileSync(gifPath, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
  const originalFetch = global.fetch;
  let requestedUrl = "";
  let requestedBody = null;
  global.fetch = async (url, options) => {
    requestedUrl = String(url);
    requestedBody = options.body;
    return { status: 200, async json() { return { ok: true, result: { message_id: 1 } }; } };
  };
  try {
    await adapter.sendFile({ userId: "chat-1", filePath: gifPath });
  } finally {
    global.fetch = originalFetch;
  }
  assert.match(requestedUrl, /\/sendAnimation$/);
  assert.equal(requestedBody instanceof FormData, true);
  assert.equal(requestedBody.has("animation"), true);
});

test("Telegram sets one standard emoji reaction on the source message", async () => {
  const adapter = createChannelAdapter(createConfig());
  const originalFetch = global.fetch;
  let requestedUrl = "";
  let requestedBody = null;
  global.fetch = async (url, options) => {
    requestedUrl = String(url);
    requestedBody = JSON.parse(options.body);
    return { status: 200, async json() { return { ok: true, result: true }; } };
  };
  try {
    await adapter.setMessageReaction({
      userId: "chat-1",
      messageId: "42",
      emoji: "❤️",
    });
  } finally {
    global.fetch = originalFetch;
  }
  assert.match(requestedUrl, /\/setMessageReaction$/);
  assert.deepEqual(requestedBody, {
    chat_id: "chat-1",
    message_id: 42,
    reaction: [{ type: "emoji", emoji: "❤" }],
    is_big: false,
  });
});

test("Telegram advances its offset only after the app acknowledges an update", async () => {
  const config = createConfig();
  const adapter = createChannelAdapter(config);
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    status: 200,
    async json() {
      return { ok: true, result: [{ update_id: 73, message: { text: "hello" } }] };
    },
  });
  try {
    const response = await adapter.getUpdates({ timeoutMs: 2_000 });
    const offsetFile = path.join(config.stateDir, "telegram", "update-offset.json");
    assert.equal(fs.existsSync(offsetFile), false);
    await response.ackUpdate(response.msgs[0]);
    assert.equal(JSON.parse(fs.readFileSync(offsetFile, "utf8")).lastUpdateId, 73);
  } finally {
    global.fetch = originalFetch;
  }
});
