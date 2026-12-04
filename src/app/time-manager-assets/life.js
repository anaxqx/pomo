(function () {
  "use strict";

  const STATUS_LABELS = {
    needed: "待校准",
    in_progress: "校准中",
    ready: "已就绪",
    needs_calibration: "待校准",
    waiting_external_plan: "等待外部方案",
    active: "进行中",
    paused: "已暂停",
    completed: "已完成",
  };

  const KIND_LABELS = {
    learning: "学习",
    culture: "文化生活",
    book: "书",
    movie: "电影",
    series: "节目 / 剧集",
  };

  const el = (id) => document.getElementById(id);

  async function load() {
    try {
      const response = await fetch("/api/life", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "无法读取生活系统");
      render(data);
      el("syncState").textContent = data.updatedAt
        ? `更新于 ${formatDateTime(data.updatedAt)}`
        : "尚未写入";
    } catch (error) {
      el("syncState").textContent = "读取失败";
      el("projectGrid").replaceChildren(node("div", "error-card", error.message || String(error)));
    }
  }

  function render(data) {
    renderCalibration(data.calibration || {});
    renderProjects(Array.isArray(data.projects) ? data.projects : []);
    renderMedia(data.media || {});
  }

  function renderCalibration(calibration) {
    const status = calibration.status || "needed";
    const statusNode = el("calibrationStatus");
    statusNode.textContent = STATUS_LABELS[status] || status;
    statusNode.dataset.status = status;

    const facts = [];
    if (calibration.reminderStyle) facts.push(["提醒方式", calibration.reminderStyle]);
    if (calibration.quietHours) facts.push(["安静时间", calibration.quietHours]);
    if (calibration.accountabilityStyle) facts.push(["督促边界", calibration.accountabilityStyle]);
    if (calibration.proactiveAreas?.length) facts.push(["可以主动", calibration.proactiveAreas.join("、")]);
    if (calibration.doNotTrack?.length) facts.push(["不长期记录", calibration.doNotTrack.join("、")]);
    if (calibration.notes) facts.push(["当前说明", calibration.notes]);

    const grid = el("calibrationGrid");
    grid.replaceChildren(...facts.map(([label, value]) => factNode(label, value)));
    el("calibrationHint").hidden = status === "ready" && facts.length > 0;
  }

  function renderProjects(projects) {
    const grid = el("projectGrid");
    if (!projects.length) {
      grid.replaceChildren(node("div", "error-card", "还没有长期项目。先和助理完成一次生活系统校准。"));
      return;
    }
    grid.replaceChildren(...projects.map(projectCard));
  }

  function projectCard(project) {
    const card = node("article", "project-card");
    card.dataset.kind = project.kind || "";

    const head = node("div", "project-head");
    const titleWrap = node("div");
    titleWrap.append(
      node("div", "project-title", project.title || project.id),
      node("div", "project-kind", KIND_LABELS[project.kind] || project.kind || "长期项目"),
    );
    const status = node("span", "status-pill", STATUS_LABELS[project.status] || project.status || "");
    status.dataset.status = project.status || "";
    head.append(titleWrap, status);
    card.append(head);
    if (project.goal) card.append(node("p", "project-goal", project.goal));

    const details = node("div", "project-details");
    appendProjectDetail(details, "当前", project.currentFocus);
    appendProjectDetail(details, "下一步", project.nextAction);
    appendProjectDetail(details, "节奏", project.cadence);
    appendProjectDetail(details, "外部主系统", project.externalSystem);
    if (project.berryRole?.length) {
      const detail = node("div", "project-detail");
      detail.append(node("strong", "", "助理负责"));
      const list = node("ul", "role-list");
      for (const role of project.berryRole) list.append(node("li", "", role));
      detail.append(list);
      details.append(detail);
    }
    card.append(details);
    return card;
  }

  function appendProjectDetail(parent, label, value) {
    if (!value) return;
    const detail = node("div", "project-detail");
    detail.append(node("strong", "", label), node("span", "", value));
    parent.append(detail);
  }

  function renderMedia(media) {
    const limits = media.queueLimits || {};
    el("queueNote").textContent = `候选上限：书 ${limits.books || 3} · 影视 ${limits.movies || 5}`;
    renderMediaList("activeMedia", media.active, "目前没有正在进行的项目。");
    renderMediaList("queuedMedia", media.queued, "候选队列还是空的。");
    renderMediaList("completedMedia", media.recentCompleted, "完成后只记真正留下来的东西。", true);
  }

  function renderMediaList(targetId, items, emptyText, showReflection) {
    const target = el(targetId);
    if (!Array.isArray(items) || !items.length) {
      target.replaceChildren(node("div", "media-empty", emptyText));
      return;
    }
    target.replaceChildren(...items.map((item) => mediaCard(item, showReflection)));
  }

  function mediaCard(item, showReflection) {
    const card = node("article", "media-item");
    card.append(node("div", "media-title", item.title));
    const date = item.finishedAt || item.startedAt || "";
    card.append(node("div", "media-meta", `${KIND_LABELS[item.kind] || item.kind}${date ? ` · ${date}` : ""}`));
    if (showReflection) {
      const reflection = item.lastingImpression || item.changedView || item.nextInterest || "";
      if (reflection) card.append(node("div", "media-reflection", reflection));
    }
    return card;
  }

  function factNode(label, value) {
    const fact = node("div", "fact");
    fact.append(node("span", "fact-label", label), node("div", "fact-value", value));
    return fact;
  }

  function node(tag, className = "", text = "") {
    const result = document.createElement(tag);
    if (className) result.className = className;
    if (text) result.textContent = text;
    return result;
  }

  function formatDateTime(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "未知";
    return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  load();
}());
