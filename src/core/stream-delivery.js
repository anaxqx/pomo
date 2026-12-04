const { sanitizeProtocolLeakText } = require("../adapters/runtime/codex/protocol-leak-monitor");

const CURRENT_REPLY_HEADER = "===== 本轮模型回复 =====";

class StreamDelivery {
  constructor({
    channelAdapter,
    sessionStore,
    onDeferredSystemReply,
    onQueuedOutboundReply,
    onStickerRequest,
    systemReplyRetryScheduleMs,
    sameTokenRetryDelayMs,
  }) {
    this.channelAdapter = channelAdapter;
    this.sessionStore = sessionStore;
    this.onDeferredSystemReply = typeof onDeferredSystemReply === "function" ? onDeferredSystemReply : null;
    this.onQueuedOutboundReply = typeof onQueuedOutboundReply === "function" ? onQueuedOutboundReply : null;
    this.onStickerRequest = typeof onStickerRequest === "function" ? onStickerRequest : null;
    this.systemReplyRetryScheduleMs = Array.isArray(systemReplyRetryScheduleMs) && systemReplyRetryScheduleMs.length
      ? systemReplyRetryScheduleMs.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 0)
      : [1_500, 2_500, 4_000, 6_000];
    this.sameTokenRetryDelayMs = Number.isFinite(sameTokenRetryDelayMs) && sameTokenRetryDelayMs >= 0
      ? sameTokenRetryDelayMs
      : 800;
    this.replyTargetByBindingKey = new Map();
    this.replyTargetByTurnKey = new Map();
    this.replyTargetQueueByThreadId = new Map();
    this.deferredReplyPrefixByBindingKey = new Map();
    this.stateByRunKey = new Map();
    this.runSequence = 0;
  }

  setReplyTarget(bindingKey, target) {
    if (!bindingKey || !target?.userId || !target?.contextToken) {
      return;
    }
    this.replyTargetByBindingKey.set(bindingKey, {
      userId: String(target.userId).trim(),
      contextToken: String(target.contextToken).trim(),
      provider: normalizeText(target.provider),
      messageId: normalizeText(String(target.messageId ?? "")),
    });
  }

  queueReplyTargetForThread(threadId, target) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTarget = normalizeReplyTarget(target);
    if (!normalizedThreadId || !normalizedTarget) {
      return;
    }
    const queue = this.replyTargetQueueByThreadId.get(normalizedThreadId) || [];
    queue.push(normalizedTarget);
    this.replyTargetQueueByThreadId.set(normalizedThreadId, queue);
    this.bindQueuedReplyTargetsToActiveThreadRuns(normalizedThreadId);
  }

  bindReplyTargetForTurn({ threadId = "", turnId = "", target = null } = {}) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTurnId = normalizeText(turnId);
    const normalizedTarget = normalizeReplyTarget(target);
    if (!normalizedThreadId || !normalizedTurnId || !normalizedTarget) {
      this.queueReplyTargetForThread(normalizedThreadId, target);
      return;
    }

    const runKey = buildRunKey(normalizedThreadId, normalizedTurnId);
    this.replyTargetByTurnKey.set(runKey, normalizedTarget);
    const activeState = this.stateByRunKey.get(runKey);
    if (activeState) {
      this.applyThreadReplyTarget(activeState, normalizedTarget);
    }
  }

  setDeferredReplyPrefix(bindingKey, text) {
    const normalizedBindingKey = normalizeText(bindingKey);
    const normalizedText = trimOuterBlankLines(normalizeLineEndings(text));
    if (!normalizedBindingKey || !normalizedText) {
      return;
    }
    this.deferredReplyPrefixByBindingKey.set(normalizedBindingKey, normalizedText);
  }

  resolveReplyTargetForRun({ threadId = "", turnId = "" } = {}) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTurnId = normalizeText(turnId);
    if (!normalizedThreadId) {
      return null;
    }

    const runKey = buildRunKey(normalizedThreadId, normalizedTurnId);
    const state = this.stateByRunKey.get(runKey);
    if (state?.replyTarget) {
      return normalizeReplyTarget(state.replyTarget);
    }

    const exactTurnTarget = this.replyTargetByTurnKey.get(runKey);
    if (exactTurnTarget) {
      return normalizeReplyTarget(exactTurnTarget);
    }

    const queuedTargets = this.replyTargetQueueByThreadId.get(normalizedThreadId);
    if (Array.isArray(queuedTargets) && queuedTargets.length > 0) {
      return normalizeReplyTarget(queuedTargets[0]);
    }

    const linked = this.sessionStore.findBindingForThreadId(normalizedThreadId);
    if (!linked?.bindingKey) {
      return null;
    }
    return normalizeReplyTarget(this.replyTargetByBindingKey.get(linked.bindingKey));
  }

  async handleRuntimeEvent(event) {
    const threadId = normalizeText(event?.payload?.threadId);
    const turnId = normalizeText(event?.payload?.turnId);
    if (!threadId) {
      return;
    }

    switch (event.type) {
      case "runtime.turn.started": {
        const state = this.ensureRunState(threadId, turnId);
        state.turnId = turnId || state.turnId;
        this.attachReplyTarget(state);
        return;
      }
      case "runtime.reply.delta": {
        const state = this.ensureRunState(threadId, turnId);
        this.upsertItem(state, {
          itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
          text: normalizeLineEndings(event.payload.text),
          completed: false,
        });
        return;
      }
      case "runtime.reply.completed": {
        const state = this.ensureRunState(threadId, turnId);
        this.upsertItem(state, {
          itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
          text: normalizeLineEndings(event.payload.text),
          completed: true,
          phase: normalizeText(event.payload.phase),
        });
        await this.flush(state, { force: false });
        return;
      }
      case "runtime.turn.completed": {
        const state = this.ensureRunState(threadId, turnId);
        state.turnId = turnId || state.turnId;
        this.captureTurnCompletionText(state, event.payload.text);
        await this.flush(state, { force: true });
        this.disposeRunState(state.runKey);
        return;
      }
      case "runtime.turn.failed":
        this.disposeRunState(buildRunKey(threadId, turnId));
        return;
      default:
        return;
    }
  }

  ensureRunState(threadId, turnId = "") {
    const runKey = buildRunKey(threadId, turnId);
    const existing = this.stateByRunKey.get(runKey);
    if (existing) {
      return existing;
    }

    const created = {
      runKey,
      threadId,
      bindingKey: "",
      replyTarget: null,
      deferredReplyPrefix: "",
      turnId: normalizeText(turnId),
      itemOrder: [],
      items: new Map(),
      sentItemIds: new Set(),
      sendChain: Promise.resolve(),
      flushPromise: null,
      sequence: this.runSequence += 1,
      threadReplyTargetAttached: false,
      decorationSent: false,
    };
    this.stateByRunKey.set(runKey, created);
    this.attachReplyTarget(created);
    return created;
  }

  attachReplyTarget(state) {
    if (!state.threadReplyTargetAttached && state.turnId) {
      const exactTurnTarget = this.replyTargetByTurnKey.get(buildRunKey(state.threadId, state.turnId)) || null;
      if (exactTurnTarget) {
        this.applyThreadReplyTarget(state, exactTurnTarget);
      }
    }
    if (!state.threadReplyTargetAttached) {
      const threadTarget = this.consumeQueuedReplyTarget(state.threadId);
      if (threadTarget) {
        this.applyThreadReplyTarget(state, threadTarget);
      }
    }
    const linked = this.sessionStore.findBindingForThreadId(state.threadId);
    if (!linked?.bindingKey) {
      return;
    }
    state.bindingKey = linked.bindingKey;
    if (!state.replyTarget) {
      const target = this.replyTargetByBindingKey.get(linked.bindingKey);
      state.replyTarget = target;
    }
    if (!state.deferredReplyPrefix) {
      const prefix = this.deferredReplyPrefixByBindingKey.get(linked.bindingKey) || "";
      if (prefix) {
        state.deferredReplyPrefix = prefix;
        this.deferredReplyPrefixByBindingKey.delete(linked.bindingKey);
      }
    }
  }

  captureTurnCompletionText(state, text) {
    const normalized = trimOuterBlankLines(normalizeLineEndings(text));
    if (!normalized || state.itemOrder.length > 0) {
      return;
    }
    this.upsertItem(state, {
      itemId: `result-${state.turnId || state.threadId}`,
      text: normalized,
      completed: true,
    });
  }

  upsertItem(state, { itemId, text, completed, phase = "" }) {
    if (!text) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
      state.items.set(itemId, {
        currentText: "",
        completedText: "",
        completed: false,
      });
    }

    const current = state.items.get(itemId);
    if (completed) {
      current.currentText = text;
      current.completedText = text;
      current.completed = true;
      current.phase = phase;
      return;
    }

    current.currentText = appendStreamingText(current.currentText, text);
  }

  setItemText(state, itemId, text, completed) {
    if (!text) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
      state.items.set(itemId, {
        currentText: "",
        completedText: "",
        completed: false,
      });
    }

    const current = state.items.get(itemId);
    current.currentText = text;
    if (completed) {
      current.completedText = text;
    }
    current.completed = Boolean(completed);
  }

  async flush(state, { force }) {
    const previous = state.flushPromise || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.flushNow(state, { force }));
    const tracked = current.finally(() => {
      const latestState = this.stateByRunKey.get(state.runKey);
      if (latestState && latestState.flushPromise === tracked) {
        latestState.flushPromise = null;
      }
    });
    state.flushPromise = tracked;
    await tracked;
  }

  async flushNow(state, { force }) {
    if (!state.replyTarget) {
      return;
    }

    if (state.replyTarget.provider === "system") {
      await this.flushSystemReply(state, { force });
      return;
    }

    const pendingDeliveries = collectPendingReplyDeliveries(state, { force });
    if (!pendingDeliveries.length) {
      return;
    }

    state.sendChain = state.sendChain.then(async () => {
      for (let index = 0; index < pendingDeliveries.length; index += 1) {
        const delivery = pendingDeliveries[index];
        await this.sendReplyDelivery(state, delivery, {
          prependDeferredPrefix: index === 0 && Boolean(state.deferredReplyPrefix),
        });
        state.sentItemIds.add(delivery.itemId);
        if (index === 0 && state.deferredReplyPrefix) {
          state.deferredReplyPrefix = "";
        }
      }
    }).catch((error) => {
      const failedDelivery = pendingDeliveries[0];
      const failedText = buildDeliveryPreviewText(failedDelivery);
      void this.deferSystemReply(state, buildEffectiveReplyText(state.deferredReplyPrefix, failedText), error, "plain_reply");
      console.error(`[cyberboss] failed to deliver reply thread=${state.threadId}: ${error.message}`);
    });

    await state.sendChain;
  }

  async flushSystemReply(state, { force }) {
    if (!force) {
      return;
    }

    const discovery = state.replyTarget.dailyDiscovery;
    const finalItem = discovery ? findDiscoveryReplyItem(state) : null;
    const replyText = discovery ? finalItem?.completedText || "" : buildReplyText(state, { completedOnly: false });
    let resolved = resolveSystemReplyAction(discovery ? unwrapJsonCodeFence(replyText) || replyText : replyText);
    if (discovery && resolved.kind === "invalid" && finalItem?.phase === "final_answer"
      && resolved.reason === "final reply is not a JSON object"
      && !/^(?:\{|\[|```|json\s*:)/i.test(replyText.trim())) {
      const message = sanitizeReplyText(replyText).trim();
      if (message) {
        resolved = { kind: "send_message", message };
        console.log(`[cyberboss] daily discovery using final text turn=${state.turnId}`);
      }
    }
    if (discovery && resolved.kind === "silent") {
      resolved = { kind: "invalid", reason: "daily discovery requires send_message" };
    }
    if (resolved.kind === "silent") {
      this.markAllItemsSent(state);
      console.log(
        `[cyberboss] suppressed system reply thread=${state.threadId} action=silent preview=${JSON.stringify(replyText.slice(0, 120))}`
      );
      return;
    }

    if (resolved.kind !== "send_message") {
      console.error(
        `[cyberboss] invalid ${discovery ? "daily discovery" : "system reply"} thread=${state.threadId} turn=${state.turnId} reason=${resolved.reason} preview=${JSON.stringify(replyText.slice(0, 160))}`
      );
      return;
    }

    state.sendChain = state.sendChain.then(async () => {
      await this.sendSystemReply(state, resolved.message);
      this.markAllItemsSent(state);
    }).catch((error) => {
      console.error(`[cyberboss] failed to deliver system reply thread=${state.threadId}: ${error.message}`);
    });

    await state.sendChain;
  }

  async sendReplyDelivery(state, delivery, { prependDeferredPrefix = false } = {}) {
    if (!delivery || !state.replyTarget) {
      return;
    }

    if (delivery.kind === "silent") {
      return;
    }

    if (delivery.kind === "invalid_action") {
      console.error(
        `[cyberboss] invalid structured action item thread=${state.threadId} reason=${delivery.reason} preview=${JSON.stringify((delivery.sourceText || "").slice(0, 160))}`
      );
      return;
    }

    const baseText = delivery.kind === "action"
      ? replaceNaturalLanguageEmDashes(delivery.message)
      : delivery.text;
    if (!baseText) {
      return;
    }
    const directives = extractReplyDirectives(baseText);

    // Split a single reply into several chat bubbles wherever the model placed a
    // bubble separator (a line of only ---), so it reads like natural texting
    // instead of one long paragraph. The deferred prefix rides on the first one.
    const bubbles = splitReplyIntoBubbles(directives.text);
    for (let index = 0; index < bubbles.length; index += 1) {
      const withPrefix = index === 0 && prependDeferredPrefix;
      const payload = {
        userId: state.replyTarget.userId,
        text: withPrefix
          ? buildEffectiveReplyText(replaceNaturalLanguageEmDashes(state.deferredReplyPrefix), bubbles[index])
          : bubbles[index],
        contextToken: state.replyTarget.contextToken,
      };
      if (withPrefix) {
        payload.preserveBlock = true;
      }
      await this.sendTextWithRetry(state, payload, { kind: "plain_reply" });
    }
    await this.sendReplyDecorationBestEffort(state, directives);
  }

  async sendReplyDecorationBestEffort(state, directives) {
    if (state.decorationSent) {
      return;
    }
    const stickerTag = normalizeText(directives?.stickerTag);
    const reaction = normalizeTelegramReaction(directives?.reaction);
    if (!stickerTag && !reaction) {
      return;
    }
    state.decorationSent = true;

    try {
      // A sticker is a full standalone response, so it wins if a malformed model
      // reply emits both directives. The persona tells the model to choose one.
      if (stickerTag) {
        if (!this.onStickerRequest) {
          console.warn(`[cyberboss] reply decoration skipped thread=${state.threadId} kind=sticker reason=unsupported`);
          return;
        }
        const sent = await this.onStickerRequest({
          tag: stickerTag,
          target: normalizeReplyTarget(state.replyTarget),
          threadId: state.threadId,
        });
        if (!sent) {
          console.warn(
            `[cyberboss] reply decoration skipped thread=${state.threadId} kind=sticker reason=no_matching_sticker tag=${JSON.stringify(stickerTag)}`
          );
          return;
        }
        console.log(`[cyberboss] reply decoration delivered thread=${state.threadId} kind=sticker`);
        return;
      }
      if (!state.replyTarget.messageId) {
        console.warn(`[cyberboss] reply decoration skipped thread=${state.threadId} kind=reaction reason=missing_message_id`);
        return;
      }
      if (typeof this.channelAdapter.setMessageReaction !== "function") {
        console.warn(`[cyberboss] reply decoration skipped thread=${state.threadId} kind=reaction reason=unsupported`);
        return;
      }
      await this.channelAdapter.setMessageReaction({
        userId: state.replyTarget.userId,
        messageId: state.replyTarget.messageId,
        emoji: reaction,
      });
      console.log(`[cyberboss] reply decoration delivered thread=${state.threadId} kind=reaction`);
    } catch (error) {
      console.warn(
        `[cyberboss] reply decoration skipped thread=${state.threadId}: ${error.message}`
      );
    }
  }

  async sendSystemReply(state, text) {
    if (state.replyTarget.dailyDiscovery) {
      const accepted = await this.sendTextWithRetry(state, {
        userId: state.replyTarget.userId,
        text: replaceNaturalLanguageEmDashes(text),
        contextToken: state.replyTarget.contextToken,
        preserveBlock: true,
      }, { kind: "system_reply" });
      if (accepted) {
        console.log(`[cyberboss] daily discovery accepted by channel turn=${state.turnId} trigger=${state.replyTarget.messageId}`);
      }
      return;
    }
    const bubbles = splitReplyIntoBubbles(replaceNaturalLanguageEmDashes(text));
    for (const bubble of bubbles) {
      const payload = {
        userId: state.replyTarget.userId,
        text: bubble,
        contextToken: state.replyTarget.contextToken,
      };
      await this.sendTextWithRetry(state, payload, { kind: "system_reply" });
    }
  }

  async sendTextWithRetry(state, payload, { kind }) {
    const initialTarget = state.replyTarget;
    try {
      await this.channelAdapter.sendText(payload);
      return true;
    } catch (error) {
      const retryTarget = this.resolveRetriableReplyTarget(initialTarget, error);
      if (!retryTarget) {
        const deferred = await this.deferSystemReply(state, payload.text, error, kind);
        if (deferred) {
          return false;
        }
        const queued = await this.queueOutboundReply(state, payload, error, kind);
        if (queued) {
          return false;
        }
        throw error;
      }
      console.warn(
        `[cyberboss] system reply retrying with refreshed context token thread=${state.threadId} user=${retryTarget.userId}`
      );
      try {
        const retryPayload = {
          userId: retryTarget.userId,
          text: payload.text,
          contextToken: retryTarget.contextToken,
        };
        if (payload.preserveBlock) {
          retryPayload.preserveBlock = true;
        }
        await this.channelAdapter.sendText(retryPayload);
        state.replyTarget = retryTarget;
        if (state.bindingKey) {
          this.replyTargetByBindingKey.set(state.bindingKey, {
            userId: retryTarget.userId,
            contextToken: retryTarget.contextToken,
            provider: retryTarget.provider,
            messageId: retryTarget.messageId,
          });
        }
        return true;
      } catch (retryError) {
        const deferred = await this.deferSystemReply(state, payload.text, retryError, kind);
        if (deferred) {
          return false;
        }
        const queued = await this.queueOutboundReply(state, retryPayload, retryError, kind);
        if (queued) {
          return false;
        }
        throw retryError;
      }
    }
  }

  async queueOutboundReply(state, payload, error, kind = "plain_reply") {
    if (typeof this.onQueuedOutboundReply !== "function" || !isRetryableDeliveryFailure(error)) {
      return false;
    }
    const target = state?.replyTarget || {};
    if (!target.userId || !payload?.text) {
      return false;
    }
    try {
      await this.onQueuedOutboundReply({
        threadId: state.threadId,
        userId: target.userId,
        text: payload.text,
        preserveBlock: payload.preserveBlock === true,
        error,
        kind: target.dailyDiscovery ? "daily_discovery" : kind,
      });
      console.warn(
        `[cyberboss] queued undelivered reply for retry thread=${state.threadId} user=${target.userId}`
      );
      return true;
    } catch (queueError) {
      console.error(`[cyberboss] failed to queue undelivered reply thread=${state.threadId}: ${queueError.message}`);
      return false;
    }
  }

  async deferSystemReply(state, text, error, kind = "plain_reply") {
    if (typeof this.onDeferredSystemReply !== "function") {
      return false;
    }
    if (!isSystemReplyContextFailure(error)) {
      return false;
    }
    const target = state?.replyTarget || {};
    if (!target.userId || !text) {
      return false;
    }
    try {
      await this.onDeferredSystemReply({
        threadId: state.threadId,
        userId: target.userId,
        text,
        error,
        kind,
      });
      console.warn(
        `[cyberboss] deferred system reply until the next inbound message thread=${state.threadId} user=${target.userId}`
      );
      return true;
    } catch (deferError) {
      console.error(`[cyberboss] failed to defer system reply thread=${state.threadId}: ${deferError.message}`);
      return false;
    }
  }

  resolveRetriableReplyTarget(currentTarget, error) {
    if (!isSystemReplyContextFailure(error)) {
      return null;
    }
    if (!currentTarget?.userId) {
      return null;
    }
    if (typeof this.channelAdapter.getKnownContextTokens !== "function") {
      return null;
    }
    const tokens = this.channelAdapter.getKnownContextTokens();
    const refreshedContextToken = normalizeText(tokens?.[currentTarget.userId]);
    if (!refreshedContextToken || refreshedContextToken === currentTarget.contextToken) {
      return null;
    }
    return {
      ...currentTarget,
      contextToken: refreshedContextToken,
    };
  }

  disposeRunState(runKey) {
    const normalizedRunKey = normalizeText(runKey);
    if (!normalizedRunKey) {
      return;
    }
    this.replyTargetByTurnKey.delete(normalizedRunKey);
    this.stateByRunKey.delete(normalizedRunKey);
  }

  bindQueuedReplyTargetsToActiveThreadRuns(threadId) {
    const queue = this.replyTargetQueueByThreadId.get(threadId);
    if (!Array.isArray(queue) || !queue.length) {
      return;
    }
    const states = [...this.stateByRunKey.values()]
      .filter((state) => state.threadId === threadId && !state.threadReplyTargetAttached)
      .sort((left, right) => left.sequence - right.sequence);
    for (const state of states) {
      const nextTarget = queue.shift();
      if (!nextTarget) {
        break;
      }
      this.applyThreadReplyTarget(state, nextTarget);
    }
    if (queue.length) {
      this.replyTargetQueueByThreadId.set(threadId, queue);
      return;
    }
    this.replyTargetQueueByThreadId.delete(threadId);
  }

  consumeQueuedReplyTarget(threadId) {
    const queue = this.replyTargetQueueByThreadId.get(threadId);
    if (!Array.isArray(queue) || !queue.length) {
      return null;
    }
    const target = queue.shift() || null;
    if (queue.length) {
      this.replyTargetQueueByThreadId.set(threadId, queue);
    } else {
      this.replyTargetQueueByThreadId.delete(threadId);
    }
    return target;
  }

  applyThreadReplyTarget(state, target) {
    state.replyTarget = { ...target };
    state.threadReplyTargetAttached = true;
  }

  markAllItemsSent(state) {
    for (const itemId of state.itemOrder) {
      state.sentItemIds.add(itemId);
    }
  }
}

function buildRunKey(threadId, turnId = "") {
  const normalizedThreadId = normalizeText(threadId);
  const normalizedTurnId = normalizeText(turnId);
  return normalizedTurnId
    ? `${normalizedThreadId}:${normalizedTurnId}`
    : `${normalizedThreadId}:pending`;
}

function buildReplyText(state, { completedOnly }) {
  const parts = [];
  for (const itemId of state.itemOrder) {
    const item = state.items.get(itemId);
    if (!item) {
      continue;
    }

    const sourceText = completedOnly
      ? (item.completed ? item.completedText : "")
      : (item.completed ? item.completedText : item.currentText);
    const normalized = trimOuterBlankLines(sourceText);
    if (normalized) {
      parts.push(normalized);
    }
  }
  return parts.join("\n\n");
}

function findDiscoveryReplyItem(state) {
  const completed = state.itemOrder.map((itemId) => state.items.get(itemId)).filter((item) => item?.completed);
  return completed.findLast((item) => item.phase === "final_answer")
    || completed.findLast((item) => !item.phase);
}

function collectPendingReplyDeliveries(state, { force }) {
  const pending = [];
  for (const itemId of state.itemOrder) {
    if (state.sentItemIds.has(itemId)) {
      continue;
    }
    const item = state.items.get(itemId);
    if (!item) {
      continue;
    }
    const sourceText = resolvePlainReplySourceText(item, force);
    if (!sourceText) {
      continue;
    }
    const structuredAction = classifyReplyItemSourceText(sourceText);
    if (structuredAction) {
      pending.push(buildActionDelivery(itemId, sourceText, structuredAction));
      continue;
    }
    // Run the style fallback while Markdown code boundaries are still visible.
    // markdownToPlainText intentionally removes those markers afterward.
    const fallbackText = replaceNaturalLanguageEmDashes(sourceText);
    const plainText = markdownToPlainText(fallbackText);
    const sanitizedText = sanitizeReplyText(plainText);
    if (!sanitizedText) {
      continue;
    }
    pending.push({ itemId, kind: "plain", text: sanitizedText });
  }
  return pending;
}

function resolvePlainReplySourceText(item, force) {
  if (!item || typeof item !== "object") {
    return "";
  }
  if (item.completed) {
    return trimOuterBlankLines(item.completedText || item.currentText || "");
  }
  if (!force) {
    return "";
  }
  return trimOuterBlankLines(item.currentText || "");
}

const MAX_REPLY_BUBBLES = 6;
const BUBBLE_SEPARATOR = /^\s*-{3,}\s*$/;
const REPLY_DIRECTIVE_AT_END = /\[\[(reaction|sticker):([^\]\r\n]{1,32})\]\]\s*$/u;
const TELEGRAM_REACTION_BY_MARKER = new Map([
  ["❤", "❤"],
  ["❤️", "❤"],
  ["👍", "👍"],
  ["🥰", "🥰"],
  ["🎉", "🎉"],
  ["🤔", "🤔"],
  ["👀", "👀"],
  ["🤗", "🤗"],
]);
const TECHNICAL_TOKEN = /(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>()，。；！？、]+|(?:~|\.{1,2})?\/[^\s<>()，。；！？、]+|[A-Za-z]:\\[^\s<>()，。；！？、]+|(?:[^\s/\\，。；！？、]+[/\\])+[^\s/\\，。；！？、]+|--?[A-Za-z0-9][^\s，。；！？、]*|[^\s/\\<>:"|?*]+\.[A-Za-z0-9][A-Za-z0-9._-]{0,15}(?=$|[\s,，。;；:：!?！？)\]}])/g;

// The model can piggyback one tiny delivery hint on the end of its normal
// response. Directives are stripped before user-visible delivery whether the
// model puts one on its own line or immediately after prose. A marker-only line
// indented as code remains visible because markdownToPlainText() uses four spaces.
function extractReplyDirectives(text) {
  let source = trimOuterBlankLines(normalizeLineEndings(String(text || "")));
  let reaction = "";
  let stickerTag = "";
  while (source) {
    const match = source.match(REPLY_DIRECTIVE_AT_END);
    if (!match) {
      break;
    }
    const markerIndex = match.index;
    const lineStart = source.lastIndexOf("\n", markerIndex - 1) + 1;
    const beforeMarkerOnLine = source.slice(lineStart, markerIndex);
    if (!beforeMarkerOnLine.trim() && /^(?: {4,}|\t+)/.test(beforeMarkerOnLine)) {
      break;
    }
    if (match[1] === "reaction" && !reaction) {
      reaction = normalizeTelegramReaction(match[2]);
    }
    if (match[1] === "sticker" && !stickerTag) {
      stickerTag = normalizeText(match[2]);
    }
    source = source.slice(0, markerIndex).trimEnd();
  }
  return {
    text: trimOuterBlankLines(source),
    reaction,
    stickerTag,
  };
}

function normalizeTelegramReaction(value) {
  return TELEGRAM_REACTION_BY_MARKER.get(normalizeText(value)) || "";
}

// Replace em dashes only in natural-language spans. Code fences, inline code,
// bubble separators, URLs, paths, filenames, and command options are passed
// through byte-for-byte so a style fallback can never corrupt technical text.
function replaceNaturalLanguageEmDashes(text) {
  const source = String(text || "");
  if (!source.includes("—")) {
    return source;
  }

  const lines = normalizeLineEndings(source).split("\n");
  let inFence = false;
  return lines.map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence || BUBBLE_SEPARATOR.test(line)) {
      return line;
    }
    return replaceOutsideInlineCode(line);
  }).join("\n");
}

function replaceOutsideInlineCode(line) {
  let result = "";
  let cursor = 0;
  while (cursor < line.length) {
    const opening = line.indexOf("`", cursor);
    if (opening < 0) {
      return result + replaceOutsideTechnicalTokens(line.slice(cursor));
    }
    result += replaceOutsideTechnicalTokens(line.slice(cursor, opening));
    let tickCount = 1;
    while (line[opening + tickCount] === "`") {
      tickCount += 1;
    }
    const delimiter = "`".repeat(tickCount);
    const closing = line.indexOf(delimiter, opening + tickCount);
    if (closing < 0) {
      return result + line.slice(opening);
    }
    result += line.slice(opening, closing + tickCount);
    cursor = closing + tickCount;
  }
  return result;
}

function replaceOutsideTechnicalTokens(text) {
  let result = "";
  let cursor = 0;
  TECHNICAL_TOKEN.lastIndex = 0;
  for (const match of text.matchAll(TECHNICAL_TOKEN)) {
    result += replaceEmDashRuns(text.slice(cursor, match.index));
    result += match[0];
    cursor = match.index + match[0].length;
  }
  return result + replaceEmDashRuns(text.slice(cursor));
}

function replaceEmDashRuns(text) {
  return text.replace(/[ \t]*—+[ \t]*/g, (match, offset, source) => {
    const before = source[offset - 1] || "";
    const after = source[offset + match.length] || "";
    if (!before || !after || /[。！？!?；;，,:：、.]/.test(before) || /[。！？!?；;，,:：、.]/.test(after)) {
      return "";
    }
    return "。";
  });
}

// Split a reply into chat bubbles on explicit "---" separator lines or blank
// paragraph breaks. Separators and blank lines inside code fences are ignored
// so code stays intact. Single newlines remain inside a bubble for compact
// lists. Capped at MAX_REPLY_BUBBLES; overflow is merged into the final bubble.
function splitReplyIntoBubbles(text) {
  const normalized = normalizeLineEndings(String(text || ""));
  if (!normalized.trim()) {
    return [];
  }
  const segments = [];
  let current = [];
  let inFence = false;
  for (const line of normalized.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && (BUBBLE_SEPARATOR.test(line) || (!line.trim() && current.some((item) => item.trim())))) {
      segments.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
  }
  segments.push(current.join("\n"));

  const bubbles = segments.map((segment) => trimOuterBlankLines(segment)).filter(Boolean);
  if (bubbles.length <= 1) {
    const single = trimOuterBlankLines(normalized);
    return single ? [single] : [];
  }
  if (bubbles.length > MAX_REPLY_BUBBLES) {
    const head = bubbles.slice(0, MAX_REPLY_BUBBLES - 1);
    const tail = bubbles.slice(MAX_REPLY_BUBBLES - 1).join("\n\n");
    return [...head, tail];
  }
  return bubbles;
}

function buildEffectiveReplyText(deferredPrefix, replyText) {
  const prefix = trimOuterBlankLines(normalizeLineEndings(deferredPrefix));
  const body = trimOuterBlankLines(normalizeLineEndings(replyText));
  if (prefix && body) {
    return `${prefix}\n\n${CURRENT_REPLY_HEADER}\n${body}`;
  }
  return prefix || body;
}

function markdownToPlainText(text) {
  let result = normalizeLineEndings(text);
  result = result.replace(/```([^\n]*)\n?([\s\S]*?)```/g, (_, language, code) => {
    const label = String(language || "").trim();
    const body = indentBlock(String(code || ""));
    return label ? `\n${label}:\n${body}\n` : `\nCode:\n${body}\n`;
  });
  result = result.replace(/```([^\n]*)\n?([\s\S]*)$/g, (_, language, code) => {
    const label = String(language || "").trim();
    const body = indentBlock(String(code || ""));
    return label ? `\n${label}:\n${body}\n` : `\nCode:\n${body}\n`;
  });
  result = result.replace(/!\[[^\]]*]\([^)]*\)/g, "");
  result = result.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  result = result.replace(/`([^`]+)`/g, "$1");
  result = result.replace(/^#{1,6}\s*(.+)$/gm, "$1");
  result = result.replace(/\*\*([^*]+)\*\*/g, "$1");
  result = result.replace(/\*([^*]+)\*/g, "$1");
  result = result.replace(/^>\s?/gm, "> ");
  result = result.replace(/^\|[\s:|-]+\|$/gm, "");
  result = result.replace(/^\|(.+)\|$/gm, (_, inner) =>
    String(inner || "").split("|").map((cell) => cell.trim()).join("  ")
  );
  result = result.replace(/\n{3,}/g, "\n\n");
  return trimOuterBlankLines(result);
}

function appendStreamingText(current, next) {
  const base = String(current || "");
  const incoming = String(next || "");
  if (!incoming) {
    return base;
  }
  if (!base) {
    return incoming;
  }
  if (base.endsWith(incoming)) {
    return base;
  }
  if (incoming.startsWith(base)) {
    return incoming;
  }

  const maxOverlap = Math.min(base.length, incoming.length);
  for (let size = maxOverlap; size > 0; size -= 1) {
    if (base.slice(-size) === incoming.slice(0, size)) {
      return `${base}${incoming.slice(size)}`;
    }
  }

  return `${base}${incoming}`;
}

function indentBlock(text) {
  const normalized = trimOuterBlankLines(normalizeLineEndings(text));
  if (!normalized) {
    return "";
  }
  return normalized.split("\n").map((line) => `    ${line}`).join("\n");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeReplyTarget(target) {
  if (!target?.userId || !target?.contextToken) {
    return null;
  }
  return {
    userId: String(target.userId).trim(),
    contextToken: String(target.contextToken).trim(),
    provider: normalizeText(target.provider),
    messageId: normalizeText(String(target.messageId ?? "")),
    ...(target.provider === "system" && target.dailyDiscovery === true ? { dailyDiscovery: true } : {}),
  };
}

function normalizeLineEndings(value) {
  return String(value || "").replace(/\r\n/g, "\n");
}

function trimOuterBlankLines(text) {
  return String(text || "")
    .replace(/^\s*\n+/g, "")
    .replace(/\n+\s*$/g, "");
}

function sanitizeReplyText(plainReplyText) {
  const normalized = normalizeLineEndings(String(plainReplyText || ""));
  if (!normalized) {
    return "";
  }
  const protocolSanitized = sanitizeProtocolLeakText(normalized);
  return trimOuterBlankLines(protocolSanitized.text || "");
}

function resolveSystemReplyAction(replyText) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  if (!normalized) {
    return { kind: "invalid", reason: "final reply is empty" };
  }

  const candidate = extractSystemActionJsonCandidate(normalized) || normalized;
  const parsed = tryParseJson(candidate);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    const repaired = tryRepairJsonAction(candidate);
    if (repaired) {
      const repairedAction = normalizeSystemActionName(repaired.action);
      if (repairedAction === "silent") {
        return { kind: "silent" };
      }
      if (repairedAction === "send_message") {
        const repairedMessage = sanitizeProtocolLeakText(normalizeLineEndings(repaired.message)).text.trim();
        if (repairedMessage) {
          return { kind: "send_message", message: repairedMessage };
        }
      }
    }
    return { kind: "invalid", reason: "final reply is not a JSON object" };
  }

  const action = normalizeSystemActionName(parsed.action || parsed.cyberboss_action);
  if (action === "silent") {
    return { kind: "silent" };
  }
  if (action !== "send_message") {
    return { kind: "invalid", reason: "unsupported action" };
  }

  const message = sanitizeProtocolLeakText(normalizeLineEndings(String(parsed.message || parsed.text || ""))).text.trim();
  if (!message) {
    return { kind: "invalid", reason: "send_message requires a non-empty message" };
  }

  return { kind: "send_message", message };
}

function classifyReplyItemSourceText(replyText) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  if (!normalized) {
    return null;
  }
  const unfenced = unwrapJsonCodeFence(normalized) || normalized;
  const stripped = unfenced.replace(/^json\s*:\s*/i, "").trim();
  const candidate = extractSystemActionJsonCandidate(stripped) || (stripped.startsWith("{") ? stripped : "");
  if (!candidate) {
    return null;
  }
  if (candidate !== stripped) {
    return null;
  }
  return resolveSystemReplyAction(candidate);
}

function unwrapJsonCodeFence(text) {
  const match = String(text || "").trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? String(match[1] || "").trim() : "";
}

function buildActionDelivery(itemId, sourceText, action) {
  if (!action || typeof action !== "object") {
    return null;
  }
  if (action.kind === "silent") {
    return { itemId, kind: "silent", sourceText };
  }
  if (action.kind === "send_message") {
    return { itemId, kind: "action", sourceText, message: action.message };
  }
  return {
    itemId,
    kind: "invalid_action",
    sourceText,
    reason: action.reason || "invalid structured action",
  };
}

function buildDeliveryPreviewText(delivery) {
  if (!delivery || typeof delivery !== "object") {
    return "";
  }
  if (delivery.kind === "action") {
    return delivery.message || "";
  }
  if (delivery.kind === "plain") {
    return delivery.text || "";
  }
  return "";
}

function normalizeSystemActionName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractSystemActionJsonCandidate(text) {
  const normalized = normalizeLineEndings(String(text || "")).trim();
  if (!normalized || !normalized.endsWith("}")) {
    return "";
  }
  if (normalized.startsWith("{")) {
    return normalized;
  }
  for (let index = normalized.lastIndexOf("{"); index >= 0; index = normalized.lastIndexOf("{", index - 1)) {
    const candidate = normalized.slice(index).trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) {
      continue;
    }
    const parsed = tryParseJson(candidate);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      continue;
    }
    if ("action" in parsed || "cyberboss_action" in parsed) {
      return candidate;
    }
  }
  return "";
}

function tryRepairJsonAction(text) {
  const normalized = normalizeLineEndings(String(text || "")).trim();
  if (!normalized.startsWith("{") || !normalized.endsWith("}")) {
    return null;
  }
  const actionMatch = normalized.match(/"(?:action|cyberboss_action)"\s*:\s*"([^"]+)"/);
  if (!actionMatch) {
    return null;
  }
  const action = actionMatch[1].trim();
  if (normalizeSystemActionName(action) === "silent") {
    return { action: "silent", message: "" };
  }
  const msgKeyMatch = normalized.match(/"(?:message|text)"\s*:\s*"/);
  if (!msgKeyMatch) {
    return { action, message: "" };
  }
  const msgKeyEnd = normalized.indexOf(msgKeyMatch[0]) + msgKeyMatch[0].length;
  const closingBraceIdx = normalized.lastIndexOf("}");
  const closingQuoteIdx = normalized.lastIndexOf('"', closingBraceIdx - 1);
  if (closingQuoteIdx <= msgKeyEnd) {
    return null;
  }
  const rawMessage = normalized.slice(msgKeyEnd, closingQuoteIdx)
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\r/g, "\r")
    .replace(/\\\\/g, "\\")
    .replace(/\\"/g, '"');
  return { action, message: rawMessage };
}

function isSystemReplyContextFailure(error) {
  const message = String(error?.message || "");
  const ret = normalizeNumericErrorCode(error?.ret);
  const errcode = normalizeNumericErrorCode(error?.errcode);
  return ret === -2
    || errcode === -2
    || message.includes("sendMessage ret=-2")
    || message.includes("errcode=-2");
}

function isRetryableDeliveryFailure(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return error?.name === "AbortError"
    || message.includes("fetch failed")
    || message.includes("aborted")
    || message.includes("timed out")
    || message.includes("timeout")
    || message.includes("bad gateway")
    || message.includes("service unavailable")
    || message.includes("gateway timeout")
    || message.includes("too many requests")
    || /\b(?:429|500|502|503|504)\b/.test(message);
}

function normalizeNumericErrorCode(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

module.exports = {
  StreamDelivery,
  extractReplyDirectives,
  replaceNaturalLanguageEmDashes,
  splitReplyIntoBubbles,
  isRetryableDeliveryFailure,
};
