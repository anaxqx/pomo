    function qs(id) { return document.getElementById(id); }

    function isoDate(date) {
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, "0");
      const d = String(date.getDate()).padStart(2, "0");
      return y + "-" + m + "-" + d;
    }

    async function load() {
      const today = new Date();
      const to7 = isoDate(today);
      const from7 = isoDate(new Date(today.getTime() - 6 * 86400000));
      const from30 = isoDate(new Date(today.getTime() - 29 * 86400000));

      try {
        const [range7, tasks, patterns, todayStats, pauseReasons, energyFocus] = await Promise.all([
          fetch("/api/stats/range?from=" + from7 + "&to=" + to7).then((r) => r.json()),
          fetch("/api/tasks?includeCompleted=true").then((r) => r.json()),
          fetch("/api/stats/patterns").then((r) => r.json()),
          fetch("/api/stats/today").then((r) => r.json()),
          fetch("/api/stats/pause-reasons").then((r) => r.json()),
          fetch("/api/energy-focus?days=30").then((r) => r.json()).catch(() => null),
        ]);

        qs("statsSubtitle").textContent = from7 + " to " + to7;
        renderTodayBreakdown(todayStats);
        renderFocusBarChart(range7);
        renderRatioLineChart(range7);
        renderProjectsBars(tasks.tasks || []);
        renderHeatmap("peakHeatmap", patterns.peak_hour, "focusRatio", "#0f766e");
        renderHeatmap("driftHeatmap", patterns.drift_hotspot, "count", "#9333ea");
        renderPauseReasons(pauseReasons);
        renderEnergyFocus(energyFocus);
        renderNarratives(range7);
      } catch (err) {
        qs("statsError").textContent = "Failed to load stats: " + err.message;
        ["focusChart","ratioChart","projectsChart","peakHeatmap","driftHeatmap","distractionsInner","narrativesList"].forEach((id) => {
          qs(id).innerHTML = "<span class='muted'>No data.</span>";
        });
      }
    }

    function escapeHtml(s) {
      return String(s || "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
      }[c]));
    }

    function renderTodayBreakdown(d) {
      const el = qs("todayBreakdownInner");
      if (!d || !d.date) { el.innerHTML = "<span class='muted'>No data.</span>"; return; }
      const segments = [
        { label: "Focus (pomo)", min: d.pomoMinutes || 0, color: "#0f766e" },
        { label: "Stopwatch", min: d.stopwatchMinutes || 0, color: "#2563eb" },
        { label: "Meal", min: d.mealMinutes || 0, color: "#f97316" },
        { label: "Drift", min: d.driftMinutes || 0, color: "#9333ea" },
        { label: "Admin", min: d.adminMinutes || 0, color: "#6b7280" },
        { label: "Break", min: d.breakMinutes || 0, color: "#94a3b8" },
      ].filter((s) => s.min > 0);
      const total = d.totalLoggedMinutes || 1;
      const pomos = d.pomosCompleted || 0;
      let html = '<div style="font-size:14px;margin-bottom:10px">'
        + '<strong>' + d.focusMinutes + ' min focus</strong>'
        + (pomos ? ' · ' + pomos + ' pomos' : '')
        + ' · ' + total + ' min total logged'
        + '</div>';
      if (segments.length) {
        html += '<div style="display:flex;height:16px;border-radius:6px;overflow:hidden;gap:2px;margin-bottom:10px">';
        for (const s of segments) {
          const pct = Math.max(1, Math.round((s.min / total) * 100));
          html += '<div style="flex:' + s.min + ';background:' + s.color + ';min-width:4px" title="' + s.label + ': ' + s.min + 'm"></div>';
        }
        html += '</div>';
        html += '<div style="display:flex;flex-wrap:wrap;gap:8px 16px">';
        for (const s of segments) {
          html += '<span style="font-size:13px"><span style="display:inline-block;width:10px;height:10px;background:' + s.color + ';border-radius:2px;margin-right:4px"></span>' + s.label + ' ' + s.min + 'm</span>';
        }
        html += '</div>';
      } else {
        html += '<span class="muted">No sessions logged yet today.</span>';
      }
      el.innerHTML = html;
    }

    function renderPauseReasons(data) {
      const el = qs("distractionsInner");
      const reasons = (data && data.reasons) || [];
      if (!reasons.length) {
        el.innerHTML = "<span class='muted'>No pause reasons recorded yet. When you pause a session, pick a reason from the bar that appears.</span>";
        return;
      }
      const LABELS = { interrupted: "Interrupted", distracted: "Distracted", blocked: "Blocked", physical: "Physical need", task_switch: "Task switch" };
      const COLORS = { interrupted: "#f97316", distracted: "#9333ea", blocked: "#ef4444", physical: "#06b6d4", task_switch: "#eab308" };
      const total = reasons.reduce((s, r) => s + (r.count || 0), 0);
      let html = '<div style="display:flex;height:14px;border-radius:5px;overflow:hidden;gap:2px;margin-bottom:10px">';
      for (const r of reasons) {
        const c = COLORS[r.pause_reason] || "#94a3b8";
        html += '<div style="flex:' + r.count + ';background:' + c + ';min-width:4px" title="' + (LABELS[r.pause_reason] || r.pause_reason) + ': ' + r.count + '"></div>';
      }
      html += '</div><div style="display:flex;flex-wrap:wrap;gap:8px 16px">';
      for (const r of reasons) {
        const c = COLORS[r.pause_reason] || "#94a3b8";
        const label = LABELS[r.pause_reason] || r.pause_reason;
        const pct = Math.round((r.count / total) * 100);
        html += '<span style="font-size:13px"><span style="display:inline-block;width:10px;height:10px;background:' + c + ';border-radius:2px;margin-right:4px"></span>' + label + ' ' + r.count + ' (' + pct + '%)</span>';
      }
      html += '</div>';
      el.innerHTML = html;
    }

    function renderEnergyFocus(data) {
      const el = qs("energyFocusInner");
      if (!el) return;
      if (!data || !data.pairedDays) {
        el.innerHTML = "<span class='muted'>Not enough data yet — check in your energy (Low/Okay/High) on days you work and this will show what each level is worth in focus time.</span>";
        return;
      }
      const LABELS = { low: "Low", medium: "Okay", high: "High" };
      const COLORS = { low: "#dc2626", medium: "#d97706", high: "#16a34a" };
      const levels = ["high", "medium", "low"].filter((level) => data.byLevel[level]?.days);
      const maxAvg = Math.max(...levels.map((level) => data.byLevel[level].avgFocusMinutes || 0), 1);
      let html = "";
      for (const level of levels) {
        const info = data.byLevel[level];
        const width = Math.max(3, Math.round(((info.avgFocusMinutes || 0) / maxAvg) * 100));
        const hours = ((info.avgFocusMinutes || 0) / 60).toFixed(1);
        html += '<div style="display:flex;align-items:center;gap:8px;margin:6px 0;font-size:13px">'
          + '<span style="width:44px;color:' + COLORS[level] + ';font-weight:650">' + LABELS[level] + '</span>'
          + '<div style="flex:1;background:#eef1f0;border-radius:4px;height:16px;overflow:hidden">'
          + '<div style="width:' + width + '%;height:100%;background:' + COLORS[level] + ';opacity:.85"></div></div>'
          + '<span style="width:110px;text-align:right">' + hours + 'h avg · ' + info.days + 'd</span>'
          + '</div>';
      }
      const high = data.byLevel.high, low = data.byLevel.low;
      if (high?.avgFocusMinutes != null && low?.avgFocusMinutes != null && high.days >= 2 && low.days >= 2) {
        const ratio = low.avgFocusMinutes > 0 ? (high.avgFocusMinutes / low.avgFocusMinutes).toFixed(1) : "∞";
        html += '<div class="muted" style="font-size:12px;margin-top:6px">High-energy days produce ' + ratio + '× the focus of low-energy days — protecting sleep and recovery is a productivity strategy, not a break from one.</div>';
      } else {
        html += '<div class="muted" style="font-size:12px;margin-top:6px">Based on ' + data.pairedDays + ' day(s) with both an energy check-in and tracked focus. More check-ins → better guidance.</div>';
      }
      el.innerHTML = html;
    }

    function renderNarratives(rows) {
      const el = qs("narrativesList");
      const annotated = (rows || []).filter((r) => r && r.narrative && r.narrative.trim());
      if (!annotated.length) {
        el.innerHTML = "<span class='muted'>No narratives yet. The agent can add notes here.</span>";
        return;
      }
      annotated.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      el.innerHTML = annotated.map((r) =>
        '<div style="margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid var(--line)">'
        + '<div class="muted" style="margin-bottom:4px">' + escapeHtml(r.date) + '</div>'
        + '<div>' + escapeHtml(r.narrative) + '</div>'
        + '</div>'
      ).join("");
    }

    function renderFocusBarChart(rows) {
      const el = qs("focusChart");
      if (!rows || !rows.length) { el.innerHTML = "<span class='muted'>No data.</span>"; return; }
      const maxVal = Math.max(1, ...rows.map((r) => r.focusMinutes || 0));
      const W = 360, H = 200, pad = 36, barW = Math.floor((W - pad) / rows.length) - 4;
      let svg = '<svg width="100%" viewBox="0 0 ' + W + ' ' + (H + 28) + '" style="display:block">';
      // y-axis label
      svg += '<text x="0" y="10" font-size="10" fill="#64748b">' + maxVal + 'm</text>';
      rows.forEach((row, i) => {
        const val = row.focusMinutes || 0;
        const bh = Math.max(2, Math.round((val / maxVal) * H));
        const x = pad + i * (barW + 4);
        const y = H - bh;
        svg += '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + bh + '" fill="#0f766e" rx="3"/>';
        svg += '<text x="' + (x + barW / 2) + '" y="' + (H + 14) + '" font-size="9" fill="#64748b" text-anchor="middle">' + (row.date || "").slice(5) + '</text>';
        if (val > 0) {
          svg += '<text x="' + (x + barW / 2) + '" y="' + (y - 3) + '" font-size="9" fill="#1e293b" text-anchor="middle">' + val + '</text>';
        }
      });
      svg += '</svg>';
      el.innerHTML = svg;
    }

    function renderRatioLineChart(rows) {
      const el = qs("ratioChart");
      if (!rows || !rows.length) { el.innerHTML = "<span class='muted'>No data.</span>"; return; }
      const W = 360, H = 160, pad = 36;
      const n = rows.length;
      const xStep = n > 1 ? (W - pad) / (n - 1) : (W - pad);
      let svg = '<svg width="100%" viewBox="0 0 ' + W + ' ' + (H + 28) + '" style="display:block">';
      svg += '<text x="0" y="10" font-size="10" fill="#64748b">100%</text>';
      svg += '<text x="0" y="' + (H / 2 + 4) + '" font-size="10" fill="#64748b">50%</text>';
      // grid lines
      svg += '<line x1="' + pad + '" y1="0" x2="' + pad + '" y2="' + H + '" stroke="#e5e7eb" stroke-width="1"/>';
      svg += '<line x1="' + pad + '" y1="' + Math.round(H / 2) + '" x2="' + W + '" y2="' + Math.round(H / 2) + '" stroke="#e5e7eb" stroke-width="1" stroke-dasharray="4"/>';
      // polyline
      const points = rows.map((row, i) => {
        const ratio = Math.max(0, Math.min(1, row.focusRatio || 0));
        const x = pad + i * xStep;
        const y = H - ratio * H;
        return x + "," + y;
      }).join(" ");
      svg += '<polyline points="' + points + '" fill="none" stroke="#2563eb" stroke-width="2" stroke-linejoin="round"/>';
      rows.forEach((row, i) => {
        const ratio = Math.max(0, Math.min(1, row.focusRatio || 0));
        const x = pad + i * xStep;
        const y = H - ratio * H;
        svg += '<circle cx="' + x + '" cy="' + y + '" r="3" fill="#2563eb"/>';
        svg += '<text x="' + x + '" y="' + (H + 14) + '" font-size="9" fill="#64748b" text-anchor="middle">' + (row.date || "").slice(5) + '</text>';
      });
      svg += '</svg>';
      el.innerHTML = svg;
    }

    function renderProjectsBars(tasks) {
      const el = qs("projectsChart");
      if (!tasks || !tasks.length) { el.innerHTML = "<span class='muted'>No data.</span>"; return; }
      // Aggregate by project using task completedMinutes
      const byProject = {};
      for (const task of tasks) {
        const projectName = task.project?.name || "No project";
        byProject[projectName] = (byProject[projectName] || 0) + (task.completedMinutes || 0);
      }
      const sorted = Object.entries(byProject).filter(([,m]) => m > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);
      if (!sorted.length) { el.innerHTML = "<span class='muted'>No logged minutes yet.</span>"; return; }
      const maxVal = Math.max(1, sorted[0][1]);
      const rowH = 28, W = 480, labelW = 120;
      const H = sorted.length * rowH;
      let svg = '<svg width="100%" viewBox="0 0 ' + W + ' ' + H + '" style="display:block">';
      sorted.forEach(([name, minutes], i) => {
        const bw = Math.max(4, Math.round((minutes / maxVal) * (W - labelW - 60)));
        const y = i * rowH;
        svg += '<text x="' + (labelW - 6) + '" y="' + (y + rowH / 2 + 4) + '" font-size="11" fill="#1e293b" text-anchor="end">' + name.slice(0, 16) + '</text>';
        svg += '<rect x="' + labelW + '" y="' + (y + 6) + '" width="' + bw + '" height="' + (rowH - 12) + '" fill="#0f766e" rx="3"/>';
        svg += '<text x="' + (labelW + bw + 5) + '" y="' + (y + rowH / 2 + 4) + '" font-size="10" fill="#64748b">' + minutes + 'm</text>';
      });
      svg += '</svg>';
      el.innerHTML = svg;
    }

    function renderHeatmap(containerId, patternData, field, color) {
      const el = qs(containerId);
      if (!patternData || !patternData.byHour) { el.innerHTML = "<span class='muted'>No pattern data yet.</span>"; return; }
      const byHour = patternData.byHour;
      const maxVal = Math.max(0.001, ...byHour.map((h) => h[field] || 0));
      const boxW = 24, boxH = 32, cols = 12;
      const rows = 2, W = cols * (boxW + 2), H = rows * (boxH + 4) + 16;
      let svg = '<svg width="100%" viewBox="0 0 ' + W + ' ' + H + '" style="display:block;max-width:380px">';
      for (let hour = 0; hour < 24; hour++) {
        const col = hour % cols;
        const row = Math.floor(hour / cols);
        const x = col * (boxW + 2);
        const y = row * (boxH + 4);
        const entry = byHour.find((h) => h.hour === hour);
        const val = entry ? (entry[field] || 0) : 0;
        const alpha = Math.round((val / maxVal) * 200);
        const fill = color + Math.max(16, alpha).toString(16).padStart(2, "0");
        svg += '<rect x="' + x + '" y="' + y + '" width="' + boxW + '" height="' + boxH + '" fill="' + fill + '" rx="3"/>';
        svg += '<text x="' + (x + boxW / 2) + '" y="' + (y + 13) + '" font-size="9" fill="#334155" text-anchor="middle">' + String(hour).padStart(2, "0") + '</text>';
        if (val > 0) {
          svg += '<text x="' + (x + boxW / 2) + '" y="' + (y + 25) + '" font-size="8" fill="#334155" text-anchor="middle">' + Math.round(val * 100) + '%</text>';
        }
      }
      svg += '</svg>';
      el.innerHTML = svg;
    }

    load();
