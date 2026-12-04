function createChannelAdapter(config = {}) {
  if (config.channel === "offline") {
    return {
      describe: () => ({ id: "offline", kind: "channel", stateDir: config.stateDir }),
      resolveAccount: () => ({ accountId: "local-demo", userId: "local-demo" }),
      getKnownContextTokens: () => ({}),
      async sendText() { throw new Error("Live messaging is disabled in demo mode."); },
      async sendFile() { throw new Error("Live messaging is disabled in demo mode."); },
    };
  }
  if (config.channel === "telegram") {
    const { createTelegramChannelAdapter } = require("./telegram");
    return createTelegramChannelAdapter(config);
  }
  const { createWeixinChannelAdapter } = require("./weixin");
  return createWeixinChannelAdapter(config);
}

module.exports = { createChannelAdapter };
