const {
  STICKER_DESC_GUIDANCE,
  STICKER_TAG_GUIDANCE,
} = require("../services/sticker-service");

function buildInboundDraft(normalized, { attachments = [], attachmentFailures = [] } = {}) {
  const originalText = normalizeText(normalized?.text);
  return {
    ...normalized,
    originalText,
    text: originalText,
    attachments: Array.isArray(attachments) ? attachments : [],
    attachmentFailures: Array.isArray(attachmentFailures) ? attachmentFailures : [],
  };
}

function buildMergedInboundPrepared({
  bindingKey,
  workspaceRoot,
  messages = [],
  trailingPrepared = null,
}) {
  const queued = Array.isArray(messages) ? messages.filter((message) => message && typeof message === "object") : [];
  const latest = trailingPrepared || queued[queued.length - 1] || {};
  const originalTexts = queued
    .map((message) => normalizeText(message.originalText))
    .filter(Boolean);
  const trailingText = normalizeText(trailingPrepared?.originalText);
  if (trailingText) {
    originalTexts.push(trailingText);
  }
  const attachments = queued.flatMap((message) => Array.isArray(message.attachments) ? message.attachments : []);
  const attachmentFailures = queued.flatMap((message) => Array.isArray(message.attachmentFailures) ? message.attachmentFailures : []);
  const originalText = originalTexts.join("\n\n");

  return {
    bindingKey,
    workspaceRoot,
    ...latest,
    originalText,
    text: originalText,
    attachments,
    attachmentFailures,
  };
}

function assembleRuntimeTurnText({ prepared, config = {}, visionContext = {} }) {
  const lines = [];
  const localTime = formatWechatLocalTime(prepared?.receivedAt, config.timeZone);
  const originalText = normalizeText(prepared?.originalText ?? prepared?.text);
  const attachments = Array.isArray(prepared?.attachments) ? prepared.attachments : [];
  const attachmentFailures = Array.isArray(prepared?.attachmentFailures) ? prepared.attachmentFailures : [];
  const imageAttachments = attachments.filter((item) => isImageAttachmentItem(item));
  const visualItems = Array.isArray(visionContext.items) ? visionContext.items : [];
  const visionErrors = Array.isArray(visionContext.errors) ? visionContext.errors : [];

  if (localTime) {
    lines.push(`[${localTime}]`);
  }
  if (originalText) {
    if (lines.length) {
      lines.push("");
    }
    lines.push(originalText);
  }

  if (attachments.length) {
    pushSectionBreak(lines);
    lines.push("Saved attachments:");
    for (const item of attachments) {
      const suffix = item.sourceFileName ? ` (original name: ${item.sourceFileName})` : "";
      lines.push(`- [${item.kind || "attachment"}] ${item.absolutePath}${suffix}`);
    }
    lines.push("Use the saved local files if they are needed for the request.");
  }

  if (visualItems.length) {
    pushSectionBreak(lines);
    lines.push("Visual context from attachments:");
    for (const item of visualItems) {
      const source = normalizeText(item.absolutePath) || normalizeText(item.sourceFileName) || "image";
      lines.push(`- ${source}: ${normalizeText(item.description)}`);
    }
  }

  if (prepared?.weatherContext) {
    pushSectionBreak(lines);
    lines.push("SYSTEM WEATHER CONTEXT (deterministic and privacy-filtered):");
    lines.push("Use this result directly. Do not call a weather tool or web search for this message.");
    lines.push(JSON.stringify(compactWeatherContext(prepared.weatherContext)));
  }

  if (imageAttachments.length) {
    pushSectionBreak(lines);
    lines.push(`If some images are reusable stickers, load \`cyberboss_sticker_tags\` only when needed. ${STICKER_TAG_GUIDANCE}`);
    lines.push(`To save reusable stickers, call \`cyberboss_sticker_save_from_inbox\` once with an \`items\` array. Use 1-3 tags. ${STICKER_DESC_GUIDANCE} Skip ordinary photos, screenshots, and unclear images.`);
    lines.push("Do not describe save steps. The system sends the sticker notice.");
  }

  if (attachmentFailures.length || visionErrors.length) {
    pushSectionBreak(lines);
    lines.push("Attachment intake errors:");
    for (const item of attachmentFailures) {
      const label = item.sourceFileName || item.kind || "attachment";
      lines.push(`- ${label}: ${item.reason}`);
    }
    for (const item of visionErrors) {
      const label = item.absolutePath || item.sourceFileName || item.kind || "image";
      lines.push(`- ${label}: ${item.reason}`);
    }
  }

  return lines.join("\n").trim();
}

function detectWeatherIntent(value) {
  const text = normalizeText(value).replace(/\s+/gu, "");
  if (!text) return "";
  if (/(明天|后天|下周|下个月|几天后)/u.test(text)) return "";
  if (/(我要出门|我一会儿出门|一会儿要出门|马上出门|现在出门|准备出门|出门前|要不要带伞|要不要关窗)/u.test(text)) {
    return "departure";
  }
  if (/(我要睡觉|我要睡了|准备睡觉|准备睡了|马上睡觉|要睡觉了|睡觉前|睡前.*(下雨|雨|关窗|窗户)|晚上.*(下雨|雨|关窗|窗户))/u.test(text)) {
    return "sleep";
  }
  return "";
}

function compactWeatherContext(value) {
  if (value?.status === "unavailable") {
    return {
      status: "unavailable",
      mode: normalizeText(value.mode),
      error: normalizeText(value.error) || "weather_provider_unavailable",
    };
  }
  return {
    status: "ok",
    city: normalizeText(value?.city),
    mode: normalizeText(value?.mode),
    horizonHours: Number(value?.horizonHours) || 8,
    current: value?.current || {},
    nextEightHours: value?.nextEightHours || {},
    advice: value?.advice || {},
  };
}

function shouldBatchImageOnlyInbound(message) {
  const originalText = normalizeText(message?.originalText);
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  const attachmentFailures = Array.isArray(message?.attachmentFailures) ? message.attachmentFailures : [];
  return !originalText
    && attachments.length > 0
    && attachments.every((item) => isImageAttachmentItem(item))
    && attachmentFailures.length === 0;
}

function takeImageOnlyBatchMessages(messages, maxAttachments) {
  const batchMessages = [];
  const remainingMessages = [];
  let remainingCapacity = Math.max(1, Number(maxAttachments) || 1);

  for (const message of Array.isArray(messages) ? messages : []) {
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    if (!attachments.length) {
      continue;
    }
    if (remainingCapacity <= 0) {
      remainingMessages.push(message);
      continue;
    }
    if (attachments.length <= remainingCapacity) {
      batchMessages.push(message);
      remainingCapacity -= attachments.length;
      continue;
    }
    batchMessages.push({
      ...message,
      attachments: attachments.slice(0, remainingCapacity),
    });
    remainingMessages.push({
      ...message,
      attachments: attachments.slice(remainingCapacity),
    });
    remainingCapacity = 0;
  }

  return {
    batchMessages,
    remainingMessages,
  };
}

function clonePreparedInboundMessage(prepared) {
  return {
    workspaceId: prepared.workspaceId,
    accountId: prepared.accountId,
    senderId: prepared.senderId,
    messageId: prepared.messageId,
    contextToken: prepared.contextToken,
    provider: prepared.provider,
    originalText: prepared.originalText,
    text: prepared.text,
    attachments: Array.isArray(prepared.attachments) ? prepared.attachments : [],
    attachmentFailures: Array.isArray(prepared.attachmentFailures) ? prepared.attachmentFailures : [],
    receivedAt: prepared.receivedAt,
  };
}

function isPlainTextPreparedMessage(prepared) {
  const originalText = normalizeText(prepared?.originalText);
  const attachments = Array.isArray(prepared?.attachments) ? prepared.attachments : [];
  const attachmentFailures = Array.isArray(prepared?.attachmentFailures) ? prepared.attachmentFailures : [];
  return Boolean(originalText) && attachments.length === 0 && attachmentFailures.length === 0;
}

function isImageAttachmentItem(item) {
  return Boolean(item?.isImage) || normalizeText(item?.contentType).toLowerCase().startsWith("image/")
    || normalizeText(item?.kind).toLowerCase() === "image";
}

function pushSectionBreak(lines) {
  if (lines.length) {
    lines.push("");
  }
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function formatWechatLocalTime(receivedAt, timeZone = getLocalTimeZone()) {
  const value = typeof receivedAt === "string" ? receivedAt.trim() : "";
  if (!value) {
    return "";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: normalizeText(timeZone) || getLocalTimeZone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(parsed).replace(/\//g, "-");
}

function getLocalTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
}

module.exports = {
  assembleRuntimeTurnText,
  buildInboundDraft,
  buildMergedInboundPrepared,
  clonePreparedInboundMessage,
  compactWeatherContext,
  detectWeatherIntent,
  isImageAttachmentItem,
  isPlainTextPreparedMessage,
  shouldBatchImageOnlyInbound,
  takeImageOnlyBatchMessages,
};
