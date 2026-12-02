// ====================================================================
// WG Board – Wochenplanung (reine Logik, kein DOM)
// Kalenderwoche: Montag–Sonntag. Woche 0 = 1. Januar 2024 (Montag).
// ====================================================================

(function (root) {
  const MS_DAY = 86400000;
  const ORIGIN_MONDAY = new Date(2024, 0, 1);
  const HORIZON_WEEKS = 12;
  const FORWARD_WEEKS = 8;

  function intervalWeeks(cycleDays) {
    return Math.max(1, Math.round(Number(cycleDays) / 7));
  }

  function mondayOf(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const day = d.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff);
    return d;
  }

  function addDays(date, n) {
    const d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
  }

  function daysBetween(a, b) {
    const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
    const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((utcB - utcA) / MS_DAY);
  }

  function toDateStr(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function parseDateStr(s) {
    if (!s) return null;
    const part = String(s).slice(0, 10);
    const bits = part.split("-").map(Number);
    if (bits.length !== 3 || bits.some((n) => Number.isNaN(n))) return null;
    return new Date(bits[0], bits[1] - 1, bits[2]);
  }

  function weekIndexFromMonday(monday) {
    return Math.round(daysBetween(ORIGIN_MONDAY, monday) / 7);
  }

  function mondayFromWeekIndex(index) {
    return addDays(ORIGIN_MONDAY, index * 7);
  }

  function currentMonday(now) {
    return mondayOf(now || new Date());
  }

  function currentWeekIndex(now) {
    return weekIndexFromMonday(currentMonday(now));
  }

  function normalizedPhase(task) {
    const iv = intervalWeeks(task.cycle_days);
    const raw = Number(task.phase_week);
    const phase = Number.isFinite(raw) ? raw : 0;
    return ((phase % iv) + iv) % iv;
  }

  function isDueInWeek(task, w) {
    const iv = intervalWeeks(task.cycle_days);
    return ((w % iv) + iv) % iv === normalizedPhase(task);
  }

  function lastDueWeekIndex(task, weekIndex) {
    const iv = intervalWeeks(task.cycle_days);
    const phase = normalizedPhase(task);
    const mod = ((weekIndex % iv) + iv) % iv;
    const delta = (mod - phase + iv) % iv;
    return weekIndex - delta;
  }

  function nextDueWeekIndex(task, fromWeekInclusive) {
    if (isDueInWeek(task, fromWeekInclusive)) return fromWeekInclusive;
    return lastDueWeekIndex(task, fromWeekInclusive) + intervalWeeks(task.cycle_days);
  }

  function weeklyTotals(tasks, startWeek, horizon) {
    const totals = new Array(horizon).fill(0);
    tasks.forEach((t) => {
      const pts = Number(t.points) || 0;
      for (let i = 0; i < horizon; i++) {
        if (isDueInWeek(t, startWeek + i)) totals[i] += pts;
      }
    });
    return totals;
  }

  function variance(arr) {
    if (!arr.length) return 0;
    const mean = arr.reduce((s, x) => s + x, 0) / arr.length;
    return arr.reduce((s, x) => s + (x - mean) * (x - mean), 0) / arr.length;
  }

  function flattenScore(totals) {
    return variance(totals) * 1000 + Math.max.apply(null, totals.concat([0]));
  }

  function choosePhases(tasks, startWeekIndex, horizonWeeks) {
    const horizon = horizonWeeks || HORIZON_WEEKS;
    const ordered = (tasks || []).slice().sort((a, b) => {
      const pd = (Number(b.points) || 0) - (Number(a.points) || 0);
      if (pd) return pd;
      const id = intervalWeeks(b.cycle_days) - intervalWeeks(a.cycle_days);
      if (id) return id;
      return String(a.id).localeCompare(String(b.id));
    });
    const placed = [];
    const phases = {};
    ordered.forEach((task) => {
      const iv = intervalWeeks(task.cycle_days);
      let bestPhase = 0;
      let bestScore = Infinity;
      for (let p = 0; p < iv; p++) {
        const trial = placed.concat([{ ...task, phase_week: p }]);
        const score = flattenScore(weeklyTotals(trial, startWeekIndex, horizon));
        if (score < bestScore - 1e-9) {
          bestScore = score;
          bestPhase = p;
        }
      }
      phases[task.id] = bestPhase;
      placed.push({ ...task, phase_week: bestPhase });
    });
    return { phases, tasks: placed };
  }

  function quotaWeights(members) {
    const list = members || [];
    const sum = list.reduce((s, m) => s + Number(m.quota_percent), 0);
    if (!list.length) return {};
    if (sum <= 0) {
      const eq = 1 / list.length;
      return Object.fromEntries(list.map((m) => [m.id, eq]));
    }
    return Object.fromEntries(list.map((m) => [m.id, Number(m.quota_percent) / sum]));
  }

  function teamIds(task, members) {
    const ids = task.assigned_member_ids;
    const all = (members || []).map((m) => m.id);
    if (!ids || !ids.length) return all;
    const set = new Set(ids);
    const eligible = all.filter((id) => set.has(id));
    return eligible.length ? eligible : all;
  }

  function dueTasks(tasks, w) {
    return (tasks || [])
      .filter((t) => isDueInWeek(t, w))
      .sort((a, b) => {
        const pd = (Number(b.points) || 0) - (Number(a.points) || 0);
        if (pd) return pd;
        return String(a.id).localeCompare(String(b.id));
      });
  }

  function pickMember(eligibleIds, assignedThisWeek, debt, target) {
    let bestId = eligibleIds[0];
    let bestLoad = Infinity;
    let bestWeek = Infinity;
    eligibleIds.forEach((id) => {
      const weekLoad = assignedThisWeek[id] || 0;
      const load = weekLoad + (debt[id] || 0) - (target[id] || 0);
      if (
        load < bestLoad - 1e-9 ||
        (Math.abs(load - bestLoad) < 1e-9 && (weekLoad < bestWeek || (weekLoad === bestWeek && String(id) < String(bestId))))
      ) {
        bestId = id;
        bestLoad = load;
        bestWeek = weekLoad;
      }
    });
    return bestId;
  }

  function replayDebt(members, weights, pastAssignments, originMonday, beforeWeekIndex) {
    const debt = Object.fromEntries((members || []).map((m) => [m.id, 0]));
    const byWeek = {};
    (pastAssignments || []).forEach((row) => {
      const monday = parseDateStr(row.week_start);
      if (!monday) return;
      const w = weekIndexFromMonday(monday);
      if (w >= beforeWeekIndex) return;
      if (!byWeek[w]) byWeek[w] = [];
      byWeek[w].push(row);
    });
    Object.keys(byWeek)
      .map(Number)
      .sort((a, b) => a - b)
      .forEach((w) => {
        const rows = byWeek[w];
        const weekTotal = rows.reduce((s, r) => s + (Number(r.points) || 0), 0);
        rows.forEach((r) => {
          if (r.member_id && debt[r.member_id] !== undefined) {
            debt[r.member_id] += Number(r.points) || 0;
          }
        });
        (members || []).forEach((m) => {
          debt[m.id] -= weekTotal * (weights[m.id] || 0);
        });
      });
    return debt;
  }

  function assignRange(opts) {
    const tasks = opts.tasks || [];
    const members = opts.members || [];
    const startWeekIndex = opts.startWeekIndex;
    const weekCount = opts.weekCount || FORWARD_WEEKS;
    const pastAssignments = opts.pastAssignments || [];
    const wgId = opts.wgId || null;
    if (!members.length) return [];

    const weights = quotaWeights(members);
    const debt = replayDebt(members, weights, pastAssignments, ORIGIN_MONDAY, startWeekIndex);
    const results = [];

    for (let i = 0; i < weekCount; i++) {
      const w = startWeekIndex + i;
      const weekStart = toDateStr(mondayFromWeekIndex(w));
      const due = dueTasks(tasks, w);
      const weekTotal = due.reduce((s, t) => s + (Number(t.points) || 0), 0);
      const target = Object.fromEntries(members.map((m) => [m.id, weekTotal * (weights[m.id] || 0)]));
      const assignedThisWeek = Object.fromEntries(members.map((m) => [m.id, 0]));

      due.forEach((task) => {
        const eligible = teamIds(task, members);
        if (!eligible.length) return;
        const memberId = pickMember(eligible, assignedThisWeek, debt, target);
        const pts = Number(task.points) || 0;
        assignedThisWeek[memberId] += pts;
        const row = {
          week_start: weekStart,
          task_id: task.id,
          member_id: memberId,
          points: pts,
        };
        if (wgId) row.wg_id = wgId;
        results.push(row);
      });

      members.forEach((m) => {
        debt[m.id] = (debt[m.id] || 0) + (assignedThisWeek[m.id] || 0) - (target[m.id] || 0);
      });
    }
    return results;
  }

  function assignmentForTask(assignments, taskId, weekStartStr) {
    return (assignments || []).find(
      (a) => a.task_id === taskId && String(a.week_start).slice(0, 10) === weekStartStr
    );
  }

  function weekLoadByMember(assignments, weekStartStr, members) {
    const map = Object.fromEntries((members || []).map((m) => [m.id, 0]));
    (assignments || []).forEach((a) => {
      if (String(a.week_start).slice(0, 10) !== weekStartStr) return;
      if (map[a.member_id] === undefined) map[a.member_id] = 0;
      map[a.member_id] += Number(a.points) || 0;
    });
    return map;
  }

  function doneInWeek(task, weekMonday) {
    if (!task.last_done_at) return false;
    const done = new Date(task.last_done_at);
    return done.getTime() >= weekMonday.getTime();
  }

  function taskScheduleStatus(task, now) {
    const today = now || new Date();
    const curMon = currentMonday(today);
    const curW = weekIndexFromMonday(curMon);
    const lastDueW = lastDueWeekIndex(task, curW);
    const lastDueMon = mondayFromWeekIndex(lastDueW);
    const deadline = addDays(lastDueMon, 7);
    const doneLast = doneInWeek(task, lastDueMon);

    if (!doneLast) {
      const remainingMs = deadline.getTime() - today.getTime();
      return {
        overdue: remainingMs < 0,
        remainingMs,
        remainingDays: remainingMs / MS_DAY,
        fractionRemaining: Math.max(0, Math.min(1, remainingMs / (7 * MS_DAY))),
        dueWeekIndex: lastDueW,
        dueMonday: lastDueMon,
        dueThisWeek: lastDueW === curW,
      };
    }

    const nextW = lastDueW + intervalWeeks(task.cycle_days);
    const nextMon = mondayFromWeekIndex(nextW);
    const nextDeadline = addDays(nextMon, 7);
    const remainingMs = nextDeadline.getTime() - today.getTime();
    return {
      overdue: false,
      remainingMs,
      remainingDays: remainingMs / MS_DAY,
      fractionRemaining: Math.max(0, Math.min(1, remainingMs / (7 * MS_DAY))),
      dueWeekIndex: nextW,
      dueMonday: nextMon,
      dueThisWeek: false,
    };
  }

  root.WGSchedule = {
    ORIGIN_MONDAY,
    HORIZON_WEEKS,
    FORWARD_WEEKS,
    intervalWeeks,
    mondayOf,
    addDays,
    toDateStr,
    parseDateStr,
    weekIndexFromMonday,
    mondayFromWeekIndex,
    currentMonday,
    currentWeekIndex,
    isDueInWeek,
    lastDueWeekIndex,
    nextDueWeekIndex,
    choosePhases,
    dueTasks,
    assignRange,
    assignmentForTask,
    weekLoadByMember,
    taskScheduleStatus,
    doneInWeek,
  };
})(typeof window !== "undefined" ? window : globalThis);
