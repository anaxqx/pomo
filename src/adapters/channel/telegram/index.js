const fs = require("fs");
const path = require("path");

const { loadPersistedContextTokens, persistContextToken } = require("../weixin/context-token-store");

// Telegram hard limit is 4096 chars per message; leave headroom.
const TELEGRAM_MAX_CHUNK = 4000;
const TELEGRAM_MAX_LONG_POLL_SECONDS = 50;
const SEND_MESSAGE_CHUNK_INTERVAL_MS = 250;
// Telegram needs no per-message reply token; a constant marks a chat as known
// so context-token-based plumbing (default targets, system replies) works.
const TELEGRAM_CONTEXT_TOKEN = "telegram";
const PHOTO_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ANIMATION_EXTENSIONS = new Set([".gif"]);
const TELEGRAM_REACTION_EMOJIS = new Set(["❤", "👍", "🥰", "🎉", "🤔", "👀", "🤗"]);

function createTelegramChannelAdapter(config) {
  const botToken = normalizeText(config.telegramBotToken);
  const apiBase = `https://api.telegram.org/bot${botToken}`;
  const offsetFile = path.join(config.stateDir, "telegram", "update-offset.json");
  let selectedAccount = null;
  let contextTokenCache = null;
  let minChunkChars = 400;

  function requireToken() {
    if (!botToken) {
      throw new Error("Set POMO_TELEGRAM_BOT_TOKEN for the dedicated bot.");
    }
  }

  function botIdFromToken() {
    return botToken.split(":")[0] || "unknown";
  }

  function ensureAccount() {
    requireToken();
    if (!selectedAccount) {
      selectedAccount = {
        accountId: `telegram-${botIdFromToken()}`,
        baseUrl: "https://api.telegram.org",
        userId: `bot${botIdFromToken()}`,
      };
      contextTokenCache = loadPersistedContextTokens(config, selectedAccount.accountId);
    }
    return selectedAccount;
  }

  function ensureContextTokenCache() {
    if (!contextTokenCache) {
      ensureAccount();
    }
    return contextTokenCache;
  }

  function rememberChat(chatId) {
    const account = ensureAccount();
    const normalizedChatId = normalizeText(chatId);
    if (!normalizedChatId) {
      return;
    }
    if (ensureContextTokenCache()[normalizedChatId] === TELEGRAM_CONTEXT_TOKEN) {
      return;
    }
    contextTokenCache = persistContextToken(config, account.accountId, normalizedChatId, TELEGRAM_CONTEXT_TOKEN);
  }

  function isChatAllowed(chatId) {
    const normalizedChatId = normalizeText(chatId);
    const allowed = Array.isArray(config.allowedUserIds)
      ? config.allowedUserIds.map((value) => normalizeText(value)).filter(Boolean)
      : [];
    if (allowed.length || config.candidateLive) {
      return allowed.includes(normalizedChatId);
    }
    // No allowlist configured: bind to the first private chat that talks to
    // the bot and ignore everyone else afterwards.
    const knownChats = Object.keys(ensureContextTokenCache());
    return !knownChats.length || knownChats.includes(normalizedChatId);
  }

  async function callApi(method, payload = undefined, { timeoutMs = 30_000 } = {}) {
    requireToken();
    const chatId = payload instanceof FormData ? payload.get("chat_id") : payload?.chat_id;
    if (config.candidateLive && chatId && !isChatAllowed(chatId)) {
      throw new Error("Telegram destination is outside the configured private-chat allowlist.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let body;
    let response;
    try {
      response = await fetch(`${apiBase}/${method}`, {
        method: "POST",
        headers: payload instanceof FormData ? undefined : { "Content-Type": "application/json" },
        body: payload instanceof FormData ? payload : JSON.stringify(payload || {}),
        redirect: "error",
        signal: controller.signal,
      });
      body = await response.json().catch(() => null);
    } catch {
      throw new Error(`Telegram ${method} connection failed.`);
    } finally {
      clearTimeout(timer);
    }
    if (!body?.ok) {
      // Never embed the numeric 401 in the message: the app maps /\b401\b/ to
      // "WeChat session expired", which would be misleading here.
      const code = Number(body?.error_code);
      const description = config.candidateLive ? "the request was rejected" :
        normalizeText(body?.description) || `http status ${response.status}`;
      const hint = code === 401 ? " (unauthorized: check POMO_TELEGRAM_BOT_TOKEN)" : "";
      throw new Error(`telegram ${method} failed: ${description.replace(/\b401\b/g, "unauthorized")}${hint}`);
    }
    return body.result;
  }

  function loadOffset() {
    try {
      const parsed = JSON.parse(fs.readFileSync(offsetFile, "utf8"));
      const value = Number(parsed?.lastUpdateId);
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  function saveOffset(lastUpdateId) {
    fs.mkdirSync(path.dirname(offsetFile), { recursive: true });
    fs.writeFileSync(offsetFile, JSON.stringify({ lastUpdateId }, null, 2));
  }

  async function sendTextChunks({ userId, text, preserveBlock = false }) {
    ensureAccount();
    const normalizedUserId = normalizeText(userId);
    if (!normalizedUserId) {
      throw new Error("telegram sendText requires a chat id");
    }
    const content = trimOuterBlankLines(normalizeLineEndings(String(text || "")));
    if (!content.trim()) {
      return;
    }
    const chunks = preserveBlock
      ? hardSplit(content, TELEGRAM_MAX_CHUNK)
      : chunkAtBoundaries(content, TELEGRAM_MAX_CHUNK);
    for (let index = 0; index < chunks.length; index += 1) {
      await callApi("sendMessage", {
        chat_id: normalizedUserId,
        text: chunks[index],
        disable_web_page_preview: true,
      });
      if (index < chunks.length - 1) {
        await sleep(SEND_MESSAGE_CHUNK_INTERVAL_MS);
      }
    }
  }

  return {
    describe() {
      return {
        id: "telegram",
        kind: "channel",
        stateDir: config.stateDir,
        baseUrl: "https://api.telegram.org",
        accountsDir: config.accountsDir,
      };
    },
    async login() {
      const me = await callApi("getMe");
      console.log(`[cyberboss] telegram bot ok: @${me.username} (${me.first_name})`);
    },
    printAccounts() {
      requireToken();
      const account = ensureAccount();
      console.log(`- ${account.accountId}`);
      console.log(`  bot: ${account.userId}`);
      const knownChats = Object.keys(ensureContextTokenCache());
      console.log(`  boundChats: ${knownChats.length ? knownChats.join(", ") : "(none yet — send the bot a message)"}`);
    },
    resolveAccount() {
      return ensureAccount();
    },
    getKnownContextTokens() {
      return { ...ensureContextTokenCache() };
    },
    loadSyncBuffer() {
      return "";
    },
    saveSyncBuffer() {},
    async getUpdates({ timeoutMs = 35_000 } = {}) {
      ensureAccount();
      const timeoutSeconds = Math.max(0, Math.min(TELEGRAM_MAX_LONG_POLL_SECONDS, Math.floor(timeoutMs / 1000)));
      const lastUpdateId = loadOffset();
      const updates = await callApi("getUpdates", {
        offset: lastUpdateId ? lastUpdateId + 1 : undefined,
        timeout: timeoutSeconds,
        allowed_updates: ["message", "callback_query"],
      }, { timeoutMs: timeoutSeconds * 1000 + 10_000 });
      const list = Array.isArray(updates) ? updates : [];
      return {
        msgs: list,
        // Advance the offset only after the app handler completes for each
        // update. If processing throws or the process dies first, Telegram
        // redelivers it instead of silently losing the user's message.
        ackUpdate(update) {
          const updateId = Number(update?.update_id);
          if (!Number.isFinite(updateId)) {
            return;
          }
          const current = loadOffset();
          if (updateId > current) {
            saveOffset(updateId);
          }
        },
      };
    },
    normalizeIncomingMessage(update) {
      const account = ensureAccount();
      const callbackQuery = update?.callback_query;
      if (callbackQuery && typeof callbackQuery === "object") {
        return normalizeCallbackQuery({ update, callbackQuery, account, config, isChatAllowed });
      }
      const message = update?.message;
      if (!message || typeof message !== "object") {
        return null;
      }
      const chat = message.chat || {};
      if (chat.type !== "private") {
        return null;
      }
      const chatId = normalizeText(String(chat.id ?? ""));
      if (!chatId) {
        return null;
      }
      if (message.from?.is_bot) {
        return null;
      }
      if (!isChatAllowed(chatId)) {
        console.error(`[cyberboss] telegram: ignoring message from unbound chat ${chatId}`);
        return null;
      }
      rememberChat(chatId);

      const text = normalizeText(message.text) || normalizeText(message.caption);
      if (!text) {
        return null;
      }

      return {
        provider: "telegram",
        accountId: account.accountId,
        workspaceId: config.workspaceId,
        senderId: chatId,
        chatId,
        messageId: String(message.message_id ?? ""),
        threadKey: `tg:${chatId}`,
        text,
        attachments: [],
        contextToken: TELEGRAM_CONTEXT_TOKEN,
        receivedAt: Number(message.date) > 0
          ? new Date(Number(message.date) * 1000).toISOString()
          : new Date().toISOString(),
      };
    },
    async sendText({ userId, text, preserveBlock = false }) {
      await sendTextChunks({ userId, text, preserveBlock });
    },
    async setMessageReaction({ userId, messageId, emoji }) {
      ensureAccount();
      const normalizedUserId = normalizeText(userId);
      const normalizedMessageId = normalizeText(String(messageId ?? ""));
      const normalizedEmoji = normalizeTelegramReactionEmoji(emoji);
      if (!normalizedUserId) {
        throw new Error("telegram setMessageReaction requires a chat id");
      }
      if (!/^\d+$/.test(normalizedMessageId)) {
        throw new Error("telegram setMessageReaction requires a numeric message id");
      }
      if (!normalizedEmoji) {
        throw new Error("telegram setMessageReaction received an unsupported emoji");
      }
      return callApi("setMessageReaction", {
        chat_id: normalizedUserId,
        message_id: Number(normalizedMessageId),
        reaction: [{ type: "emoji", emoji: normalizedEmoji }],
        is_big: false,
      });
    },
    supportsQuickActions() {
      return true;
    },
    // Sends one message with inline buttons. `actions` is [{ id, label }];
    // `id` becomes callback_data (Telegram limit: 64 bytes).
    async sendQuickActions({ userId, text, actions = [] }) {
      ensureAccount();
      const normalizedUserId = normalizeText(userId);
      if (!normalizedUserId) {
        throw new Error("telegram sendQuickActions requires a chat id");
      }
      const rows = [];
      const valid = actions
        .map((action) => ({ id: normalizeText(action?.id), label: normalizeText(action?.label) }))
        .filter((action) => action.id && action.label && Buffer.byteLength(action.id, "utf8") <= 64);
      for (let index = 0; index < valid.length; index += 2) {
        rows.push(valid.slice(index, index + 2).map((action) => ({
          text: action.label,
          callback_data: action.id,
        })));
      }
      return callApi("sendMessage", {
        chat_id: normalizedUserId,
        text: trimOuterBlankLines(normalizeLineEndings(String(text || ""))).slice(0, TELEGRAM_MAX_CHUNK),
        disable_web_page_preview: true,
        reply_markup: rows.length ? { inline_keyboard: rows } : undefined,
      });
    },
    async answerQuickAction({ callbackQueryId, text = "" }) {
      const normalizedId = normalizeText(callbackQueryId);
      if (!normalizedId) {
        return;
      }
      await callApi("answerCallbackQuery", {
        callback_query_id: normalizedId,
        text: normalizeText(text).slice(0, 200) || undefined,
      }).catch(() => {});
    },
    // Removes the buttons after a tap so stale keyboards can't double-fire.
    async clearQuickActionButtons({ userId, messageId }) {
      const normalizedUserId = normalizeText(userId);
      const normalizedMessageId = normalizeText(String(messageId ?? ""));
      if (!normalizedUserId || !normalizedMessageId) {
        return;
      }
      await callApi("editMessageReplyMarkup", {
        chat_id: normalizedUserId,
        message_id: Number(normalizedMessageId),
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});
    },
    async sendTyping({ userId, status = 1 }) {
      if (!status) {
        return;
      }
      const normalizedUserId = normalizeText(userId);
      if (!normalizedUserId) {
        return;
      }
      await callApi("sendChatAction", {
        chat_id: normalizedUserId,
        action: "typing",
      }).catch(() => {});
    },
    async sendFile({ userId, filePath }) {
      ensureAccount();
      const normalizedUserId = normalizeText(userId);
      if (!normalizedUserId) {
        throw new Error("telegram sendFile requires a chat id");
      }
      const resolvedPath = path.resolve(String(filePath || ""));
      if (!fs.existsSync(resolvedPath)) {
        throw new Error(`file not found: ${resolvedPath}`);
      }
      const extension = path.extname(resolvedPath).toLowerCase();
      const method = PHOTO_EXTENSIONS.has(extension)
        ? "sendPhoto"
        : ANIMATION_EXTENSIONS.has(extension) ? "sendAnimation" : "sendDocument";
      const field = method === "sendPhoto" ? "photo" : method === "sendAnimation" ? "animation" : "document";
      const form = new FormData();
      form.append("chat_id", normalizedUserId);
      form.append(field, new Blob([fs.readFileSync(resolvedPath)]), path.basename(resolvedPath));
      return callApi(method, form, { timeoutMs: 120_000 });
    },
    setMinChunkChars(value) {
      const parsed = Number.parseInt(String(value), 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= TELEGRAM_MAX_CHUNK) {
        minChunkChars = parsed;
      }
      return minChunkChars;
    },
    getMinChunkChars() {
      return minChunkChars;
    },
  };
}

function normalizeCallbackQuery({ callbackQuery, account, config, isChatAllowed }) {
  const chat = callbackQuery.message?.chat || {};
  if (chat.type !== "private") {
    return null;
  }
  const chatId = normalizeText(String(chat.id ?? ""));
  if (!chatId || !isChatAllowed(chatId)) {
    return null;
  }
  const actionData = normalizeText(callbackQuery.data);
  if (!actionData) {
    return null;
  }
  return {
    provider: "telegram",
    kind: "quick_action",
    accountId: account.accountId,
    workspaceId: config.workspaceId,
    senderId: chatId,
    chatId,
    messageId: String(callbackQuery.message?.message_id ?? ""),
    callbackQueryId: normalizeText(String(callbackQuery.id ?? "")),
    actionData,
    text: "",
    attachments: [],
    contextToken: TELEGRAM_CONTEXT_TOKEN,
    receivedAt: new Date().toISOString(),
  };
}

function chunkAtBoundaries(text, maxLength) {
  if (text.length <= maxLength) {
    return [text];
  }
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength);
    const cut = Math.max(
      window.lastIndexOf("\n\n"),
      window.lastIndexOf("\n"),
      window.lastIndexOf(" ")
    );
    const boundary = cut > maxLength * 0.4 ? cut : maxLength;
    chunks.push(remaining.slice(0, boundary).trimEnd());
    remaining = remaining.slice(boundary).replace(/^\s+/, "");
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.filter(Boolean);
}

function hardSplit(text, maxLength) {
  const runes = Array.from(String(text || ""));
  if (runes.length <= maxLength) {
    return [String(text || "")];
  }
  const chunks = [];
  while (runes.length) {
    chunks.push(runes.splice(0, maxLength).join(""));
  }
  return chunks;
}

function normalizeLineEndings(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function trimOuterBlankLines(text) {
  return String(text || "").replace(/^\s*\n+/, "").replace(/\n+\s*$/, "");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeTelegramReactionEmoji(value) {
  const normalized = normalizeText(value);
  if (normalized === "❤️") {
    return "❤";
  }
  return TELEGRAM_REACTION_EMOJIS.has(normalized)
    ? normalized
    : "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { createTelegramChannelAdapter };
