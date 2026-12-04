const { resolveSelectedAccount } = require("./weixin/account-store");

/**
 * Channel-aware account resolution for code that runs outside the channel
 * adapter (pollers, jobs, services). Keeps the same shape as the adapter's
 * resolveAccount() so accountId-keyed stores line up.
 */
function resolveChannelAccount(config) {
  if (config.channel === "telegram") {
    const botId = String(config.telegramBotToken || "").split(":")[0] || "unknown";
    return {
      accountId: `telegram-${botId}`,
      baseUrl: "https://api.telegram.org",
      userId: `bot${botId}`,
    };
  }
  return resolveSelectedAccount(config);
}

module.exports = { resolveChannelAccount };
