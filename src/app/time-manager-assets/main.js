    const state = {
      tasks: [],
      projects: [],
      settings: null,
      active: null,
      actualEvents: [],
      selectedTaskId: "",
      lastFocusTaskId: "",
      fixedBlocks: [],
      planData: null,
      gridPlanData: null, // plan for the date the day grid is showing
      draggedTaskId: "",
      showHiddenTasks: false,
      editingTaskId: "",
      audioMuted: false,
      // A freshly opened page must stay quiet. The user can opt in with
      // "Resume audio" for this page session; no persisted setting or active
      // pomodoro is allowed to autoplay YouTube on load.
      audioUserPaused: true,
      audioVideoVisible: false,
      timelineAutoScrolled: false,
      notificationDialogEventId: "",
      seenNotificationIds: new Set(),
      habits: null,
      energy: null,
      notificationPolicy: null,
      expandedGoalIds: new Set(),
      habitSaveTimer: null,
      _preDriftPausedTaskId: null,
      gridDate: "",   // "" = today; YYYY-MM-DD for other days
      _trackDrag: null,          // active timeline drag (create/move/resize)
      _suppressTrackClick: false, // swallow the click that follows a drag
    };
    let audioEmbedUrl = "";
    let bossEvents = [];
    let _dataHash = "";
    let dayGridRequest = 0;
    const $ = (id) => document.getElementById(id);

    function todayDateString(date = new Date()) {
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, "0");
      const d = String(date.getDate()).padStart(2, "0");
      return y + "-" + m + "-" + d;
    }

    function minutesForMode(mode) {
      const settings = state.settings || {};
      if (mode === "pomo") return settings.pomodoroMinutes || 25;
      if (mode === "short_break") return settings.shortBreakMinutes || 5;
      if (mode === "long_break") return settings.longBreakMinutes || 15;
      return { meal: 30, admin: 15, drift: 0, stopwatch: 0 }[mode] || 0;
    }

    async function api(path, options = {}) {
      const response = await fetch(path, {
        ...options,
        headers: { "content-type": "application/json", ...(options.headers || {}) },
      });
      const data = await response.json();
      if (!response.ok || data.error) throw new Error(data.error || "Request failed.");
      return data;
    }

    async function safeApi(path, options = {}) {
      try { return await api(path, options); } catch { return null; }
    }

    async function refresh() {
      $("error").textContent = "";
      const dateStr = todayDateString();
      const [tasks, status, today, projects, settings, fixedBlocks, planData, goals, habits, energy, notificationPolicy, presence] = await Promise.all([
        api("/api/tasks?includeCompleted=true&includeHidden=" + (state.showHiddenTasks ? "true" : "false")),
        api("/api/status"),
        api("/api/today"),
        api("/api/projects"),
        api("/api/settings"),
        safeApi("/api/fixed-blocks?date=" + dateStr),
        safeApi("/api/plan?date=" + dateStr),
        safeApi("/api/goals"),
        safeApi("/api/habits?date=" + dateStr),
        safeApi("/api/energy-overview?days=14"),
        safeApi("/api/notification-policy"),
        safeApi("/api/presence-score"),
      ]);

      // Fingerprint: skip expensive DOM rebuilds when data is unchanged
      const newHash = JSON.stringify([
        tasks.tasks?.map((t) => t.id + "|" + (t.completedAt || "") + "|" + t.completedPomos + "|" + t.sortOrder + "|" + (t.hiddenAt || "") + "|" + (t.parentTaskId || "") + "|" + (t.updatedAt || "")).join(","),
        status.active?.id || "",
        status.active?.mode || "",
        (today.actual || []).map((e) => e.id + "|" + (e.endAt || "")).join(","),
        projects.projects?.map((p) => p.name).join(","),
        (fixedBlocks || []).map((b) => b.id).join(","),
        planData?.plan ?? null,
        habits?.items?.map((h) => h.key + ":" + h.value + ":" + (h.streak || 0)).join(",") + "|" + (habits?.notes || ""),
        (goals || []).map((g) => g.id + ":" + g.status + ":" + g.progress + ":" +
          (g.milestones || []).map((m) => m.id + "=" + m.completed).join("|")).join(","),
        energy?.latestEnergy?.id || "",
        energy?.recovery?.updatedAt || "",
        (presence?.today?.total ?? "") + "|" + (presence?.streak?.current ?? "") + "|" + (presence?.streak?.totalScore ?? ""),
        JSON.stringify(notificationPolicy || {}),
        settings.pomodoroMinutes + "|" + settings.shortBreakMinutes + "|" + settings.longBreakInterval,
      ]);
      const dataChanged = newHash !== _dataHash;
      _dataHash = newHash;

      state.tasks = tasks.tasks;
      state.active = status.active;
      if (state.active) {
        // Anchor the countdown to wall-clock time. The per-second tick and the
        // visibility handler recompute elapsed/remaining from these instead of a
        // naive -=1, so a throttled/backgrounded tab recovers the real time on
        // its next run rather than freezing where it was suspended.
        state.active._syncMs = Date.now();
        state.active._baseElapsed = state.active.elapsedSeconds || 0;
        state.active._baseRemaining = state.active.remainingSeconds;
      }
      if (status.active?.task?.id) {
        state.selectedTaskId = status.active.task.id;
        if (status.active.mode === "pomo" || status.active.mode === "stopwatch") {
          state.lastFocusTaskId = status.active.task.id;
        }
      } else if (!state.selectedTaskId && state.lastFocusTaskId) {
        state.selectedTaskId = state.lastFocusTaskId;
      }
      state.projects = projects.projects || [];
      state.settings = settings;
      state.fixedBlocks = fixedBlocks || [];
      state.planData = planData || null;
      state.actualEvents = today.actual || [];
      state.goals = Array.isArray(goals) ? goals : [];
      state.habits = habits || null;
      state.energy = energy || null;
      state.presence = presence || null;
      state.notificationPolicy = notificationPolicy || null;
      renderGoalsList();
      $("showHiddenTasks").checked = state.showHiddenTasks;

      if (dataChanged) {
        renderProjects();
        renderSettings();
        renderBlockTaskOptions();
        renderParentTaskOptions();
        renderTasks();
        renderHabits();
        renderGoals();
        renderEnergy();
        renderPresence();
        renderNotificationPolicy();
        $("todayLabel").textContent = today.date;
        renderHeaderStats(today.actual || []);
        // Day grid: delegate to refreshDayGrid() which handles date navigation
        await refreshDayGrid();
      } else if (state.gridDate) {
        const viewedDate = state.gridDate;
        const latest = await safeApi("/api/plan?date=" + viewedDate);
        if (viewedDate === state.gridDate && latest && JSON.stringify(latest) !== JSON.stringify(state.gridPlanData)) {
          await refreshDayGrid();
        }
      }
      renderTimer();
      syncAudio();
    }

    function renderProjects() {
      const select = $("projectSelect");
      const previous = select.value;
      select.innerHTML = "";
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "No project";
      select.append(none);
      for (const project of state.projects) {
        const option = document.createElement("option");
        option.value = project.name;
        option.textContent = project.name;
        select.append(option);
      }
      const add = document.createElement("option");
      add.value = "__new";
      add.textContent = "New project...";
      select.append(add);
      select.value = [...select.options].some((option) => option.value === previous) ? previous : "";
      $("projectName").hidden = select.value !== "__new";
    }

    function renderGoalsList() {
      const dl = $("goalRefList");
      if (!dl) return;
      dl.innerHTML = "";
      for (const g of (state.goals || [])) {
        const opt = document.createElement("option");
        opt.value = g.id || g.title;
        opt.label = g.title + (g.level ? " [" + g.level + "]" : "");
        dl.append(opt);
      }
    }

    function renderGoals() {
      const list = $("goalsList");
      if (!list) return;
      list.innerHTML = "";
      const visible = (state.goals || [])
        .filter((goal) => goal.status !== "archived")
        .sort((a, b) => Number(a.status === "completed") - Number(b.status === "completed"))
        .slice(0, 8);
      if (!visible.length) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.textContent = "No goals synced yet.";
        list.append(empty);
        return;
      }
      for (const goal of visible) {
        const row = document.createElement("div");
        row.className = "goal-row" + (goal.status === "completed" ? " completed" : "");
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "goal-check secondary";
        toggle.textContent = goal.status === "completed" ? "✓" : "";
        toggle.title = goal.status === "completed" ? "Mark active" : "Mark complete";
        toggle.onclick = async () => {
          await api("/api/goals/" + encodeURIComponent(goal.id) + "/complete", {
            method: "POST",
            body: JSON.stringify({ completed: goal.status !== "completed" }),
          });
          await refresh();
        };
        const body = document.createElement("details");
        body.className = "goal-details";
        body.open = state.expandedGoalIds.has(goal.id);
        body.ontoggle = () => {
          if (body.open) state.expandedGoalIds.add(goal.id);
          else state.expandedGoalIds.delete(goal.id);
        };
        const summary = document.createElement("summary");
        summary.className = "goal-summary";
        const title = document.createElement("div");
        title.className = "goal-title";
        title.textContent = goal.title;
        const meta = document.createElement("div");
        meta.className = "muted goal-meta";
        const milestones = Array.isArray(goal.milestones) ? goal.milestones : [];
        meta.textContent = goal.level + (goal.progress == null ? "" : " · " + Math.round(goal.progress * 100) + "%") +
          (milestones.length ? " · " + milestones.filter((item) => item.completed).length + "/" + milestones.length : "");
        summary.append(title, meta);
        body.append(summary);
        const milestoneList = document.createElement("div");
        milestoneList.className = "goal-milestones";
        for (const milestone of milestones) {
          milestoneList.append(renderMilestoneRow(goal, milestone));
        }
        milestoneList.append(renderMilestoneAdd(goal));
        body.append(milestoneList);
        row.append(toggle, body);
        list.append(row);
      }
    }

    function renderMilestoneRow(goal, milestone) {
      const row = document.createElement("div");
      row.className = "goal-milestone-row";
      const main = document.createElement("button");
      main.type = "button";
      main.className = "goal-milestone" + (milestone.completed ? " completed" : "");
      main.title = milestone.completed ? "Mark milestone active" : "Mark milestone complete";
      const mark = document.createElement("span");
      mark.className = "goal-milestone-check";
      mark.textContent = milestone.completed ? "✓" : "";
      const text = document.createElement("span");
      text.textContent = milestone.text;
      main.append(mark, text);
      main.onclick = async () => {
        state.expandedGoalIds.add(goal.id);
        await api("/api/goals/" + encodeURIComponent(goal.id) + "/milestones/" + encodeURIComponent(milestone.id) + "/complete", {
          method: "POST",
          body: JSON.stringify({ completed: !milestone.completed }),
        });
        await refresh();
      };
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "ghost ms-action";
      editBtn.textContent = "✎";
      editBtn.title = "Edit milestone (writes to markdown)";
      editBtn.onclick = () => {
        state.expandedGoalIds.add(goal.id);
        startMilestoneInput(row, milestone.text, async (value) => {
          await api("/api/goals/" + encodeURIComponent(goal.id) + "/milestones/" + encodeURIComponent(milestone.id), {
            method: "PATCH",
            body: JSON.stringify({ text: value }),
          });
        });
      };
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "ghost ms-action";
      delBtn.textContent = "×";
      delBtn.title = "Delete milestone (removes the markdown line)";
      delBtn.onclick = async () => {
        if (!confirm("Delete milestone \"" + milestone.text + "\"?")) return;
        state.expandedGoalIds.add(goal.id);
        await api("/api/goals/" + encodeURIComponent(goal.id) + "/milestones/" + encodeURIComponent(milestone.id), { method: "DELETE" });
        await refresh();
      };
      row.append(main, editBtn, delBtn);
      return row;
    }

    function renderMilestoneAdd(goal) {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "ghost milestone-add";
      addBtn.textContent = "+ milestone";
      addBtn.onclick = () => {
        state.expandedGoalIds.add(goal.id);
        startMilestoneInput(addBtn, "", async (value) => {
          await api("/api/goals/" + encodeURIComponent(goal.id) + "/milestones", {
            method: "POST",
            body: JSON.stringify({ text: value }),
          });
        });
      };
      return addBtn;
    }

    // Swap `target` for an inline input; Enter commits via `save`, Escape or
    // blur cancels back to the rendered state.
    function startMilestoneInput(target, initialValue, save) {
      const input = document.createElement("input");
      input.className = "ms-edit-input";
      input.value = initialValue;
      input.placeholder = "Milestone";
      target.replaceWith(input);
      input.focus();
      input.select();
      input.onblur = () => renderGoals();
      input.onkeydown = async (event) => {
        if (event.key === "Escape") { input.onblur = null; renderGoals(); return; }
        if (event.key !== "Enter") return;
        event.preventDefault();
        const value = input.value.trim();
        if (!value || value === initialValue) { input.onblur = null; renderGoals(); return; }
        input.onblur = null;
        input.disabled = true;
        try {
          await save(value);
          await refresh();
        } catch (error) {
          $("error").textContent = error.message;
          renderGoals();
        }
      };
    }

    function renderPresence() {
      const data = state.presence || null;
      const panel = $("presencePanel");
      if (!panel) return;
      const today = data?.today || null;
      const streak = data?.streak || null;

      $("presenceToday").textContent = today ? String(today.total) : "0";
      $("presenceStreakLine").textContent = streak
        ? "🔥 " + streak.current + "-day streak" + (streak.freezes ? " · ❄️ ×" + streak.freezes : "")
        : "";
      $("presenceLevel").textContent = streak?.level
        ? "Lv." + streak.level.level + " " + streak.level.title
        : "—";
      $("presenceLevelProgress").textContent = streak?.level
        ? (streak.level.nextThreshold
          ? streak.totalScore + " / " + streak.level.nextThreshold + " to next level"
          : streak.totalScore + " lifetime — max level")
        : "";

      const componentLabels = [
        ["morning", "Morning", 25],
        ["evening", "Wrap-up", 25],
        ["start", "Started", 30],
        ["sustain", "Kept going", 20],
      ];
      const chips = $("presenceComponents");
      chips.innerHTML = "";
      for (const [key, label, max] of componentLabels) {
        const value = today?.components?.[key] || 0;
        const chip = document.createElement("span");
        chip.className = "presence-chip" + (value >= max ? " full" : value > 0 ? " partial" : "");
        chip.textContent = (value >= max ? "✓ " : value > 0 ? "◐ " : "· ") + label;
        chip.title = value + "/" + max;
        chips.append(chip);
      }

      const dots = $("presenceDays");
      dots.innerHTML = "";
      for (const day of data?.recentDays || []) {
        const dot = document.createElement("span");
        dot.className = "presence-dot" + (day.goodDay ? " good" : day.total > 0 ? " partial" : "");
        dot.title = day.date + " · " + day.total;
        dots.append(dot);
      }
    }

    // Subjective energy is a *current-state* report: the recommender only
    // trusts it for ~6h (D18). The panel mirrors that — older check-ins are
    // history with a day label, not "current energy".
    const ENERGY_FRESH_HOURS = 6;

    function formatCheckinTime(recordedAt) {
      const at = new Date(recordedAt);
      const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
      const today = new Date();
      const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      if (at >= startOfToday) return time;
      if (at >= new Date(startOfToday.getTime() - 86400000)) return "Yd " + time;
      return at.toLocaleDateString([], { month: "numeric", day: "numeric" }) + " " + time;
    }

    function renderEnergy() {
      const latest = state.energy?.latestEnergy || null;
      const latestAgeHours = latest ? (Date.now() - Date.parse(latest.recordedAt)) / 3600000 : Infinity;
      const latestFresh = latestAgeHours <= ENERGY_FRESH_HOURS;
      const label = $("energyLatest");
      if (label) {
        label.textContent = !latest
          ? "Not checked in"
          : latestFresh
            ? latest.level.charAt(0).toUpperCase() + latest.level.slice(1) + " · " + formatCheckinTime(latest.recordedAt)
            : "Last: " + formatCheckinTime(latest.recordedAt) + " · check in?";
        label.classList.toggle("stale", Boolean(latest) && !latestFresh);
      }
      for (const button of document.querySelectorAll("#energyButtons [data-energy]")) {
        button.classList.toggle("active", latestFresh && latest?.level === button.dataset.energy);
      }

      // History is short-term context, not a permanent log (the 30-day story
      // lives in the stats page's Energy × focus panel) — show only the last
      // 12h and hide the row entirely when there's nothing recent.
      const history = $("energyHistory");
      history.innerHTML = "";
      const recentCutoff = Date.now() - 12 * 3600000;
      const recent = (state.energy?.recentEnergy || [])
        .filter((checkin) => Date.parse(checkin.recordedAt) >= recentCutoff)
        .slice(0, 5);
      history.style.display = recent.length ? "" : "none";
      for (const checkin of recent) {
        const item = document.createElement("span");
        item.className = "energy-history-item " + checkin.level;
        item.textContent = formatCheckinTime(checkin.recordedAt) + " " + (checkin.level === "medium" ? "Okay" : checkin.level.charAt(0).toUpperCase() + checkin.level.slice(1));
        history.append(item);
      }

      const recovery = state.energy?.recovery || null;
      const pacingLabels = {
        lower: "Protect capacity",
        moderate: "Moderate load",
        normal: "Normal load",
        unknown: "Recovery pending",
      };
      $("recoveryPacing").textContent = pacingLabels[recovery?.pacing] || "Recovery pending";
      $("recoveryDate").textContent = formatRecoveryDate(recovery);
      // Recovery is sleep/HRV/RHR only — steps are activity, not recovery,
      // and a same-day partial count reads as noise here.
      const metrics = [
        ["Sleep", formatSleepMinutes(recovery?.sleepMinutes)],
        ["HRV", formatMetric(recovery?.hrv, "ms")],
        ["RHR", formatMetric(recovery?.rhr, "bpm")],
      ];
      const metricGrid = $("recoveryMetrics");
      metricGrid.innerHTML = "";
      for (const [name, value] of metrics) {
        const metric = document.createElement("div");
        metric.className = "recovery-metric";
        const metricValue = document.createElement("strong");
        metricValue.textContent = value;
        const metricName = document.createElement("span");
        metricName.textContent = name;
        metric.append(metricValue, metricName);
        metricGrid.append(metric);
      }
      $("recoveryBaseline").textContent = recovery?.baselineReady
        ? "Personal baseline ready"
        : "Baseline " + (recovery?.sampleDays || 0) + "/5 days";
      $("peakFocusWindow").textContent = formatPeakWindow(state.energy?.peakHours || []);
    }

    function formatRecoveryDate(recovery) {
      if (!recovery || recovery.status === "missing") return "Google Health · waiting for data";
      const prefix = recovery.status === "current" ? "Today" : recovery.date || "Latest";
      const synced = recovery.updatedAt
        ? new Date(recovery.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
        : "";
      return prefix + (synced ? " · synced " + synced : "");
    }

    function formatSleepMinutes(value) {
      const minutes = Number(value);
      if (!Number.isFinite(minutes) || minutes <= 0) return "—";
      const hours = Math.floor(minutes / 60);
      const remainder = Math.round(minutes % 60);
      return hours + "h " + String(remainder).padStart(2, "0") + "m";
    }

    function formatMetric(value, unit) {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? Math.round(number) + " " + unit : "—";
    }

    function formatPeakWindow(hours) {
      const sorted = [...new Set(hours)].sort((a, b) => a - b);
      if (!sorted.length) return "Peak focus learning";
      const start = String(sorted[0]).padStart(2, "0") + ":00";
      const end = String(sorted[sorted.length - 1]).padStart(2, "0") + ":00";
      return "Peak focus " + start + "–" + end;
    }

    function renderNotificationPolicy() {
      const policy = state.notificationPolicy;
      const summary = $("notificationPolicySummary");
      if (!policy) {
        summary.textContent = "";
        summary.title = "";
        return;
      }
      summary.textContent = policy.idleFirstMinutes + "m first · "
        + policy.minimumMessageIntervalMinutes + "m apart · "
        + policy.maximumUnansweredMessages + " max";
      const quiet = policy.quietHoursStart && policy.quietHoursEnd
        ? " · quiet " + policy.quietHoursStart + "–" + policy.quietHoursEnd
        : "";
      // Fine print lives in the tooltip; the panel itself only shows when
      // there are actionable events (see renderBossEvents).
      summary.title = "Random check-ins "
        + policy.randomCheckinMinMinutes + "–" + policy.randomCheckinMaxMinutes + "m"
        + quiet;
    }

    function renderParentTaskOptions() {
      const select = $("taskParent");
      if (!select) return;
      const previous = select.value;
      select.innerHTML = "";
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "No parent";
      select.append(none);
      for (const task of state.tasks.filter((item) => !item.completedAt && item.id !== state.editingTaskId)) {
        const option = document.createElement("option");
        option.value = task.id;
        option.textContent = task.title;
        select.append(option);
      }
      select.value = [...select.options].some((option) => option.value === previous) ? previous : "";
    }

    function renderHabits() {
      const list = $("habitsList");
      const notes = $("habitNotes");
      if (!list || !notes) return;
      const data = state.habits;
      list.innerHTML = "";
      if (!data || !Array.isArray(data.items) || !data.items.length) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.textContent = "No habits file found.";
        list.append(empty);
        notes.value = "";
        notes.disabled = true;
        return;
      }
      notes.disabled = false;
      notes.value = data.notes || "";
      for (const habit of data.items) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "habit-toggle " + habitClass(habit.value);
        button.dataset.key = habit.key;
        button.innerHTML = "<span class='habit-mark'></span><span class='habit-name'></span><span class='habit-streak'></span>";
        button.querySelector(".habit-mark").textContent = habitMark(habit.value);
        button.querySelector(".habit-name").textContent = habit.label || habit.key;
        button.querySelector(".habit-streak").textContent = habit.streak >= 1 ? "🔥 " + habit.streak : "";
        button.title = (habit.purpose || habit.label || habit.key)
          + (habit.streak >= 1 ? " · " + habit.streak + "-day streak" : "");
        button.onclick = () => {
          // Look the habit up in the CURRENT state at click time: background
          // polls replace state.habits without re-rendering when values are
          // unchanged, so the closure-captured item may be a stale copy that
          // saveHabits no longer reads (toggles were silently lost).
          const items = state.habits && Array.isArray(state.habits.items) ? state.habits.items : [];
          const current = items.find((item) => item.key === habit.key) || habit;
          current.value = nextHabitValue(current.value);
          button.className = "habit-toggle " + habitClass(current.value);
          button.querySelector(".habit-mark").textContent = habitMark(current.value);
          saveHabitsSoon();
        };
        list.append(button);
      }
    }

    function habitClass(value) {
      if (value === "✓") return "done";
      if (value === "✗") return "missed";
      return "unknown";
    }

    function habitMark(value) {
      if (value === "✓") return "✓";
      if (value === "✗") return "×";
      return "—";
    }

    function nextHabitValue(value) {
      if (value === "✓") return "✗";
      if (value === "✗") return "—";
      return "✓";
    }

    function saveHabitsSoon() {
      if (state.habitSaveTimer) clearTimeout(state.habitSaveTimer);
      state.habitSaveTimer = setTimeout(saveHabits, 250);
    }

    async function saveHabits() {
      if (!state.habits || !Array.isArray(state.habits.items)) return;
      const values = {};
      for (const habit of state.habits.items) {
        values[habit.key] = habit.value || "—";
      }
      const notes = $("habitNotes")?.value || "";
      state.habits.notes = notes;
      state.habits = await api("/api/habits?date=" + encodeURIComponent(state.habits.date || todayDateString()), {
        method: "PATCH",
        body: JSON.stringify({ values, notes }),
      });
      renderHabits();
    }

    function renderBlockTaskOptions() {
      const select = $("blockTaskSelect");
      if (!select) return;
      const previous = select.value;
      select.innerHTML = "";
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "No task";
      select.append(none);
      for (const task of state.tasks.filter((item) => !item.completedAt && !item.hiddenAt && isExecutableTask(item))) {
        const option = document.createElement("option");
        option.value = task.id;
        option.textContent = task.project?.name ? task.title + " — " + task.project.name : task.title;
        select.append(option);
      }
      select.value = [...select.options].some((option) => option.value === previous) ? previous : "";
    }

    function openTaskDialog(task = null) {
      state.editingTaskId = task?.id || "";
      renderParentTaskOptions();
      $("taskDialogTitle").textContent = task ? "Edit Task" : "Add Task";
      $("taskSubmitBtn").textContent = task ? "Save Task" : "Add Task";
      $("taskTitle").value = task?.title || "";
      $("estimateUnit").value = task?.estimateUnit || "pomo";
      $("estimateValue").value = task
        ? (task.estimateUnit === "minute" ? task.estimatedMinutes : task.estimatedPomos)
        : 1;
      $("estimateValue").disabled = Boolean(task?.childCount);
      $("estimateUnit").disabled = Boolean(task?.childCount);
      const projectName = task?.project?.name || "";
      if (projectName && [...$("projectSelect").options].some((option) => option.value === projectName)) {
        $("projectSelect").value = projectName;
        $("projectName").hidden = true;
        $("projectName").value = "";
      } else if (projectName) {
        $("projectSelect").value = "__new";
        $("projectName").hidden = false;
        $("projectName").value = projectName;
      } else {
        $("projectSelect").value = "";
        $("projectName").hidden = true;
        $("projectName").value = "";
      }
      const deadlineIso = task?.deadline || "";
      $("taskDeadline").value = deadlineIso ? toLocalDatetimeInput(deadlineIso) : "";
      $("taskPriority").value = String(task?.priority ?? 1);
      $("taskEnergy").value = task?.energyLevel || task?.energy_level || "medium";
      $("taskGoalRef").value = task?.goalRef || task?.goal_ref || "";
      $("taskParent").value = task?.parentTaskId || task?.parent_task_id || "";
      $("taskNotes").value = task?.notes || "";
      $("taskDeferUntil").value = task?.deferUntil || task?.defer_until || "";
      $("taskDialog").showModal();
    }

    function toLocalDatetimeInput(iso) {
      const d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return "";
      const pad = (n) => String(n).padStart(2, "0");
      return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate())
        + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
    }

    function renderSettings() {
      const settings = state.settings || {};
      $("settingPomodoro").value = settings.pomodoroMinutes || 25;
      $("settingShortBreak").value = settings.shortBreakMinutes || 5;
      $("settingLongBreak").value = settings.longBreakMinutes || 15;
      $("settingLongInterval").value = settings.longBreakInterval || 4;
      $("settingAlarmRepeat").value = settings.alarmRepeat || 3;
      $("settingFocusVolume").value = settings.focusVolume ?? 100;
      $("settingAutoBreaks").checked = Boolean(settings.autoStartBreaks);
      $("settingAutoPomos").checked = Boolean(settings.autoStartPomodoros);
      $("settingAutoCheck").checked = Boolean(settings.autoCheckTasks);
      $("settingCheckBottom").checked = Boolean(settings.checkToBottom);
      $("settingWhiteNoiseUrl").value = settings.whiteNoiseUrl || "";
    }

    function renderHeaderStats(actualEvents) {
      const pomos = actualEvents.filter((e) => e.endAt && e.mode === "pomo").length;
      const minutes = Math.round(actualEvents.filter((e) => e.mode === "pomo").reduce((t, e) => t + (e.actualSeconds || 0), 0) / 60);
      const stats = $("headerStats");
      stats.innerHTML = "today: <strong></strong> focus · <strong></strong> pomos";
      stats.querySelectorAll("strong")[0].textContent = minutes + "m";
      stats.querySelectorAll("strong")[1].textContent = String(pomos);
    }

    function isTaskParked(task) {
      if (!task.deferUntil && !task.defer_until) return false;
      const defer = task.deferUntil || task.defer_until;
      return defer > todayDateString();
    }

    function isExecutableTask(task) {
      return !task.childCount;
    }

    function isTaskCompletedToday(task) {
      return isTaskCompletedOnDate(task, todayDateString());
    }

    function isTaskCompletedOnDate(task, dateString) {
      if (!task.completedAt) return false;
      const completedDate = new Date(task.completedAt);
      if (Number.isNaN(completedDate.getTime())) return false;
      return todayDateString(completedDate) === dateString;
    }

    function isTaskInCurrentWorkScope(task) {
      return !task.completedAt || isTaskCompletedToday(task);
    }

    function shouldShowTaskInList(task) {
      if (!task.completedAt) return true;
      return isTaskCompletedToday(task);
    }

    function renderTasks() {
      if ($("taskDialog").open) return;
      const list = $("taskList");
      list.innerHTML = "";
      renderTaskEstimate();
      const activeTasks = orderTaskTree(state.tasks.filter((t) => !isTaskParked(t) && shouldShowTaskInList(t)));
      const parkedTasks = state.tasks.filter((t) => isTaskParked(t) && !t.completedAt && !t.hiddenAt);
      if (!activeTasks.length && !parkedTasks.length) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.textContent = "No active tasks.";
        list.append(empty);
      }
      for (const task of activeTasks) {
        const node = document.createElement("div");
        const isSelected = state.selectedTaskId === task.id;
        const isRunning = state.active?.task?.id === task.id;
        node.className = "task" + (task.parentTaskId ? " subtask" : "") + (task.completedAt ? " done" : "") + (task.hiddenAt ? " hidden-task" : "") + (isSelected ? " selected" : "") + (isRunning ? " running" : "");
        node.draggable = true;
        node.dataset.taskId = task.id;
        const projectColor = task.project?.color || "#0f766e";
        node.style.borderLeftColor = projectColor;
        node.innerHTML = "<button class='check' title='Done'>✓</button><div class='task-main'><div class='task-head'><div class='task-title'></div><span class='task-status'></span></div><div class='project-chip'><span class='dot'></span><span></span></div><div class='progress'><div></div><div></div><div class='bar'><div class='fill'></div></div><div></div></div></div><div class='task-menu'></div>";
        const check = node.querySelector(".check");
        check.className = "check" + (task.completedAt ? " done" : "");
        check.onclick = async (event) => { event.stopPropagation(); await api("/api/tasks/" + encodeURIComponent(task.id) + "/complete", { method: "POST", body: JSON.stringify({ completed: !task.completedAt }) }); await refresh(); };
        node.onclick = () => {
          if (isExecutableTask(task)) {
            state.selectedTaskId = task.id;
            state.lastFocusTaskId = task.id;
          }
          renderTasks(); renderTimer();
        };
        node.querySelector(".task-title").textContent = task.title;
        node.querySelector(".task-title").title = task.title;
        const status = node.querySelector(".task-status");
        status.textContent = isRunning ? "Running" : (isSelected ? "Selected" : "");
        status.classList.toggle("running", isRunning);
        status.hidden = !status.textContent;
        node.querySelector(".dot").style.background = projectColor;
        const childProgress = task.childCount
          ? " · " + task.completedChildCount + "/" + task.childCount + " steps"
          : "";
        node.querySelector(".project-chip span:last-child").textContent = (task.project?.name || "No project") + childProgress;
        const progress = node.querySelector(".progress");
        const targetText = task.estimateUnit === "minute"
          ? task.completedMinutes + " / " + task.estimatedMinutes + " min"
          : task.completedPomos + " / " + task.estimatedPomos + " pomos";
        const minutesText = task.completedMinutes + " min logged";
        const percent = task.estimateUnit === "minute"
          ? percentDone(task.completedMinutes, task.estimatedMinutes)
          : percentDone(task.completedPomos, task.estimatedPomos);
        progress.children[0].textContent = targetText;
        progress.children[1].textContent = percent + "%";
        progress.children[2].querySelector(".fill").style.width = percent + "%";
        progress.children[3].textContent = minutesText;
        progress.children[2].querySelector(".fill").style.background = projectColor;
        const actions = node.querySelector(".task-menu");
        // Selecting = clicking the card; the old "Use" button duplicated that.
        const edit = document.createElement("button");
        edit.className = "ghost";
        edit.textContent = "Edit";
        edit.onclick = (event) => { event.stopPropagation(); openTaskDialog(task); };
        const hide = document.createElement("button");
        hide.className = "ghost";
        hide.textContent = task.hiddenAt ? "Restore" : "Hide";
        hide.onclick = async (event) => { event.stopPropagation(); await api("/api/tasks/" + encodeURIComponent(task.id) + "/hide", { method: "POST", body: JSON.stringify({ hidden: !task.hiddenAt }) }); await refresh(); };
        const abandon = document.createElement("button");
        abandon.className = "ghost";
        abandon.textContent = "Abandon";
        abandon.onclick = async (event) => { event.stopPropagation(); await api("/api/tasks/" + encodeURIComponent(task.id) + "/abandon", { method: "POST" }); await refresh(); };
        const remove = document.createElement("button");
        remove.className = "danger";
        remove.textContent = "Delete";
        remove.onclick = async (event) => { event.stopPropagation(); await api("/api/tasks/" + encodeURIComponent(task.id), { method: "DELETE" }); await refresh(); };
        actions.append(edit, hide);
        if (!task.completedAt) actions.append(abandon);
        actions.append(remove);
        node.addEventListener("dragstart", (event) => {
          state.draggedTaskId = task.id;
          node.classList.add("dragging");
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", task.id);
        });
        node.addEventListener("dragend", () => {
          state.draggedTaskId = "";
          node.classList.remove("dragging");
        });
        node.addEventListener("dragover", (event) => {
          if (state.draggedTaskId && state.draggedTaskId !== task.id) {
            event.preventDefault();
          }
        });
        node.addEventListener("drop", async (event) => {
          event.preventDefault();
          const draggedId = event.dataTransfer.getData("text/plain") || state.draggedTaskId;
          await reorderTasks(draggedId, task.id);
        });
        list.append(node);
      }

      // Parked tasks section
      if (parkedTasks.length > 0) {
        const header = document.createElement("div");
        header.className = "parked-section-header";
        header.textContent = "Parked (" + parkedTasks.length + ")";
        list.append(header);
        for (const task of parkedTasks) {
          const node = document.createElement("div");
          node.className = "task parked";
          node.dataset.taskId = task.id;
          const projectColor = task.project?.color || "#94a3b8";
          node.style.borderLeftColor = "#94a3b8";
          const defer = task.deferUntil || task.defer_until;
          node.innerHTML = "<button class='check' title='Done'>✓</button><div class='task-main'><div class='task-head'><div class='task-title'></div></div><div class='project-chip'><span class='dot'></span><span></span></div></div><div class='task-menu'></div>";
          node.querySelector(".task-title").textContent = task.title;
          node.querySelector(".dot").style.background = projectColor;
          node.querySelector(".project-chip span:last-child").textContent = (task.project?.name || "No project") + " · parked until " + defer;
          node.querySelector(".check").onclick = async (ev) => { ev.stopPropagation(); await api("/api/tasks/" + encodeURIComponent(task.id) + "/complete", { method: "POST", body: JSON.stringify({ completed: true }) }); await refresh(); };
          const editBtn = document.createElement("button");
          editBtn.className = "ghost";
          editBtn.textContent = "Edit";
          editBtn.onclick = (ev) => { ev.stopPropagation(); openTaskDialog(task); };
          const unpark = document.createElement("button");
          unpark.className = "ghost";
          unpark.textContent = "Unpark";
          unpark.onclick = async (ev) => { ev.stopPropagation(); await api("/api/tasks/" + encodeURIComponent(task.id), { method: "PATCH", body: JSON.stringify({ defer_until: null }) }); await refresh(); };
          node.querySelector(".task-menu").append(editBtn, unpark);
          list.append(node);
        }
      }
    }

    function orderTaskTree(tasks) {
      const list = Array.isArray(tasks) ? tasks : [];
      const byId = new Map(list.map((task) => [task.id, task]));
      const children = new Map();
      for (const task of list) {
        const parentId = task.parentTaskId || task.parent_task_id || "";
        if (!parentId || !byId.has(parentId)) continue;
        const bucket = children.get(parentId) || [];
        bucket.push(task);
        children.set(parentId, bucket);
      }
      const result = [];
      const added = new Set();
      const append = (task) => {
        if (!task || added.has(task.id)) return;
        added.add(task.id);
        result.push(task);
        for (const child of children.get(task.id) || []) append(child);
      };
      for (const task of list) {
        const parentId = task.parentTaskId || task.parent_task_id || "";
        if (!parentId || !byId.has(parentId)) append(task);
      }
      for (const task of list) append(task);
      return result;
    }

    async function reorderTasks(draggedId, targetId) {
      if (!draggedId || !targetId || draggedId === targetId) return;
      const tasks = [...state.tasks];
      const fromIndex = tasks.findIndex((task) => task.id === draggedId);
      const toIndex = tasks.findIndex((task) => task.id === targetId);
      if (fromIndex < 0 || toIndex < 0) return;
      const [moved] = tasks.splice(fromIndex, 1);
      tasks.splice(toIndex, 0, moved);
      state.tasks = tasks;
      renderTasks();
      await Promise.all(tasks.map((task, index) => {
        return api("/api/tasks/" + encodeURIComponent(task.id), {
          method: "PATCH",
          body: JSON.stringify({ sortOrder: index }),
        });
      }));
      await refresh();
    }

    function renderTaskEstimate() {
      const visible = state.tasks.filter((task) => !task.hiddenAt && !isTaskParked(task) && isTaskInCurrentWorkScope(task));
      const totalPomos = visible.filter(isExecutableTask).reduce((sum, task) => sum + Math.max(0, task.estimatedPomos || 0), 0);
      const completedPomos = visible.filter(isExecutableTask).reduce((sum, task) => sum + Math.max(0, task.completedPomos || 0), 0);
      const plan = buildEstimateEvents();
      const last = plan[plan.length - 1];
      const anchorMs = Date.now();
      const finishMs = last ? Date.parse(last.endAt) : anchorMs;
      const remainingMinutes = Math.max(0, Math.round((finishMs - Date.now()) / 60000));
      $("pomoEstimate").textContent = completedPomos + " / " + totalPomos;
      if (!remainingMinutes) {
        $("finishEstimate").textContent = "done";
        $("durationEstimate").textContent = "";
        return;
      }
      $("finishEstimate").textContent = formatTime(finishMs);
      $("durationEstimate").textContent = "(" + formatDurationMinutes(remainingMinutes) + ")";
    }

    function buildPlanEvents({ startAt, plannedCoverageByTask }) {
      const events = [];
      let cursor = new Date(startAt);
      let pomoCount = state.tasks
        .filter((task) => isExecutableTask(task) && !task.hiddenAt && !isTaskParked(task) && isTaskInCurrentWorkScope(task))
        .reduce((sum, task) => sum + Math.max(0, task.completedPomos || 0), 0);
      const settings = state.settings || {};
      for (const task of state.tasks) {
        if (!isExecutableTask(task) || task.completedAt || task.hiddenAt || isTaskParked(task)) continue;
        const coveredMinutes = Math.max(0, plannedCoverageByTask.get(task.id) || 0);
        const pomoDuration = Math.max(1, minutesForMode("pomo"));
        const maxRemaining = task.estimateUnit === "minute"
          ? Math.ceil(Math.max(0, (task.estimatedMinutes || 0) - (task.completedMinutes || 0)) / pomoDuration)
          : Math.max(0, (task.estimatedPomos || 0) - (task.completedPomos || 0));
        const coveredPomos = Math.min(maxRemaining, Math.ceil(coveredMinutes / pomoDuration));
        const remainingPomos = maxRemaining - coveredPomos;
        for (let index = 0; index < remainingPomos; index += 1) {
          const start = cursor;
          const end = addMinutes(start, minutesForMode("pomo"));
          events.push({ mode: "pomo", startAt: start.toISOString(), endAt: end.toISOString(), task });
          cursor = end;
          pomoCount += 1;
          const isLong = pomoCount % (settings.longBreakInterval || 4) === 0;
          const breakMode = isLong ? "long_break" : "short_break";
          const breakEnd = addMinutes(cursor, minutesForMode(breakMode));
          events.push({ mode: breakMode, startAt: cursor.toISOString(), endAt: breakEnd.toISOString(), task: null });
          cursor = breakEnd;
        }
      }
      return events;
    }

    // Forward-only pomofocus estimate. Schedules each incomplete (not parked) task's
    // REMAINING pomos sequentially from max(now, last session end, running-pomo end).
    // Credits the in-progress pomo so it isn't double-counted. Used by BOTH the estimate
    // lane (the upcoming blocks you can drag to reorder) and renderTaskEstimate's "finish
    // at" ETA. Completed work and the frozen past live in the Actual lane, not here.
    function buildEstimateEvents() {
      let anchor = Date.now();
      for (const event of state.actualEvents || []) {
        if (event.endAt) {
          anchor = Math.max(anchor, Date.parse(event.endAt) || 0);
        }
      }
      const coverage = new Map();
      const activeTaskId = state.active?.taskId || state.active?.task?.id || "";
      if (state.active?.remainingSeconds > 0) {
        anchor = Math.max(anchor, Date.now() + state.active.remainingSeconds * 1000);
        if (activeTaskId && (state.active.mode === "pomo" || state.active.mode === "stopwatch")) {
          coverage.set(activeTaskId, minutesForMode("pomo"));
        }
      }
      return buildPlanEvents({
        startAt: new Date(anchor),
        plannedCoverageByTask: coverage,
      });
    }

    function mergeEstimatedEventsForTimeline(events) {
      const merged = [];
      let index = 0;
      while (index < events.length) {
        const event = events[index];
        if (event.mode !== "pomo" || !event.task?.id) {
          merged.push(event);
          index += 1;
          continue;
        }
        let endAt = event.endAt;
        let pomos = 1;
        let focusMinutes = diffMinutes(event.startAt, event.endAt);
        let cursor = index + 1;
        while (cursor < events.length) {
          const maybeBreak = events[cursor];
          const maybeNextPomo = events[cursor + 1];
          if (
            maybeBreak &&
            (maybeBreak.mode === "short_break" || maybeBreak.mode === "long_break") &&
            maybeNextPomo?.mode === "pomo" &&
            maybeNextPomo.task?.id === event.task.id
          ) {
            endAt = maybeNextPomo.endAt;
            pomos += 1;
            focusMinutes += diffMinutes(maybeNextPomo.startAt, maybeNextPomo.endAt);
            cursor += 2;
            continue;
          }
          break;
        }
        merged.push({
          ...event,
          mode: "estimate_task",
          endAt,
          estimatedPomos: pomos,
          focusMinutes,
        });
        index = cursor;
      }
      return merged;
    }

    function estimateDetail(event) {
      const parts = [];
      if (event.task?.project?.name) parts.push("Project: " + event.task.project.name);
      if (event.estimatedPomos) parts.push(event.estimatedPomos + " pomos, " + (event.focusMinutes || 0) + "m focus");
      if (event.estimatedPomos > 1) parts.push("Merged estimate includes breaks between pomos");
      if (!parts.length) parts.push("Estimated from remaining open tasks");
      return parts.join("\n");
    }

    function diffMinutes(startAt, endAt) {
      return Math.max(0, Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60000));
    }

    const MODE_LABELS = { pomo: "Pomo", short_break: "Short Break", long_break: "Long Break", stopwatch: "Stopwatch", drift: "Drift", admin: "Admin", meal: "Meal" };

    function renderTimer() {
      const active = state.active;
      const paused = Boolean(active && active.pausedAt);
      // Transport shows only the buttons that apply right now (§6.3):
      // idle → Start; running → Pause + Stop; paused → Resume + Stop.
      $("stopBtn").disabled = !active;
      $("startBtn").disabled = !!active;
      $("pauseBtn").disabled = !active || paused;
      $("resumeBtn").disabled = !active || !paused;
      $("startBtn").hidden = !!active;
      $("stopBtn").hidden = !active;
      $("pauseBtn").hidden = !active || paused;
      $("resumeBtn").hidden = !active || !paused;
      const timerPanel = $("timerPanel");
      if (!active) {
        $("activeLabel").textContent = "Idle";
        $("clock").textContent = "00:00";
        timerPanel.classList.remove("timer--drift-warning");
        return;
      }
      const modeLabel = MODE_LABELS[active.mode] || active.mode;
      const name = active.task ? active.task.title : modeLabel;
      $("activeLabel").textContent = (active.pausedAt ? "Paused — " : "") + modeLabel + " — " + name;
      $("clock").textContent = formatSeconds(active.remainingSeconds === null ? active.elapsedSeconds : active.remainingSeconds);
      // Drift soft cap: warn at 15 min
      const isDriftWarning = active.mode === "drift" && !active.pausedAt && (active.elapsedSeconds || 0) > 15 * 60;
      timerPanel.classList.toggle("timer--drift-warning", isDriftWarning);
    }

    function renderTodaySummary(events) {
      const pomos = events.filter((event) => event.endAt && event.mode === "pomo").length;
      const minutes = Math.round(events.reduce((total, event) => total + (event.actualSeconds || 0), 0) / 60);
      $("todaySummary").textContent = pomos + " pomos completed · " + minutes + " min logged";
    }

    // --- Timeline drag machinery (hover / create / move / resize) ---------
    // The 24h track is 1440px tall, so 1px = 1 minute; everything snaps to 5.

    function trackMinuteFromEvent(track, event) {
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      return Math.round((ratio * 24 * 60) / 5) * 5;
    }

    function showTrackHover(track, minute, label) {
      if (!track._hoverLine) return;
      const top = (minute / (24 * 60)) * 100 + "%";
      track._hoverLine.style.top = top;
      track._hoverChip.style.top = top;
      track._hoverChip.textContent = label || minuteToTime(minute);
      track._hoverLine.hidden = false;
      track._hoverChip.hidden = false;
    }

    function beginBlockDrag(event, node, { start, end, commit }) {
      if (event.button !== 0) return;
      if (event.target.closest(".block-del")) return;
      const isResize = Boolean(event.target.closest(".block-resize"));
      event.preventDefault();
      event.stopPropagation();
      state._trackDrag = {
        type: isResize ? "resize" : "move",
        track: node.closest(".day-track"),
        node,
        grabMinute: trackMinuteFromEvent(node.closest(".day-track"), event),
        origStart: start,
        origEnd: end,
        pendingStart: start,
        pendingEnd: end,
        commit,
        moved: false,
      };
      node.classList.add("moving");
    }

    function addResizeHandle(node) {
      const handle = document.createElement("div");
      handle.className = "block-resize";
      handle.title = "Drag to change duration";
      node.append(handle);
    }

    function onTrackDragMove(event) {
      const drag = state._trackDrag;
      if (!drag) return;
      const minute = trackMinuteFromEvent(drag.track, event);
      if (drag.type === "create") {
        drag.currentMinute = minute;
        if (minute !== drag.startMinute) drag.moved = true;
        if (!drag.moved) return;
        if (!drag.ghost) {
          drag.ghost = document.createElement("div");
          drag.ghost.className = "drag-ghost";
          drag.track.append(drag.ghost);
        }
        const lo = Math.min(drag.startMinute, drag.currentMinute);
        const hi = Math.max(lo + 5, Math.max(drag.startMinute, drag.currentMinute));
        drag.ghost.style.top = (lo / 1440) * 100 + "%";
        drag.ghost.style.height = ((hi - lo) / 1440) * 100 + "%";
        drag.ghost.textContent = minuteToTime(lo) + " – " + minuteToTime(hi);
        showTrackHover(drag.track, minute);
        return;
      }
      const delta = minute - drag.grabMinute;
      if (Math.abs(delta) >= 5) drag.moved = true;
      if (!drag.moved) return;
      const duration = drag.origEnd - drag.origStart;
      if (drag.type === "move") {
        let nextStart = Math.round((drag.origStart + delta) / 5) * 5;
        nextStart = Math.max(0, Math.min(1440 - duration, nextStart));
        drag.pendingStart = nextStart;
        drag.pendingEnd = nextStart + duration;
        drag.node.style.top = (nextStart / 1440) * 100 + "%";
      } else {
        let nextEnd = Math.round((drag.origEnd + delta) / 5) * 5;
        nextEnd = Math.max(drag.origStart + 10, Math.min(1440, nextEnd));
        drag.pendingEnd = nextEnd;
        drag.node.style.setProperty("--block-height", ((nextEnd - drag.pendingStart) / 1440) * 100 + "%");
      }
      const label = minuteToTime(drag.pendingStart) + " – " + minuteToTime(drag.pendingEnd)
        + " · " + (drag.pendingEnd - drag.pendingStart) + "m";
      const span = drag.node.querySelector("span");
      if (span) span.textContent = label;
      showTrackHover(drag.track, drag.type === "move" ? drag.pendingStart : drag.pendingEnd, label);
    }

    async function onTrackDragEnd() {
      const drag = state._trackDrag;
      if (!drag) return;
      state._trackDrag = null;
      if (drag.type === "create") {
        if (drag.ghost) drag.ghost.remove();
        if (!drag.moved) return; // plain click — the click handler opens the dialog
        state._suppressTrackClick = true;
        const lo = Math.min(drag.startMinute, drag.currentMinute);
        const hi = Math.max(drag.startMinute, drag.currentMinute);
        openBlockDialog(lo);
        $("blockDuration").value = Math.max(10, hi - lo);
        return;
      }
      drag.node.classList.remove("moving");
      if (!drag.moved) return;
      try {
        await drag.commit(drag.pendingStart, drag.pendingEnd);
      } catch (error) {
        $("error").textContent = error.message;
      }
      await refreshDayGrid();
    }

    function cancelTrackDrag() {
      const drag = state._trackDrag;
      if (!drag) return;
      state._trackDrag = null;
      if (drag.ghost) drag.ghost.remove();
      if (drag.node) drag.node.classList.remove("moving");
      if (drag.type !== "create") refreshDayGrid();
    }

    document.addEventListener("mousemove", onTrackDragMove);
    document.addEventListener("mouseup", onTrackDragEnd);

    function renderDayGrid(fixedBlocks, planData, actualEvents) {
      // Never rebuild the track mid-drag — the drag holds references into it.
      if (state._trackDrag) return;
      const container = $("dayGrid");
      // Build the new track first — don't touch the viewport yet
      const track = document.createElement("div");
      track.className = "day-track";
      let renderedBlocks = 0;
      track.addEventListener("click", (event) => {
        if (state._suppressTrackClick) { state._suppressTrackClick = false; return; }
        if (event.target.closest(".time-block")) return;
        openBlockDialog(Math.min(23 * 60 + 55, trackMinuteFromEvent(track, event)));
      });
      // Google-Calendar-style interactions: hover time indicator + drag an
      // empty range to create a block (mouse only; touch keeps tap-to-add).
      const hoverLine = document.createElement("div");
      hoverLine.className = "hover-line";
      hoverLine.hidden = true;
      const hoverChip = document.createElement("div");
      hoverChip.className = "hover-chip";
      hoverChip.hidden = true;
      track.append(hoverLine, hoverChip);
      track._hoverLine = hoverLine;
      track._hoverChip = hoverChip;
      track.addEventListener("mousemove", (event) => {
        if (state._trackDrag) return;
        showTrackHover(track, trackMinuteFromEvent(track, event));
      });
      track.addEventListener("mouseleave", () => {
        hoverLine.hidden = true;
        hoverChip.hidden = true;
      });
      track.addEventListener("mousedown", (event) => {
        if (event.button !== 0) return;
        if (event.target.closest(".time-block") || event.target.closest("button")) return;
        event.preventDefault();
        const minute = trackMinuteFromEvent(track, event);
        state._trackDrag = { type: "create", track, startMinute: minute, currentMinute: minute, moved: false, ghost: null };
      });

      // Hour lines and labels
      for (let hour = 0; hour <= 24; hour += 3) {
        const top = (hour / 24) * 100;
        const line = document.createElement("div");
        line.className = "hour-line";
        line.style.top = top + "%";
        const label = document.createElement("div");
        label.className = "hour-label";
        label.style.top = top + "%";
        label.textContent = String(hour).padStart(2, "0") + ":00";
        track.append(line, label);
      }

      // Layer 1: fixed blocks (background, muted gray)
      const fixedArr = Array.isArray(fixedBlocks) ? fixedBlocks : [];
      for (const block of fixedArr) {
        if (!block.startAt && !block.start_at) continue;
        const startAt = block.startAt || block.start_at;
        const endAt = block.endAt || block.end_at;
        const node = document.createElement("div");
        node.className = "time-block fixed";
        const range = timeRangeInDay({ startAt, endAt });
        applyBlockPosition(node, range);
        node.innerHTML = "<strong></strong><button class='block-del' title='Delete'>×</button>";
        const minutes = Math.max(1, Math.round((range.endMs - range.startMs) / 60000));
        const title = block.title || block.kind || "Fixed";
        node.querySelector("strong").textContent = title;
        node.querySelector(".block-del").onclick = async (event) => {
          event.stopPropagation();
          await api("/api/fixed-blocks/" + encodeURIComponent(block.id), { method: "DELETE" });
          await refreshDayGrid();
        };
        setBlockTip(node, {
          lane: "Plan",
          title,
          mode: block.kind || "fixed",
          startMs: range.startMs,
          endMs: range.endMs,
          minutes,
          detail: "Fixed commitment",
        });
        // Drag to move / resize — only for blocks fully inside this day
        // (cross-midnight blocks would be corrupted by clamped rewrites).
        const dayStartMs = dayStartForGridDate().getTime();
        const startMin = (Date.parse(startAt) - dayStartMs) / 60000;
        const endMin = endAt ? (Date.parse(endAt) - dayStartMs) / 60000 : NaN;
        if (Number.isFinite(startMin) && Number.isFinite(endMin)
          && startMin >= 0 && endMin <= 1440 && endMin > startMin) {
          addResizeHandle(node);
          node.addEventListener("mousedown", (ev) => beginBlockDrag(ev, node, {
            start: Math.round(startMin),
            end: Math.round(endMin),
            commit: async (nextStart, nextEnd) => {
              await api("/api/fixed-blocks/" + encodeURIComponent(block.id), {
                method: "PATCH",
                body: JSON.stringify({
                  startAt: localDateMinuteToIso(gridDateString(), nextStart),
                  endAt: localDateMinuteToIso(gridDateString(), nextEnd),
                }),
              });
            },
          }));
        }
        track.append(node);
        renderedBlocks += 1;
      }

      // Layer 2: daily plan blocks (semi-transparent, middle)
      // Use explicit plan from DB if set; fall back to dynamic task projection
      const explicitPlanBlocks = planData && planData.plan && Array.isArray(planData.plan.blocks) ? planData.plan.blocks : null;
      const todayStart = dayStartForGridDate();
      if (explicitPlanBlocks) {
        for (let blockIndex = 0; blockIndex < explicitPlanBlocks.length; blockIndex += 1) {
          const block = explicitPlanBlocks[blockIndex];
          const hasMinuteRange = block.startMinute != null && block.endMinute != null;
          const startMs = hasMinuteRange
            ? todayStart.getTime() + Number(block.startMinute) * 60000
            : Date.parse(block.startAt || block.start_at || "");
          const endMs = hasMinuteRange
            ? todayStart.getTime() + Number(block.endMinute) * 60000
            : Date.parse(block.endAt || block.end_at || "");
          if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
          const startAt = new Date(startMs).toISOString();
          const endAt = new Date(endMs).toISOString();
          // Mark block as "missed" if it ended in the past and has no matching actual session
          const nowMs = Date.now();
          const isPast = endMs < nowMs;
          const hasActual = isPast && block.taskId && actualEvents.some((e) => {
            return e.task?.id === block.taskId
              && Date.parse(e.startAt) >= startMs - 2 * 60 * 60 * 1000
              && Date.parse(e.startAt) <= endMs + 2 * 60 * 60 * 1000;
          });
          const missed = isPast && !hasActual;
          const node = document.createElement("div");
          node.className = "time-block plan-block" + (missed ? " missed" : "");
          let color = "#0f766e";
          if (block.taskId) {
            const task = state.tasks.find((t) => t.id === block.taskId);
            if (task?.project?.color) color = task.project.color;
          }
          node.style.borderLeftColor = color;
          node.style.background = color + "33";
          const range = timeRangeInDay({ startAt, endAt });
          applyBlockPosition(node, range);
          node.innerHTML = "<strong></strong><span></span><button class='block-del' title='Delete'>×</button>";
          let planTitle = block.title || block.note || block.kind || "plan";
          let projectName = "";
          if (block.taskId) {
            const task = state.tasks.find((t) => t.id === block.taskId);
            if (task) {
              planTitle = task.title;
              projectName = task.project?.name || "";
            }
          }
          const planMinutes = Math.max(1, Math.round((endMs - startMs) / 60000));
          node.querySelector("strong").textContent = planTitle;
          node.querySelector("span").textContent = formatTime(startMs) + " – " + formatTime(endMs) + " · " + planMinutes + "m";
          const capturedIndex = blockIndex;
          // Use the plan rendered for THIS grid date — state.planData always
          // holds today's plan and would corrupt other days' plans.
          const renderedPlan = planData?.plan || {};
          node.querySelector(".block-del").onclick = async (event) => {
            event.stopPropagation();
            const remaining = (Array.isArray(renderedPlan.blocks) ? renderedPlan.blocks : []).filter((_, i) => i !== capturedIndex);
            await api("/api/plan", { method: "PUT", body: JSON.stringify({ date: gridDateString(), blocks: remaining, intent: renderedPlan.intent || "" }) });
            await refreshDayGrid();
          };
          setBlockTip(node, {
            lane: "Plan",
            title: planTitle,
            mode: block.kind || "plan",
            startMs,
            endMs,
            minutes: planMinutes,
            detail: projectName ? "Project: " + projectName : (block.note || ""),
          });
          addResizeHandle(node);
          node.addEventListener("mousedown", (ev) => beginBlockDrag(ev, node, {
            start: Math.round((startMs - todayStart.getTime()) / 60000),
            end: Math.round((endMs - todayStart.getTime()) / 60000),
            commit: async (nextStart, nextEnd) => {
              const blocks = Array.isArray(renderedPlan.blocks) ? [...renderedPlan.blocks] : [];
              if (!blocks[capturedIndex]) return;
              blocks[capturedIndex] = { ...blocks[capturedIndex], startMinute: nextStart, endMinute: nextEnd };
              delete blocks[capturedIndex].startAt;
              delete blocks[capturedIndex].endAt;
              delete blocks[capturedIndex].start_at;
              delete blocks[capturedIndex].end_at;
              blocks.sort((left, right) => (left.startMinute || 0) - (right.startMinute || 0));
              await api("/api/plan", {
                method: "PUT",
                body: JSON.stringify({ date: gridDateString(), blocks, intent: renderedPlan.intent || "" }),
              });
            },
          }));
          track.append(node);
          renderedBlocks += 1;
        }
      }

      // Estimate lane — pure pomofocus projection from now, independent of plan.
      for (const event of mergeEstimatedEventsForTimeline(buildEstimateEvents())) {
        const node = document.createElement("div");
        const isBreak = event.mode === "short_break" || event.mode === "long_break";
        node.className = "time-block estimate-block" + (isBreak ? " break-block" : "");
        const color = event.task?.project?.color || "#0f766e";
        node.style.borderLeftColor = color;
        node.style.background = color + "22";
        const range = timeRangeInDay(event);
        applyBlockPosition(node, range);
        node.innerHTML = "<strong></strong><span></span>";
        const title = event.task ? event.task.title : (event.mode === "short_break" ? "Short break" : event.mode === "long_break" ? "Long break" : event.mode);
        const minutes = Math.max(1, Math.round((range.endMs - range.startMs) / 60000));
        node.querySelector("strong").textContent = title;
        node.querySelector("span").textContent = formatTime(range.startMs) + " · " + minutes + "m";
        setBlockTip(node, {
          lane: "Estimate",
          title,
          mode: event.mode,
          startMs: range.startMs,
          endMs: range.endMs,
          minutes,
          detail: estimateDetail(event),
        });
        // Drag an upcoming task's estimate block to reorder what comes next.
        // Whole-task (not per-pomo) — reuses the same sort_order the task list uses.
        if (event.task?.id && !isBreak) {
          node.draggable = true;
          node.classList.add("estimate-draggable");
          node.dataset.taskId = event.task.id;
          const dragTaskId = event.task.id;
          node.addEventListener("dragstart", (ev) => {
            state.draggedTaskId = dragTaskId;
            node.classList.add("dragging");
            ev.dataTransfer.effectAllowed = "move";
            ev.dataTransfer.setData("text/plain", dragTaskId);
          });
          node.addEventListener("dragend", () => {
            state.draggedTaskId = "";
            node.classList.remove("dragging");
          });
          node.addEventListener("dragover", (ev) => {
            if (state.draggedTaskId && state.draggedTaskId !== dragTaskId) ev.preventDefault();
          });
          node.addEventListener("drop", async (ev) => {
            ev.preventDefault();
            const draggedId = ev.dataTransfer.getData("text/plain") || state.draggedTaskId;
            if (draggedId && draggedId !== dragTaskId) await reorderTasks(draggedId, dragTaskId);
          });
        }
        track.append(node);
        renderedBlocks += 1;
      }

      // Layer 3: actual timer_sessions (foreground, solid)
      for (const event of actualEvents) {
        const node = document.createElement("div");
        const isActualBreak = event.mode === "short_break" || event.mode === "long_break";
        node.className = "time-block actual-block" + (isActualBreak ? " break-block" : "");
        if (isActualBreak || event.mode === "meal") node.classList.add("break");
        if (event.mode === "drift") node.classList.add("drift");
        const projectColor = event.task?.project?.color || "#0f766e";
        const blockColor = modeColor(event.mode, projectColor);
        const range = timeRangeInDay(event);
        applyBlockPosition(node, range);
        node.style.borderLeftColor = blockColor;
        node.style.background = blockBackground(event.mode, projectColor);
        const title = event.task ? event.task.title : event.note || formatModeLabel(event.mode);
        const minutes = Math.max(1, Math.round((range.endMs - range.startMs) / 60000));
        node.innerHTML = "<strong></strong><span></span>"
          + (event.endAt ? "<button class='block-del' title='Delete timer record'>×</button>" : "");
        node.querySelector("strong").textContent = title;
        node.querySelector("span").textContent = formatTime(range.startMs) + " - " + formatTime(range.endMs) + " · " + minutes + "m";
        const deleteButton = node.querySelector(".block-del");
        if (deleteButton) {
          deleteButton.onclick = async (clickEvent) => {
            clickEvent.stopPropagation();
            const confirmed = window.confirm("Delete this timer record? It will disappear from the timeline and statistics.");
            if (!confirmed) return;
            await api("/api/sessions/" + encodeURIComponent(event.id), { method: "DELETE" });
            await refreshDayGrid();
            await refresh();
          };
        }
        setBlockTip(node, {
          lane: "Actual",
          title,
          mode: event.mode,
          startMs: range.startMs,
          endMs: range.endMs,
          minutes,
          detail: event.task?.project?.name ? "Project: " + event.task.project.name : "",
        });
        track.append(node);
        renderedBlocks += 1;
      }

      // Done markers in actual lane — completed tasks at their completion time
      const doneMarkerDate = state.gridDate || todayDateString();
      for (const task of state.tasks) {
        if (!task.completedAt || task.hiddenAt) continue;
        if (!isTaskCompletedOnDate(task, doneMarkerDate)) continue;
        const color = task.project?.color || "#0f766e";
        const node = document.createElement("div");
        node.className = "time-block actual-block done-marker-block";
        node.style.borderLeftColor = color;
        node.style.background = color + "18";
        const range = timeRangeInDay({ startAt: task.completedAt, endAt: new Date(Date.parse(task.completedAt) + 8 * 60000).toISOString() });
        applyBlockPosition(node, range);
        node.innerHTML = "<strong></strong>";
        node.querySelector("strong").textContent = "✓ " + task.title;
        setBlockTip(node, { lane: "Actual", title: "✓ " + task.title, mode: "done", startMs: range.startMs, endMs: range.endMs, minutes: 0, detail: "Completed" });
        track.append(node);
      }

      if (!renderedBlocks) {
        const hint = document.createElement("div");
        hint.className = "day-empty-hint";
        hint.textContent = "Click the timeline or use Add Block to create a planned pomo, meal, or fixed commitment.";
        track.append(hint);
      }

      // Now-line only belongs on today; past/future days should stay retrospective.
      if (isGridToday()) {
        const nowLine = document.createElement("div");
        nowLine.className = "now-line";
        nowLine.id = "nowLine";
        updateNowLine(nowLine);
        track.append(nowLine);
      }

      // Reuse existing viewport if possible — replaceChildren preserves scrollTop.
      // Destroying and recreating the viewport resets scroll to 0, causing the
      // jarring top-to-bottom flash the user sees on every 15s refresh.
      let viewport = $("dayViewport");
      const isFirstRender = !viewport;
      if (isFirstRender) {
        // Persistent lane header — stays visible while the track scrolls
        // (the old in-track pills sat at 00:00 and scrolled out of view).
        const laneHead = document.createElement("div");
        laneHead.className = "lane-head";
        const laneDefs = [
          ["plan", "Plan", "Plan lane: blocks you committed to at the start of the day. Fixed — never auto-moves. Use 'Shift plan →' to cascade from now if you're running late."],
          ["estimate", "Est.", "Estimate lane: rolling pomofocus projection — starting from now (or last session end), shows when remaining tasks will finish if you start immediately. Updates every refresh."],
          ["actual", "Actual", "Actual lane: sessions logged by the timer. Checking off a task does not create a session — start the timer to log actual time."],
        ];
        for (const [cls, text, tip] of laneDefs) {
          const span = document.createElement("span");
          span.className = cls;
          span.textContent = text;
          span.title = tip;
          laneHead.append(span);
        }
        viewport = document.createElement("div");
        viewport.className = "day-viewport";
        viewport.id = "dayViewport";
        container.replaceChildren(laneHead, viewport);
      }
      viewport.replaceChildren(track);  // scroll position preserved naturally
      if (isFirstRender && !state.timelineAutoScrolled) {
        scrollTimelineToNow({ instant: true });
        state.timelineAutoScrolled = true;
      }
    }

    function scrollTimelineToNow({ instant = false } = {}) {
      const viewport = $("dayViewport");
      const line = $("nowLine");
      if (!viewport || !line) return;
      const top = line.offsetTop - Math.round(viewport.clientHeight * 0.42);
      viewport.scrollTo({ top: Math.max(0, top), behavior: instant ? "auto" : "smooth" });
    }

    function updateNowLine(line) {
      const el = line || $("nowLine");
      if (!el) return;
      if (!isGridToday()) {
        el.hidden = true;
        return;
      }
      el.hidden = false;
      const now = new Date();
      const dayStart = new Date(now);
      dayStart.setHours(0, 0, 0, 0);
      const pct = ((now.getTime() - dayStart.getTime()) / (24 * 60 * 60000)) * 100;
      el.style.top = pct + "%";
    }

    function setBlockTip(node, { lane, title, mode, startMs, endMs, minutes, detail }) {
      const parts = [
        lane ? lane + " block" : "Block",
        title || mode || "",
        formatModeLabel(mode),
        formatTime(startMs) + " - " + formatTime(endMs) + " · " + minutes + "m",
        detail || "",
      ].filter(Boolean);
      const text = parts.join("\n");
      node.title = text;
      node.dataset.tip = text;
    }

    function formatModeLabel(mode) {
      const labels = {
        pomo: "Pomodoro",
        estimate_task: "Estimated task",
        short_break: "Short break",
        long_break: "Long break",
        stopwatch: "Stopwatch",
        drift: "Drift",
        admin: "Admin",
        meal: "Meal",
        deep_work: "Deep work",
        meeting: "Meeting",
        commitment: "Commitment",
        personal: "Personal",
        buffer: "Buffer",
        class: "Class",
        fixed: "Fixed",
      };
      return labels[mode] || mode || "";
    }

    function timeRangeInDay({ startAt, endAt }) {
      const start = new Date(startAt);
      const end = endAt ? new Date(endAt) : new Date();
      const dayStart = dayStartForGridDate();
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60000);
      const startMs = Math.max(start.getTime(), dayStart.getTime());
      const endMs = Math.min(Math.max(end.getTime(), startMs + 60 * 1000), dayEnd.getTime());
      const top = ((startMs - dayStart.getTime()) / (24 * 60 * 60000)) * 100;
      const height = Math.max(0.45, ((endMs - startMs) / (24 * 60 * 60000)) * 100);
      return { startMs, endMs, top, height };
    }

    function dayStartForGridDate() {
      const dateString = gridDateString();
      const parts = dateString.split("-").map((part) => Number.parseInt(part, 10));
      if (parts.length === 3 && parts.every(Number.isFinite)) {
        return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
      }
      const fallback = new Date();
      fallback.setHours(0, 0, 0, 0);
      return fallback;
    }

    function gridDateString() {
      return state.gridDate || todayDateString();
    }

    function isGridToday() {
      return gridDateString() === todayDateString();
    }

    function applyBlockPosition(node, range) {
      const h = Math.max(0, Number(range.height) || 0);
      const top = Math.max(0, Math.min(100 - h, Number(range.top) || 0));
      node.style.top = top + "%";
      node.style.setProperty("--block-height", h + "%");
      node.dataset.actualTop = String(range.top);
      node.dataset.actualHeight = String(range.height);
    }

    function modeColor(mode, projectColor) {
      if (mode === "stopwatch") return "#2563eb";
      if (mode === "meal")      return "#f97316";
      if (mode === "admin")     return "#6b7280";
      if (mode === "drift")     return "#9333ea";
      if (mode === "short_break" || mode === "long_break") return "#94a3b8";
      return projectColor || "#0f766e";
    }

    function blockBackground(mode, projectColor) {
      if (mode === "short_break" || mode === "long_break") return "rgba(148,163,184,.10)";
      if (mode === "meal")      return "rgba(249,115,22,.16)";
      if (mode === "admin")     return "rgba(107,114,128,.16)";
      if (mode === "drift")     return "rgba(147,51,234,.16)";
      if (mode === "stopwatch") return "rgba(37,99,235,.16)";
      const c = projectColor || "#0f766e";
      return c + "28";
    }

    function formatSeconds(seconds) {
      const total = Math.max(0, Number(seconds) || 0);
      const minutes = Math.floor(total / 60);
      const rest = total % 60;
      return String(minutes).padStart(2, "0") + ":" + String(rest).padStart(2, "0");
    }

    function formatTime(value) {
      // 24-hour everywhere: denser on the timeline, no AM/PM ambiguity.
      return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    }

    function addMinutes(date, minutes) {
      return new Date(date.getTime() + Math.max(0, Number(minutes) || 0) * 60000);
    }

    function formatDurationMinutes(minutes) {
      const total = Math.max(0, Number(minutes) || 0);
      const hours = Math.floor(total / 60);
      const rest = total % 60;
      if (!hours) return rest + "m";
      return rest ? hours + "h " + rest + "m" : hours + "h";
    }

    function percentDone(done, target) {
      const safeTarget = Math.max(0, Number(target) || 0);
      if (!safeTarget) return 0;
      return Math.min(100, Math.round((Math.max(0, Number(done) || 0) / safeTarget) * 100));
    }

    function openBlockDialog(startMinute = null, type = "pomo") {
      const minute = Number.isFinite(startMinute) ? Math.max(0, Math.min(23 * 60 + 55, startMinute)) : currentRoundedMinute();
      $("blockType").value = type;
      $("blockStartTime").value = minuteToTime(minute);
      $("blockDuration").value = blockDefaultMinutes(type);
      $("blockKind").value = blockDefaultKind(type);
      $("blockTaskSelect").value = state.selectedTaskId || "";
      $("blockTitle").value = "";
      updateBlockFormMode();
      $("blockDialog").showModal();
    }

    function updateBlockFormMode() {
      const type = $("blockType").value;
      const taskLabel = $("blockTaskSelect").closest("label");
      if (taskLabel) taskLabel.hidden = type !== "pomo";
      $("blockTitle").placeholder = type === "fixed" ? "Meeting, class, appointment..." : "Optional note";
      if (type === "meal") {
        $("blockKind").value = "meal";
      } else if (type === "admin") {
        $("blockKind").value = "admin";
      } else if (type === "drift") {
        $("blockKind").value = "drift";
      } else if (type === "fixed" && $("blockKind").value === "deep_work") {
        $("blockKind").value = "meeting";
      } else if (type === "pomo" && $("blockKind").value === "meeting") {
        $("blockKind").value = "deep_work";
      }
    }

    async function saveBlockForm(event) {
      event.preventDefault();
      const type = $("blockType").value;
      const startMinute = timeToMinute($("blockStartTime").value);
      const duration = Math.max(5, Number($("blockDuration").value || 25));
      const endMinute = Math.min(24 * 60, startMinute + duration);
      const date = gridDateString();
      if (type === "fixed") {
        const title = $("blockTitle").value.trim() || $("blockKind").value;
        await api("/api/fixed-blocks", {
          method: "POST",
          body: JSON.stringify({
            title,
            date,
            startAt: localDateMinuteToIso(date, startMinute),
            endAt: localDateMinuteToIso(date, endMinute),
            kind: $("blockKind").value,
            notes: "",
            source: "manual",
          }),
        });
      } else {
        const existingPlan = state.gridPlanData?.plan || {};
        const blocks = Array.isArray(existingPlan.blocks) ? [...existingPlan.blocks] : [];
        blocks.push({
          startMinute,
          endMinute,
          kind: type === "meal" ? "meal" : (type === "admin" ? "admin" : (type === "drift" ? "drift" : ($("blockKind").value || "deep_work"))),
          taskId: type === "pomo" ? $("blockTaskSelect").value : "",
          note: $("blockTitle").value.trim(),
        });
        blocks.sort((left, right) => (left.startMinute || 0) - (right.startMinute || 0));
        await api("/api/plan", {
          method: "PUT",
          body: JSON.stringify({
            date,
            blocks,
            intent: existingPlan.intent || "",
          }),
        });
      }
      $("blockDialog").close();
      await refresh();
      // refresh() only re-renders when TODAY's data changed; a block saved on
      // another date needs the grid redrawn for that date explicitly.
      await refreshDayGrid();
    }

    function blockDefaultMinutes(type) {
      if (type === "meal") return 40;
      if (type === "fixed") return 30;
      if (type === "admin") return 20;
      if (type === "drift") return 15;
      return minutesForMode("pomo");
    }

    function blockDefaultKind(type) {
      if (type === "meal") return "meal";
      if (type === "fixed") return "meeting";
      if (type === "admin") return "admin";
      if (type === "drift") return "drift";
      return "deep_work";
    }

    function currentRoundedMinute() {
      const now = new Date();
      return Math.min(23 * 60 + 55, Math.ceil((now.getHours() * 60 + now.getMinutes()) / 5) * 5);
    }

    function minuteToTime(minute) {
      const safe = Math.max(0, Math.min(24 * 60 - 1, Number(minute) || 0));
      const hours = Math.floor(safe / 60);
      const minutes = safe % 60;
      return String(hours).padStart(2, "0") + ":" + String(minutes).padStart(2, "0");
    }

    function timeToMinute(value) {
      const parts = String(value || "00:00").split(":");
      const hours = Math.max(0, Math.min(23, Number(parts[0]) || 0));
      const minutes = Math.max(0, Math.min(59, Number(parts[1]) || 0));
      return hours * 60 + minutes;
    }

    function localDateMinuteToIso(date, minute) {
      const [year, month, day] = date.split("-").map((part) => Number.parseInt(part, 10));
      const local = new Date(year, month - 1, day, Math.floor(minute / 60), minute % 60, 0, 0);
      return local.toISOString();
    }

    $("mode").onchange = () => { $("plannedMinutes").value = minutesForMode($("mode").value); };
    $("estimateUnit").onchange = () => { $("estimateValue").value = $("estimateUnit").value === "minute" ? 25 : 1; };
    $("projectSelect").onchange = () => { $("projectName").hidden = $("projectSelect").value !== "__new"; };
    $("addTaskBtn").onclick = () => { openTaskDialog(); };
    $("addTaskBottomBtn").onclick = () => { openTaskDialog(); };
    $("showHiddenTasks").onchange = async () => {
      state.showHiddenTasks = $("showHiddenTasks").checked;
      await refresh();
    };
    $("habitNotes").onchange = () => {
      if (!state.habits) return;
      state.habits.notes = $("habitNotes").value;
      saveHabits();
    };
    $("audioPauseBtn").onclick = toggleAudioPause;
    $("audioMuteBtn").onclick = toggleAudioMute;
    $("audioVideoBtn").onclick = toggleAudioVideo;
    $("addBlockBtn").onclick = () => { openBlockDialog(); };
    $("scrollNowBtn").onclick = () => { scrollTimelineToNow(); };
    $("shiftPlanBtn").onclick = async () => {
      const plan = state.planData?.plan;
      if (!plan || !Array.isArray(plan.blocks) || !plan.blocks.length) return;
      if (!isGridToday()) return;
      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
      const nowMinute = Math.round((Date.now() - todayStart.getTime()) / 60000);
      // Find earliest future block
      const futureBlocks = plan.blocks.filter((b) => b.endMinute != null && b.endMinute > nowMinute);
      if (!futureBlocks.length) return;
      const earliest = Math.min(...futureBlocks.map((b) => b.startMinute || 0));
      const shift = nowMinute - earliest;
      if (shift <= 0) return; // already at or before now, nothing to shift
      const shifted = plan.blocks.map((b) => {
        if (b.endMinute == null || b.endMinute <= nowMinute) return b;
        return { ...b, startMinute: Math.max(0, (b.startMinute || 0) + shift), endMinute: (b.endMinute || 0) + shift };
      });
      await api("/api/plan", { method: "PUT", body: JSON.stringify({ date: gridDateString(), blocks: shifted, intent: plan.intent || "" }) });
      await refreshDayGrid();
    };
    $("addGoalBtn").onclick = () => {
      const select = $("goalParent");
      select.innerHTML = "";
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "Top level";
      select.append(none);
      for (const goal of (state.goals || []).filter((g) => g.status !== "archived")) {
        const option = document.createElement("option");
        option.value = goal.id;
        option.textContent = (goal.level ? goal.level + " · " : "") + goal.title;
        select.append(option);
      }
      $("goalTitle").value = "";
      $("goalDialog").showModal();
    };
    $("closeGoalDialog").onclick = () => { $("goalDialog").close(); };
    $("goalForm").onsubmit = async (event) => {
      event.preventDefault();
      try {
        await api("/api/goals", {
          method: "POST",
          body: JSON.stringify({ title: $("goalTitle").value, parentGoalId: $("goalParent").value }),
        });
        $("goalDialog").close();
        await refresh();
      } catch (error) {
        $("error").textContent = error.message;
        $("goalDialog").close();
      }
    };
    $("settingsBtn").onclick = () => { $("settingsDialog").showModal(); };
    $("closeTaskDialog").onclick = () => { state.editingTaskId = ""; $("taskDialog").close(); };
    $("closeSettingsDialog").onclick = () => { $("settingsDialog").close(); };
    $("closeBlockDialog").onclick = () => { $("blockDialog").close(); };
    $("closeNotificationDialog").onclick = () => { $("notificationDialog").close(); };
    $("notificationAcknowledgeBtn").onclick = () => {
      const id = state.notificationDialogEventId;
      if (id) acknowledgeEvent(id);
    };
    $("notificationDiscussBtn").onclick = () => {
      const id = state.notificationDialogEventId;
      if (id) discussEvent(id);
    };
    $("blockType").onchange = updateBlockFormMode;
    $("blockForm").onsubmit = saveBlockForm;
    $("refreshBtn").onclick = refresh;
    for (const button of document.querySelectorAll("#energyButtons [data-energy]")) {
      button.onclick = async () => {
        await api("/api/energy", {
          method: "POST",
          body: JSON.stringify({ level: button.dataset.energy, source: "time_manager_ui" }),
        });
        await refresh();
      };
    }
    $("settingsForm").onsubmit = async (event) => {
      event.preventDefault();
      await api("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(readSettingsForm()),
      });
      $("settingsDialog").close();
      await refresh();
    };
    $("taskForm").onsubmit = async (event) => {
      event.preventDefault();
      const deadlineLocal = $("taskDeadline").value || "";
      const deadlineIso = deadlineLocal ? new Date(deadlineLocal).toISOString() : null;
      const payload = {
        title: $("taskTitle").value,
        projectName: selectedProjectName(),
        estimateUnit: $("estimateUnit").value,
        estimatedPomos: $("estimateUnit").value === "pomo" ? Number($("estimateValue").value || 0) : Math.ceil(Number($("estimateValue").value || 0) / minutesForMode("pomo")),
        estimatedMinutes: $("estimateUnit").value === "minute" ? Number($("estimateValue").value || 0) : Number($("estimateValue").value || 0) * minutesForMode("pomo"),
        deadline: deadlineIso,
        priority: Number($("taskPriority").value || 1),
        energy_level: $("taskEnergy").value || "medium",
        goal_ref: ($("taskGoalRef").value || "").trim() || null,
        parentTaskId: $("taskParent").value || "",
        notes: ($("taskNotes").value || "").trim(),
        defer_until: $("taskDeferUntil").value || null,
      };
      const editingId = state.editingTaskId;
      const result = await api(editingId ? "/api/tasks/" + encodeURIComponent(editingId) : "/api/tasks", {
        method: editingId ? "PATCH" : "POST",
        body: JSON.stringify(payload),
      });
      const createdTaskId = !editingId ? (result?.id || "") : "";
      state.editingTaskId = "";
      $("taskForm").reset();
      $("estimateValue").value = 1;
      $("estimateUnit").value = "pomo";
      $("projectName").hidden = true;
      $("taskDeferUntil").value = "";
      $("taskNotes").value = "";
      $("taskDialog").close();
      await refresh();
    };
    $("startBtn").onclick = async () => {
      try {
        const mode = $("mode").value;
        const taskId = mode === "pomo" || mode === "stopwatch" ? resolveTaskForFocusStart() : "";
        // P2: Drift auto-pause — if starting drift while pomo is active, pause pomo first
        if (mode === "drift" && state.active && state.active.mode === "pomo" && !state.active.pausedAt) {
          state._preDriftPausedTaskId = state.active.taskId || state.active.task?.id || "";
          await api("/api/sessions/pause", { method: "POST", body: "{}" });
        }
        await api("/api/sessions/start", {
          method: "POST",
          body: JSON.stringify({
            mode,
            taskId,
            plannedMinutes: Number($("plannedMinutes").value || 0),
          }),
        });
        if (taskId) {
          state.selectedTaskId = taskId;
          state.lastFocusTaskId = taskId;
        }
        await refresh();
      } catch (error) {
        $("error").textContent = error.message;
      }
    };
    $("stopBtn").onclick = async () => {
      const stopped = await api("/api/sessions/stop", { method: "POST", body: "{}" });
      await afterSessionStopped(stopped, { manual: true });
      await refresh();
    };
    $("pauseBtn").onclick = async () => {
      const paused = await api("/api/sessions/pause", { method: "POST", body: "{}" });
      await refresh();
      // Show pause reason bar — auto-dismiss after 12s
      const bar = $("pauseReasonBar");
      bar.classList.add("visible");
      const sessionId = paused?.id || paused?.session?.id || "";
      const dismissBar = () => bar.classList.remove("visible");
      const timer = setTimeout(dismissBar, 12000);
      bar._dismiss = () => { clearTimeout(timer); dismissBar(); };
    };
    // Pause reason bar button handlers
    $("pauseReasonBar").addEventListener("click", async (ev) => {
      const btn = ev.target.closest("button[data-reason]");
      const skip = ev.target.closest("#pauseReasonSkip");
      if (!btn && !skip) return;
      const bar = $("pauseReasonBar");
      if (bar._dismiss) bar._dismiss();
      if (btn) {
        const sessionId = state.active?.id || "";
        if (sessionId) {
          await api("/api/sessions/" + encodeURIComponent(sessionId) + "/pause-reason", {
            method: "PUT",
            body: JSON.stringify({ reason: btn.dataset.reason }),
          });
        }
      }
    });
    $("resumeBtn").onclick = async () => {
      const bar = $("pauseReasonBar");
      if (bar._dismiss) bar._dismiss();
      await api("/api/sessions/resume", { method: "POST", body: "{}" });
      await refresh();
    };
    $("resumePomoBtn").onclick = async () => {
      $("resumePrompt").style.display = "none";
      state._preDriftPausedTaskId = null;
      try {
        await api("/api/sessions/resume", { method: "POST", body: "{}" });
        await refresh();
      } catch (error) {
        $("error").textContent = error.message;
      }
    };
    $("skipResumeBtn").onclick = () => {
      $("resumePrompt").style.display = "none";
      state._preDriftPausedTaskId = null;
    };
    document.addEventListener("keydown", async (event) => {
      if (event.key === "Escape" && state._trackDrag) { cancelTrackDrag(); return; }
      if (isEditableTarget(event.target) || document.querySelector("dialog[open]")) return;
      if (event.code === "Space") {
        event.preventDefault();
        if (state.active?.pausedAt && !$("resumeBtn").disabled) {
          $("resumeBtn").click();
        } else if (state.active && !$("pauseBtn").disabled) {
          $("pauseBtn").click();
        } else if (!state.active && !$("startBtn").disabled) {
          $("startBtn").click();
        }
      } else if (event.key.toLowerCase() === "s" && state.active && !$("stopBtn").disabled) {
        event.preventDefault();
        $("stopBtn").click();
      }
    });

    function isEditableTarget(target) {
      const tag = String(target?.tagName || "").toLowerCase();
      return tag === "input" || tag === "textarea" || tag === "select" || Boolean(target?.isContentEditable);
    }

    // Day grid date navigation
    async function refreshDayGrid() {
      const request = ++dayGridRequest;
      const today = todayDateString();
      const dateStr = state.gridDate || today;
      const isToday = dateStr === today;
      $("dayGridTitle").textContent = isToday ? "Today" : dateStr;
      $("dayTodayBtn").disabled = isToday;
      $("scrollNowBtn").style.display = isToday ? "" : "none";
      $("addBlockBtn").style.display = isToday ? "" : "none";
      $("shiftPlanBtn").style.display = isToday ? "" : "none";
      const [fixedBlocks, planData, sessions] = await Promise.all([
        safeApi("/api/fixed-blocks?date=" + dateStr),
        safeApi("/api/plan?date=" + dateStr),
        isToday
          ? Promise.resolve({ actual: state.actualEvents })
          : safeApi("/api/sessions?date=" + dateStr),
      ]);
      if (request !== dayGridRequest || dateStr !== gridDateString()) return;
      if (isToday) {
        state.fixedBlocks = fixedBlocks || [];
        state.planData = planData || null;
      }
      // Plan for the date being VIEWED — saveBlockForm merges into this, so a
      // block added while browsing another day edits that day's plan, not today's.
      state.gridPlanData = planData || null;
      renderDayGrid(fixedBlocks || [], planData, sessions?.actual || []);
      if (isToday) renderTodaySummary(sessions?.actual || state.actualEvents);
    }

    function changeGridDate(offset) {
      const today = todayDateString();
      const base = state.gridDate || today;
      const [y, m, d] = base.split("-").map(Number);
      const next = new Date(y, m - 1, d + offset);
      const nextStr = next.getFullYear() + "-"
        + String(next.getMonth() + 1).padStart(2, "0") + "-"
        + String(next.getDate()).padStart(2, "0");
      state.gridDate = nextStr === today ? "" : nextStr;
      state.timelineAutoScrolled = false;
      refreshDayGrid();
    }

    $("dayPrevBtn").onclick = () => changeGridDate(-1);
    $("dayNextBtn").onclick = () => changeGridDate(1);
    $("dayTodayBtn").onclick = () => { state.gridDate = ""; state.timelineAutoScrolled = false; refreshDayGrid(); };

    // Active notifications panel
    async function refreshBossEvents() {
      try {
        const data = await api("/api/events/recent?limit=10");
        bossEvents = (Array.isArray(data) ? data : []).filter((event) => (
          !event.agent_acted && isActionableEvent(event) && eventAgeMs(event) <= 3 * 60 * 60 * 1000
        ));
        renderBossEvents();
        showUrgentNotificationIfNeeded();
      } catch {}
    }

    function renderBossEvents() {
      const list = $("bossSaysList");
      list.innerHTML = "";
      // The panel earns its sidebar slot only when something is actionable;
      // empty-state chrome is hidden entirely (UI-INVENTORY §3.8).
      $("bossSaysPanel").hidden = !bossEvents.length;
      if (!bossEvents.length) {
        return;
      }
      for (const ev of bossEvents) {
        const node = document.createElement("div");
        const urgent = isUrgentEvent(ev);
        node.className = "boss-event" + (urgent ? " urgent" : "");
        const time = ev.triggered_at ? new Date(ev.triggered_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
        const view = describeBossEvent(ev);
        node.innerHTML =
          "<div class='boss-event-meta'></div>" +
          "<div class='boss-event-body'></div>" +
          "<div class='boss-event-actions'></div>";
        node.querySelector(".boss-event-meta").textContent = time + " · " + view.label;
        node.querySelector(".boss-event-body").textContent = view.body;
        const actions = node.querySelector(".boss-event-actions");
        const dismissBtn = document.createElement("button");
        dismissBtn.className = "secondary";
        dismissBtn.textContent = "Got it";
        dismissBtn.onclick = () => acknowledgeEvent(ev.id, node);
        const discussBtn = document.createElement("button");
        discussBtn.textContent = "Ask agent";
        discussBtn.onclick = () => discussEvent(ev.id, node);
        actions.append(dismissBtn, discussBtn);
        list.append(node);
      }
    }

    function isActionableEvent(ev) {
      const kind = ev.kind || "";
      return kind.startsWith("rule:") || kind.startsWith("nudge:");
    }

    function normalizeEventKind(kind) {
      return String(kind || "")
        .replace(/^rule:/, "")
        .replace(/^nudge:/, "")
        .replace(/^task_over_estimate:.*/, "task_over_estimate")
        .replace(/^fixed_block_due:.*/, "fixed_block_due")
        .replace(/^missing_daily_plan:.*/, "missing_daily_plan")
        .replace(/^idle_with_tasks$/, "idle_with_open_tasks");
    }

    function eventTier(ev) {
      let payload = {};
      try { payload = JSON.parse(ev.payload_json || "{}"); } catch {}
      return payload.tier || "";
    }

    // Only interrupt/wrapup tiers steal focus with a modal. Light tier stays in the panel.
    function isUrgentEvent(ev) {
      const tier = eventTier(ev);
      if (tier) return tier === "interrupt" || tier === "wrapup";
      const norm = normalizeEventKind(ev.kind);
      return norm === "drift_overdue" || norm === "idle_with_open_tasks";
    }

    function showUrgentNotificationIfNeeded() {
      if ($("notificationDialog").open) return;
      const ev = bossEvents.find((event) => (
        isUrgentEvent(event)
        && eventAgeMs(event) <= 20 * 60 * 1000
        && !state.seenNotificationIds.has(event.id)
      ));
      if (!ev) return;
      const view = describeBossEvent(ev);
      state.seenNotificationIds.add(ev.id);
      state.notificationDialogEventId = ev.id;
      $("notificationTitle").textContent = view.label;
      $("notificationBody").textContent = view.body;
      $("notificationDialog").showModal();
    }

    function describeBossEvent(ev) {
      let payload = {};
      try { payload = JSON.parse(ev.payload_json || "{}"); } catch {}
      const kind = ev.kind || "";
      if (kind === "event:plan_set") {
        return { label: "Plan updated", body: "Today's plan changed" + (payload.date ? " (" + payload.date + ")" : "") + "." };
      }
      if (kind === "event:day_ended") {
        const bits = [];
        if (payload.focusMinutes != null) bits.push(payload.focusMinutes + "m focus");
        if (payload.pomosCompleted != null) bits.push(payload.pomosCompleted + " pomos");
        return { label: "Daily summary ready", body: (payload.date || "Day") + (bits.length ? ": " + bits.join(", ") : "") + "." };
      }
      const tier = payload.tier || "";
      const tierPrefix = tier === "wrapup" ? "🌙 " : tier === "interrupt" ? "❗ " : tier === "light" ? "· " : "";
      const labels = {
        break_overdue: "Break overdue",
        drift_overdue: "Drift running long",
        admin_overdue: "Admin running long",
        task_over_estimate: "Task over estimate",
        idle_with_open_tasks: "Open tasks idle",
        fixed_block_due: "Fixed block due",
        missing_daily_plan: "Daily plan missing",
      };
      const norm = normalizeEventKind(kind);
      if (labels[norm]) {
        return { label: tierPrefix + labels[norm], body: payload.reason || "Time manager nudge." };
      }
      return { label: kind || "Event", body: payload.reason || payload.date || "Time manager event." };
    }

    function eventAgeMs(event) {
      const triggeredAt = Date.parse(event?.triggered_at || "");
      return Number.isFinite(triggeredAt) ? Math.max(0, Date.now() - triggeredAt) : Infinity;
    }

    async function acknowledgeEvent(id, node) {
      try {
        await api("/api/events/" + encodeURIComponent(id) + "/action", { method: "POST", body: JSON.stringify({ action: "dismiss" }) });
        bossEvents = bossEvents.filter((e) => e.id !== id);
        if (state.notificationDialogEventId === id && $("notificationDialog").open) {
          $("notificationDialog").close();
          state.notificationDialogEventId = "";
        }
        renderBossEvents();
      } catch (error) {
        $("error").textContent = error.message;
      }
    }

    async function discussEvent(id, node) {
      try {
        await api("/api/events/" + encodeURIComponent(id) + "/action", { method: "POST", body: JSON.stringify({ action: "discuss" }) });
        bossEvents = bossEvents.filter((e) => e.id !== id);
        if (state.notificationDialogEventId === id && $("notificationDialog").open) {
          $("notificationDialog").close();
          state.notificationDialogEventId = "";
        }
        const confirm = document.createElement("div");
        confirm.className = "boss-event-confirm";
        confirm.textContent = "Message sent";
        if (node?.querySelector(".boss-event-actions")) {
          node.querySelector(".boss-event-actions").replaceWith(confirm);
        } else {
          renderBossEvents();
        }
      } catch (error) {
        $("error").textContent = error.message;
      }
    }

    setInterval(refresh, 15000);
    setInterval(refreshBossEvents, 30000);
    setInterval(updateNowLine, 60000);
    async function tickTimer() {
      if (!state.active || state.active.pausedAt || state._autoStopping) return;
      // Wall-clock based: recompute from the last server sync so a throttled or
      // backgrounded tab shows the true time — and fires the auto-stop / break
      // switch — the moment this runs again, instead of losing suspended ticks.
      const since = (Date.now() - (state.active._syncMs || Date.now())) / 1000;
      state.active.elapsedSeconds = Math.floor((state.active._baseElapsed || 0) + since);
      if (state.active._baseRemaining !== null && state.active._baseRemaining !== undefined) {
        const realRemaining = state.active._baseRemaining - since;
        state.active.remainingSeconds = Math.max(0, Math.ceil(realRemaining));
        if (realRemaining <= 0) {
          state._autoStopping = true;
          try {
            const result = await api("/api/sessions/advance", { method: "POST", body: "{}" });
            if (result.transitioned) playAlarm();
            await refresh();
          } catch (error) {
            $("error").textContent = error.message;
          } finally {
            state._autoStopping = false;
          }
          return;
        }
      }
      renderTimer();
    }
    setInterval(tickTimer, 1000);
    // A backgrounded tab throttles setInterval, freezing the countdown; on return
    // pull the authoritative server state and immediately re-tick so an expired
    // pomo stops / switches to its break right away instead of resuming stale.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      refresh().then(tickTimer).catch((error) => { $("error").textContent = error.message; });
    });
    refresh().catch((error) => { $("error").textContent = error.message; });
    refreshBossEvents();

    function playAlarm() {
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const vol = Math.max(0, Math.min(1, (state.settings?.alarmVolume ?? state.settings?.focusVolume ?? 80) / 100));
        const repeats = Math.max(1, state.settings?.alarmRepeat ?? 3);
        for (let i = 0; i < repeats; i++) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.type = "sine";
          osc.frequency.value = i % 2 === 0 ? 880 : 1100;
          gain.gain.value = vol * 0.5;
          const t = ctx.currentTime + i * 0.55;
          osc.start(t);
          gain.gain.setTargetAtTime(0, t + 0.25, 0.08);
          osc.stop(t + 0.55);
        }
      } catch {}
    }

    function toEmbedUrl(url) {
      if (!url) return "";
      try {
        const u = new URL(url);
        let videoId = "";
        if (u.hostname.includes("youtube.com")) videoId = u.searchParams.get("v") || "";
        else if (u.hostname === "youtu.be") videoId = u.pathname.slice(1).split("?")[0];
        if (!videoId) return "";
        return "https://www.youtube.com/embed/" + videoId + "?enablejsapi=1&autoplay=0&loop=1&playlist=" + videoId;
      } catch { return ""; }
    }

    function syncAudio() {
      const url = state.settings?.whiteNoiseUrl || "";
      const embedUrl = toEmbedUrl(url);
      const row = $("audioRow");
      const frame = $("audioFrame");
      $("audioPauseBtn").textContent = state.audioUserPaused ? "Resume audio" : "Pause audio";
      $("audioMuteBtn").textContent = state.audioMuted ? "Unmute" : "Mute";
      $("audioVideoBtn").textContent = state.audioVideoVisible ? "Hide video" : "Show video";
      frame.classList.toggle("collapsed", !state.audioVideoVisible);
      if (!embedUrl) {
        row.style.display = "none";
        if (audioEmbedUrl) { frame.src = ""; audioEmbedUrl = ""; }
        return;
      }
      const shouldPlay = isAudioFocusMode(state.active?.mode) && state.active && !state.active.pausedAt && !state.audioUserPaused;
      row.style.display = "";
      if (audioEmbedUrl !== embedUrl) {
        audioEmbedUrl = embedUrl;
        frame.src = embedUrl;
      }
      if (state.audioMuted) {
        postAudioCommand("mute");
      } else {
        postAudioCommand("unMute");
      }
      postAudioCommand(shouldPlay ? "playVideo" : "pauseVideo");
    }

    function isAudioFocusMode(mode) {
      return mode === "pomo" || mode === "stopwatch";
    }

    function postAudioCommand(func) {
      $("audioFrame").contentWindow?.postMessage(JSON.stringify({ event: "command", func, args: "" }), "*");
    }

    function toggleAudioPause() {
      state.audioUserPaused = !state.audioUserPaused;
      syncAudio();
    }

    function toggleAudioMute() {
      state.audioMuted = !state.audioMuted;
      syncAudio();
    }

    function toggleAudioVideo() {
      state.audioVideoVisible = !state.audioVideoVisible;
      syncAudio();
    }

    function selectedProjectName() {
      if ($("projectSelect").value === "__new") {
        return $("projectName").value;
      }
      return $("projectSelect").value;
    }

    function readSettingsForm() {
      return {
        pomodoroMinutes: Number($("settingPomodoro").value || 25),
        shortBreakMinutes: Number($("settingShortBreak").value || 5),
        longBreakMinutes: Number($("settingLongBreak").value || 15),
        longBreakInterval: Number($("settingLongInterval").value || 4),
        alarmRepeat: Number($("settingAlarmRepeat").value || 3),
        focusVolume: Number($("settingFocusVolume").value || 100),
        autoStartBreaks: $("settingAutoBreaks").checked,
        autoStartPomodoros: $("settingAutoPomos").checked,
        autoCheckTasks: $("settingAutoCheck").checked,
        checkToBottom: $("settingCheckBottom").checked,
        whiteNoiseUrl: $("settingWhiteNoiseUrl").value.trim(),
      };
    }

    async function afterSessionStopped(session, { manual = false } = {}) {
      const settings = state.settings || {};
      if (session?.task?.id) {
        state.selectedTaskId = session.task.id;
        if (session.mode === "pomo" || session.mode === "stopwatch") {
          state.lastFocusTaskId = session.task.id;
        }
      }
      if (settings.autoCheckTasks && session?.mode === "pomo" && session?.task) {
        const done = (session.task.completedPomos || 0) >= (session.task.estimatedPomos || 0);
        if (done && !session.task.completedAt) {
          await api("/api/tasks/" + encodeURIComponent(session.task.id) + "/complete", {
            method: "POST",
            body: JSON.stringify({ completed: true }),
          });
        }
      }
      // Drift ended — prompt to resume pomo if one was paused
      if (session?.mode === "drift" && state._preDriftPausedTaskId) {
        $("resumePrompt").style.display = "";
      }
      if (!manual && settings.autoStartBreaks && session?.mode === "pomo") {
        const completed = session?.task?.completedPomos || 0;
        const interval = settings.longBreakInterval || 4;
        const nextMode = completed > 0 && completed % interval === 0 ? "long_break" : "short_break";
        await startMode(nextMode, "");
        return;
      }
      if (!manual && settings.autoStartPomodoros && (session?.mode === "short_break" || session?.mode === "long_break")) {
        await startMode("pomo", resolveTaskForFocusStart() || session.taskId || "");
      }
    }

    async function startMode(mode, taskId) {
      const resolvedTaskId = (mode === "pomo" || mode === "stopwatch") ? (taskId || resolveTaskForFocusStart()) : taskId;
      await api("/api/sessions/start", {
        method: "POST",
        body: JSON.stringify({
          mode,
          taskId: resolvedTaskId,
          plannedMinutes: minutesForMode(mode),
        }),
      });
      if (resolvedTaskId) {
        state.selectedTaskId = resolvedTaskId;
        state.lastFocusTaskId = resolvedTaskId;
      }
    }

    function resolveTaskForFocusStart() {
      const openTasks = state.tasks.filter((task) => isExecutableTask(task) && !task.completedAt && !task.hiddenAt && !isTaskParked(task));
      const selected = openTasks.find((task) => task.id === state.selectedTaskId);
      if (selected) return selected.id;
      const last = openTasks.find((task) => task.id === state.lastFocusTaskId);
      if (last) return last.id;
      return openTasks[0]?.id || "";
    }
