const test = require("node:test");
const assert = require("node:assert/strict");

const {
  StreamDelivery,
  extractReplyDirectives,
  replaceNaturalLanguageEmDashes,
  splitReplyIntoBubbles,
} = require("../src/core/stream-delivery");

function createHarness({ reactionError = null } = {}) {
  const sent = [];
  const reactions = [];
  const stickers = [];
  const channelAdapter = {
    async sendText(payload) {
      sent.push(payload);
    },
    async setMessageReaction(payload) {
      if (reactionError) {
        throw reactionError;
      }
      reactions.push(payload);
    },
    getKnownContextTokens() {
      return {};
    },
  };
  const bindingByThreadId = new Map();
  const sessionStore = {
    findBindingForThreadId(threadId) {
      return bindingByThreadId.get(threadId) || null;
    },
  };
  const streamDelivery = new StreamDelivery({
    channelAdapter,
    sessionStore,
    async onStickerRequest(payload) {
      stickers.push(payload);
      return true;
    },
  });
  return { sent, reactions, stickers, streamDelivery, bindingByThreadId };
}

async function runCompletedTurn(streamDelivery, { threadId, turnId, itemId, text }) {
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId, turnId },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: { threadId, turnId, itemId, text },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId, turnId, text: "" },
  });
}

test("splitReplyIntoBubbles: no separator stays a single bubble", () => {
  assert.deepEqual(splitReplyIntoBubbles("就一句话，没有分隔"), ["就一句话，没有分隔"]);
});

test("splitReplyIntoBubbles: splits on a line of only dashes", () => {
  assert.deepEqual(
    splitReplyIntoBubbles("第一句\n---\n第二句\n---\n第三句"),
    ["第一句", "第二句", "第三句"],
  );
});

test("splitReplyIntoBubbles: tolerates surrounding blank lines around the separator", () => {
  assert.deepEqual(
    splitReplyIntoBubbles("嗨呀\n\n---\n\n在忙什么呢"),
    ["嗨呀", "在忙什么呢"],
  );
});

test("splitReplyIntoBubbles: turns blank paragraph breaks into separate messages", () => {
  assert.deepEqual(
    splitReplyIntoBubbles("先回应这一件。\n\n再补一个判断。\n\n最后问一句。"),
    ["先回应这一件。", "再补一个判断。", "最后问一句。"],
  );
});

test("splitReplyIntoBubbles: keeps single newlines for compact lists", () => {
  assert.deepEqual(
    splitReplyIntoBubbles("今天先做：\n1. 打开文档\n2. 写三句"),
    ["今天先做：\n1. 打开文档\n2. 写三句"],
  );
});

test("splitReplyIntoBubbles: ignores separators inside code fences", () => {
  const text = "看这段:\n```\n---\n\n数据\n---\n```\n就是它";
  assert.deepEqual(splitReplyIntoBubbles(text), [text]);
});

test("splitReplyIntoBubbles: empty / whitespace yields no bubbles", () => {
  assert.deepEqual(splitReplyIntoBubbles("   \n  "), []);
});

test("splitReplyIntoBubbles: caps bubbles and merges the overflow into the last one", () => {
  const parts = Array.from({ length: 9 }, (_, i) => `句${i + 1}`);
  const result = splitReplyIntoBubbles(parts.join("\n---\n"));
  assert.equal(result.length, 6);
  assert.equal(result[0], "句1");
  // The tail bubble absorbs everything from the 6th part onward.
  assert.equal(result[5], "句6\n\n句7\n\n句8\n\n句9");
});

test("replaceNaturalLanguageEmDashes: replaces natural-language em dashes", () => {
  assert.equal(
    replaceNaturalLanguageEmDashes("先做这一件——其他的晚点再说。真的—现在就做。"),
    "先做这一件。其他的晚点再说。真的。现在就做。",
  );
});

test("replaceNaturalLanguageEmDashes: exempts fenced and inline code", () => {
  const text = [
    "自然语言—要替换",
    "```js",
    "const filename = \"模型—最终版.onnx\";",
    "```",
    "行内 `git diff feature—main` 不改",
  ].join("\n");
  assert.equal(
    replaceNaturalLanguageEmDashes(text),
    [
      "自然语言。要替换",
      "```js",
      "const filename = \"模型—最终版.onnx\";",
      "```",
      "行内 `git diff feature—main` 不改",
    ].join("\n"),
  );
});

test("replaceNaturalLanguageEmDashes: leaves bubble separator lines unchanged", () => {
  const text = "第一句—转折\n---\n第二句——继续";
  assert.equal(replaceNaturalLanguageEmDashes(text), "第一句。转折\n---\n第二句。继续");
});

test("replaceNaturalLanguageEmDashes: exempts URLs, paths, filenames, and options", () => {
  const text = "保留 https://example.com/a—b、/tmp/a—b.md、模型—最终版.onnx 和 --name=a—b，正文—替换";
  assert.equal(
    replaceNaturalLanguageEmDashes(text),
    "保留 https://example.com/a—b、/tmp/a—b.md、模型—最终版.onnx 和 --name=a—b，正文。替换",
  );
});

test("extractReplyDirectives strips final reaction and sticker markers", () => {
  assert.deepEqual(
    extractReplyDirectives("抱一下。\n[[reaction:❤️]]"),
    { text: "抱一下。", reaction: "❤", stickerTag: "" },
  );
  assert.deepEqual(
    extractReplyDirectives("对呀，现在可以给你发这种小惊喜了。[[sticker:可爱]]"),
    { text: "对呀，现在可以给你发这种小惊喜了。", reaction: "", stickerTag: "可爱" },
  );
  assert.deepEqual(
    extractReplyDirectives("[[sticker:抱抱]]"),
    { text: "", reaction: "", stickerTag: "抱抱" },
  );
});

test("extractReplyDirectives leaves indented code examples visible", () => {
  assert.deepEqual(
    extractReplyDirectives("Code:\n    [[reaction:🥰]]"),
    { text: "Code:\n    [[reaction:🥰]]", reaction: "", stickerTag: "" },
  );
});

test("plain reply with separators is delivered as several messages", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  const threadId = "thread-bubbles";
  bindingByThreadId.set(threadId, { bindingKey: "binding-1" });
  streamDelivery.setReplyTarget("binding-1", { userId: "user-1", contextToken: "ctx-1" });

  await runCompletedTurn(streamDelivery, {
    threadId,
    turnId: "turn-1",
    itemId: "item-1",
    text: "在呢猫猫\n---\n刚看到你消息\n---\n现在在做什么呀",
  });

  assert.deepEqual(
    sent.map((payload) => payload.text),
    ["在呢猫猫", "刚看到你消息", "现在在做什么呀"],
  );
  for (const payload of sent) {
    assert.equal(payload.userId, "user-1");
    assert.equal(payload.contextToken, "ctx-1");
  }
});

test("plain reply without a separator stays one message", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  const threadId = "thread-single";
  bindingByThreadId.set(threadId, { bindingKey: "binding-2" });
  streamDelivery.setReplyTarget("binding-2", { userId: "user-2", contextToken: "ctx-2" });

  await runCompletedTurn(streamDelivery, {
    threadId,
    turnId: "turn-2",
    itemId: "item-2",
    text: "这是一整段完整的话，不该被拆开。",
  });

  assert.deepEqual(
    sent.map((payload) => payload.text),
    ["这是一整段完整的话，不该被拆开。"],
  );
});

test("final reaction marker is hidden and reacts to the inbound Telegram message", async () => {
  const { sent, reactions, streamDelivery, bindingByThreadId } = createHarness();
  const threadId = "thread-reaction";
  bindingByThreadId.set(threadId, { bindingKey: "binding-reaction" });
  streamDelivery.setReplyTarget("binding-reaction", {
    userId: "chat-1",
    contextToken: "telegram",
    messageId: "42",
  });

  await runCompletedTurn(streamDelivery, {
    threadId,
    turnId: "turn-reaction",
    itemId: "item-reaction",
    text: "做得好。\n[[reaction:🎉]]",
  });

  assert.deepEqual(sent.map((payload) => payload.text), ["做得好。"]);
  assert.deepEqual(reactions, [{
    userId: "chat-1",
    messageId: "42",
    emoji: "🎉",
  }]);
});

test("a reaction-only reply sends no redundant text bubble", async () => {
  const { sent, reactions, streamDelivery, bindingByThreadId } = createHarness();
  const threadId = "thread-reaction-only";
  bindingByThreadId.set(threadId, { bindingKey: "binding-reaction-only" });
  streamDelivery.setReplyTarget("binding-reaction-only", {
    userId: "chat-1",
    contextToken: "telegram",
    provider: "telegram",
    messageId: "43",
  });

  await runCompletedTurn(streamDelivery, {
    threadId,
    turnId: "turn-reaction-only",
    itemId: "item-reaction-only",
    text: "[[reaction:🥰]]",
  });

  assert.deepEqual(sent, []);
  assert.equal(reactions.length, 1);
  assert.equal(reactions[0].emoji, "🥰");
});

test("a sticker marker sends one saved sticker request without leaking text", async () => {
  const { sent, reactions, stickers, streamDelivery, bindingByThreadId } = createHarness();
  const threadId = "thread-sticker";
  bindingByThreadId.set(threadId, { bindingKey: "binding-sticker" });
  streamDelivery.setReplyTarget("binding-sticker", {
    userId: "chat-1",
    contextToken: "telegram",
    provider: "telegram",
    messageId: "44",
  });

  await runCompletedTurn(streamDelivery, {
    threadId,
    turnId: "turn-sticker",
    itemId: "item-sticker",
    text: "[[sticker:抱抱]]",
  });

  assert.deepEqual(sent, []);
  assert.deepEqual(reactions, []);
  assert.equal(stickers.length, 1);
  assert.equal(stickers[0].tag, "抱抱");
  assert.equal(stickers[0].target.messageId, "44");
});

test("reaction failure never blocks the visible reply", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { sent, reactions, streamDelivery, bindingByThreadId } = createHarness({
      reactionError: new Error("reaction unavailable"),
    });
    const threadId = "thread-reaction-failure";
    bindingByThreadId.set(threadId, { bindingKey: "binding-reaction-failure" });
    streamDelivery.setReplyTarget("binding-reaction-failure", {
      userId: "chat-1",
      contextToken: "telegram",
      provider: "telegram",
      messageId: "45",
    });

    await runCompletedTurn(streamDelivery, {
      threadId,
      turnId: "turn-reaction-failure",
      itemId: "item-reaction-failure",
      text: "我看到了。\n[[reaction:👀]]",
    });

    assert.deepEqual(sent.map((payload) => payload.text), ["我看到了。"]);
    assert.deepEqual(reactions, []);
  } finally {
    console.warn = originalWarn;
  }
});
