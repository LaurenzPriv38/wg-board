// ====================================================================
// WG Board - App Logic
// ====================================================================

const LS = {
  wgId: "wgb_wgId",
  wgCode: "wgb_wgCode",
  wgName: "wgb_wgName",
  memberId: "wgb_memberId",
};

let sb = null;
let state = {
  wg: null,
  members: [],
  tasks: [],
  completions: [],
  weeklyAssignments: [],
  me: null,
  homeFilter: "all",
};
let quotaInteracting = false; // true solange ein Soll-Anteil-Regler aktiv bedient wird
let planSyncing = false;
let realtimeReady = false;

// ---------------- INIT ----------------

function initSupabase() {
  if (!window.SUPABASE_URL || window.SUPABASE_URL.includes("DEIN-PROJEKT")) {
    showToast("⚠️ Bitte zuerst config.js mit deinen Supabase-Daten ausfüllen.");
    return false;
  }
  sb = window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY);
  return true;
}

async function boot() {
  if (!initSupabase()) return;

  const wgId = localStorage.getItem(LS.wgId);
  if (!wgId) {
    showScreen("onboarding");
    return;
  }

  state.wg = {
    id: wgId,
    code: localStorage.getItem(LS.wgCode),
    name: localStorage.getItem(LS.wgName),
  };

  await loadData();
  await ensureWeeklyPlan();

  const memberId = localStorage.getItem(LS.memberId);
  const meStillExists = state.members.find((m) => m.id === memberId);

  if (meStillExists) {
    state.me = meStillExists;
    enterApp();
  } else {
    renderProfilePicker();
    showScreen("pickProfile");
  }

  subscribeRealtime();
}

function showScreen(name) {
  document.getElementById("onboarding").classList.remove("show");
  document.getElementById("pickProfile").classList.remove("show");
  document.getElementById("app").classList.remove("show");
  if (name === "onboarding") document.getElementById("onboarding").classList.add("show");
  if (name === "pickProfile") document.getElementById("pickProfile").classList.add("show");
  if (name === "app") document.getElementById("app").classList.add("show");
}

async function enterApp() {
  document.getElementById("wgNameLabel").textContent = state.wg.name || "WG";
  document.getElementById("meLabel").textContent = state.me ? "👤 " + state.me.name : "";
  document.getElementById("wgCodeBox").textContent = state.wg.code;
  showScreen("app");
  subscribeRealtime();
  await ensureWeeklyPlan();
  renderAll();
}

// ---------------- DATA LOADING ----------------

async function loadData() {
  const [membersRes, tasksRes] = await Promise.all([
    sb.from("members").select("*").eq("wg_id", state.wg.id).order("created_at"),
    sb.from("tasks").select("*").eq("wg_id", state.wg.id).order("created_at"),
  ]);
  state.members = membersRes.data || [];
  state.tasks = tasksRes.data || [];

  // Verlauf (completions) hat keine eigene wg_id-Spalte, daher über die
  // Aufgaben-IDs dieser WG filtern.
  const taskIds = state.tasks.map((t) => t.id);
  if (taskIds.length > 0) {
    const { data: completionsData } = await sb
      .from("completions")
      .select("*")
      .in("task_id", taskIds)
      .order("completed_at", { ascending: false });
    state.completions = completionsData || [];
  } else {
    state.completions = [];
  }

  await loadWeeklyAssignments();
}

async function loadWeeklyAssignments() {
  state.weeklyAssignments = state.weeklyAssignments || [];
  if (!window.WGSchedule || !state.wg) return;
  const S = window.WGSchedule;
  const from = S.toDateStr(S.addDays(S.currentMonday(), -16 * 7));
  const to = S.toDateStr(S.addDays(S.currentMonday(), S.FORWARD_WEEKS * 7));
  const { data, error } = await sb
    .from("weekly_assignments")
    .select("*")
    .eq("wg_id", state.wg.id)
    .gte("week_start", from)
    .lte("week_start", to);
  if (error) {
    // Tabelle fehlt noch (Migration nicht ausgeführt) – lokal weiterarbeiten
    return;
  }
  state.weeklyAssignments = data || [];
}

function assignmentKey(row) {
  return String(row.week_start).slice(0, 10) + "|" + row.task_id;
}

async function ensureWeeklyPlan() {
  if (!state.wg || !window.WGSchedule) return;
  const S = window.WGSchedule;
  const curW = S.currentWeekIndex();
  const curMon = S.toDateStr(S.currentMonday());
  const { phases } = S.choosePhases(state.tasks, curW);
  const phaseUpdates = [];
  state.tasks.forEach((t) => {
    const next = phases[t.id];
    if (next === undefined) return;
    if (Number(t.phase_week) !== next) phaseUpdates.push({ id: t.id, phase_week: next });
    t.phase_week = next;
  });

  const desired = S.assignRange({
    tasks: state.tasks,
    members: state.members,
    startWeekIndex: curW,
    weekCount: S.FORWARD_WEEKS,
    pastAssignments: state.weeklyAssignments,
    wgId: state.wg.id,
  });

  const existingFuture = (state.weeklyAssignments || []).filter(
    (a) => String(a.week_start).slice(0, 10) >= curMon
  );
  const desiredMap = {};
  desired.forEach((d) => {
    desiredMap[assignmentKey(d)] = d;
  });
  const existingMap = {};
  existingFuture.forEach((e) => {
    existingMap[assignmentKey(e)] = e;
  });
  const toUpsert = desired.filter((d) => {
    const e = existingMap[assignmentKey(d)];
    return !e || e.member_id !== d.member_id || Number(e.points) !== Number(d.points);
  });
  const toDelete = existingFuture.filter((e) => !desiredMap[assignmentKey(e)]);

  if (!phaseUpdates.length && !toUpsert.length && !toDelete.length) {
    if (!state.weeklyAssignments.length && desired.length) {
      state.weeklyAssignments = desired;
    }
    return;
  }

  planSyncing = true;
  try {
    for (const u of phaseUpdates) {
      const { error } = await sb.from("tasks").update({ phase_week: u.phase_week }).eq("id", u.id);
      if (error && String(error.message || "").includes("phase_week")) {
        showToast("Bitte die SQL-Migration für den Wochenplan in Supabase ausführen.");
        state.weeklyAssignments = (state.weeklyAssignments || [])
          .filter((a) => String(a.week_start).slice(0, 10) < curMon)
          .concat(desired);
        return;
      }
    }
    if (toUpsert.length) {
      const { error } = await sb.from("weekly_assignments").upsert(toUpsert, { onConflict: "week_start,task_id" });
      if (error) {
        state.weeklyAssignments = (state.weeklyAssignments || [])
          .filter((a) => String(a.week_start).slice(0, 10) < curMon)
          .concat(desired);
        return;
      }
    }
    for (const row of toDelete) {
      await sb
        .from("weekly_assignments")
        .delete()
        .eq("week_start", String(row.week_start).slice(0, 10))
        .eq("task_id", row.task_id);
    }
    await loadWeeklyAssignments();
  } finally {
    planSyncing = false;
  }
}

async function refreshApp(recomputePlan) {
  await loadData();
  if (recomputePlan) await ensureWeeklyPlan();
  const meRefresh = state.members.find((m) => m.id === (state.me && state.me.id));
  if (meRefresh) state.me = meRefresh;
  renderAll();
}

function subscribeRealtime() {
  if (realtimeReady || !sb || !state.wg) return;
  realtimeReady = true;
  sb.channel("wg_" + state.wg.id)
    .on("postgres_changes", { event: "*", schema: "public", table: "members", filter: "wg_id=eq." + state.wg.id }, onRemoteChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "tasks", filter: "wg_id=eq." + state.wg.id }, onRemoteChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "weekly_assignments", filter: "wg_id=eq." + state.wg.id }, onAssignmentRemoteChange)
    .subscribe();
}

async function onRemoteChange() {
  if (planSyncing) return;
  await refreshApp(true);
}

async function onAssignmentRemoteChange() {
  if (planSyncing) return;
  await refreshApp(false);
}

// ---------------- ONBOARDING ----------------

function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

async function createWg() {
  const name = document.getElementById("newWgName").value.trim();
  if (!name) return setOnboardError("Bitte einen WG-Namen eingeben.");
  const code = randomCode();

  const { data, error } = await sb.from("wgs").insert({ name, code }).select().single();
  if (error) return setOnboardError("Fehler beim Erstellen: " + error.message);

  persistWg(data);
  state.members = [];
  state.tasks = [];
  state.weeklyAssignments = [];
  renderProfilePicker();
  showScreen("pickProfile");
}

async function joinWg() {
  const code = document.getElementById("joinCode").value.trim().toUpperCase();
  if (!code) return setOnboardError("Bitte einen Code eingeben.");

  const { data, error } = await sb.from("wgs").select("*").eq("code", code).maybeSingle();
  if (error || !data) return setOnboardError("Diese WG wurde nicht gefunden. Code prüfen.");

  persistWg(data);
  await loadData();
  renderProfilePicker();
  showScreen("pickProfile");
}

function persistWg(wgRow) {
  state.wg = wgRow;
  localStorage.setItem(LS.wgId, wgRow.id);
  localStorage.setItem(LS.wgCode, wgRow.code);
  localStorage.setItem(LS.wgName, wgRow.name);
  setOnboardError("");
}

function setOnboardError(msg) {
  document.getElementById("onboardError").textContent = msg;
}

// ---------------- PROFILE PICKER ----------------

function renderProfilePicker() {
  const list = document.getElementById("profileList");
  list.innerHTML = "";
  state.members.forEach((m) => {
    const el = document.createElement("div");
    el.className = "profile-pill";
    el.innerHTML = `<div class="profile-pill-left"><div class="avatar">${initials(m.name)}</div>${escapeHtml(m.name)}</div><span>›</span>`;
    el.onclick = () => selectProfile(m);
    list.appendChild(el);
  });
}

function initials(name) {
  return (name || "?").trim().slice(0, 2).toUpperCase();
}

function selectProfile(member) {
  state.me = member;
  localStorage.setItem(LS.memberId, member.id);
  enterApp();
}

async function addMemberOnboard() {
  const name = document.getElementById("newMemberName").value.trim();
  if (!name) return;
  const { data, error } = await sb
    .from("members")
    .insert({ wg_id: state.wg.id, name, quota_percent: 100, points: 0 })
    .select()
    .single();
  if (error) return showToast("Fehler: " + error.message);
  state.members.push(data);
  document.getElementById("newMemberName").value = "";
  selectProfile(data);
}

// ---------------- RENDER: HOME ----------------

function renderAll() {
  renderLeaderboard();
  renderWeekSummary();
  renderFilterRow();
  renderHomeTaskList();
  renderTasksView();
  renderHistory();
  renderSettingsMembers();
  document.getElementById("wgCodeBox").textContent = state.wg.code;
  document.getElementById("wgNameLabel").textContent = state.wg.name;
  document.getElementById("meLabel").textContent = state.me ? "👤 " + state.me.name : "";
}

function renderLeaderboard() {
  const el = document.getElementById("leaderboard");
  el.innerHTML = "";
  if (state.members.length === 0) {
    el.innerHTML = '<p class="empty-state">Noch keine WG-Mitglieder. Füge sie in den Einstellungen hinzu.</p>';
    return;
  }

  const sorted = [...state.members].sort((a, b) => a.points - b.points);
  const maxPoints = Math.max(1, ...state.members.map((m) => m.points));
  const minPoints = Math.min(...state.members.map((m) => m.points));
  const totalPoints = state.members.reduce((s, m) => s + m.points, 0);

  sorted.forEach((m) => {
    const row = document.createElement("div");
    row.className = "member-row" + (m.points === minPoints ? " low-rank" : "");
    const pct = Math.round((m.points / maxPoints) * 100);
    const actualShare = totalPoints > 0 ? (m.points / totalPoints) * 100 : 0;
    const targetPct = Number(m.quota_percent);

    row.innerHTML = `
      <div class="member-row-top">
        <div class="member-name">${escapeHtml(m.name)} ${m.points === minPoints ? '<span class="member-badge">hinten</span>' : ""}</div>
        <div class="member-points"><b>${m.points}</b> Punkte</div>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width:0%" data-target="${pct}"></div></div>
      <div class="share-track">
        <div class="share-fill" style="width:0%" data-target="${actualShare}"></div>
        <div class="share-target-marker" style="left:${Math.min(99, targetPct)}%"></div>
      </div>
      <div class="share-label"><span>Ist-Anteil: ${Math.round(actualShare)}%</span><span>Soll: ${Math.round(targetPct)}%</span></div>
    `;
    el.appendChild(row);
  });

  requestAnimationFrame(() => {
    el.querySelectorAll(".bar-fill").forEach((bar) => {
      bar.style.width = bar.dataset.target + "%";
    });
    el.querySelectorAll(".share-fill").forEach((bar) => {
      bar.style.width = bar.dataset.target + "%";
    });
  });
}

function renderFilterRow() {
  const row = document.getElementById("filterRow");
  row.innerHTML = '<button class="chip' + (state.homeFilter === "all" ? " active" : "") + '" data-filter="all">Alle</button>';
  state.members.forEach((m) => {
    const b = document.createElement("button");
    b.className = "chip" + (state.homeFilter === m.id ? " active" : "");
    b.dataset.filter = m.id;
    b.textContent = m.name;
    row.appendChild(b);
  });
  row.querySelectorAll(".chip").forEach((chip) => {
    chip.onclick = () => {
      state.homeFilter = chip.dataset.filter;
      renderFilterRow();
      renderHomeTaskList();
    };
  });
}

function taskUrgency(task) {
  if (window.WGSchedule) return window.WGSchedule.taskScheduleStatus(task);
  const lastDone = new Date(task.last_done_at).getTime();
  const cycleMs = task.cycle_days * 86400000;
  const dueAt = lastDone + cycleMs;
  const remainingMs = dueAt - Date.now();
  const remainingDays = remainingMs / 86400000;
  const fractionRemaining = Math.max(0, Math.min(1, remainingMs / cycleMs));
  return { remainingMs, remainingDays, fractionRemaining, dueThisWeek: true };
}

function thisWeekStartStr() {
  if (!window.WGSchedule) return "";
  return window.WGSchedule.toDateStr(window.WGSchedule.currentMonday());
}

function dueWeekStartStr(task) {
  const u = taskUrgency(task);
  if (window.WGSchedule && u.dueMonday) {
    return window.WGSchedule.toDateStr(u.dueMonday);
  }
  return thisWeekStartStr();
}

function weekAssigneeId(task) {
  if (!window.WGSchedule) return null;
  const row = window.WGSchedule.assignmentForTask(
    state.weeklyAssignments,
    task.id,
    dueWeekStartStr(task)
  );
  return row ? row.member_id : null;
}

function weekHeading(u) {
  if (!window.WGSchedule || !u.dueMonday) return "Aufgaben";
  if (u.overdue) return "Überfällig";
  const curW = window.WGSchedule.currentWeekIndex();
  const w = window.WGSchedule.weekIndexFromMonday(u.dueMonday);
  const d = w - curW;
  if (d <= 0) return "Diese Woche";
  if (d === 1) return "Nächste Woche";
  const from = u.dueMonday.toLocaleDateString("de-DE", { day: "numeric", month: "short" });
  return "In " + d + " Wochen · ab " + from;
}

function renderWeekSummary() {
  const el = document.getElementById("weekSummary");
  if (!el) return;
  if (!window.WGSchedule || !state.tasks.length || !state.members.length) {
    el.className = "week-summary empty";
    el.innerHTML = "";
    return;
  }
  const S = window.WGSchedule;
  const weekStr = thisWeekStartStr();
  const loads = S.weekLoadByMember(state.weeklyAssignments, weekStr, state.members);
  const total = Object.values(loads).reduce((s, n) => s + n, 0);
  const parts = state.members
    .map((m) => escapeHtml(m.name) + " " + (loads[m.id] || 0))
    .join(" · ");
  el.className = "week-summary";
  el.innerHTML =
    '<div class="week-summary-title">Diese Woche: ' +
    total +
    " Punkte</div>" +
    '<div class="week-summary-row">' +
    (parts || "Noch keine Zuteilung") +
    "</div>";
}

function urgencyColor(remainingDays, overdue) {
  if (overdue) return "var(--danger)";
  const d = Math.round(remainingDays);
  if (d <= 1) return "var(--danger)"; // heute fällig oder noch 1 Tag
  if (d <= 2) return "var(--warn)"; // noch 2 Tage
  return "var(--ok)";
}

function urgencyLabel(u) {
  if (u.remainingMs < 0) {
    const daysOver = Math.round(-u.remainingDays);
    return `Überfällig seit ${daysOver} Tag${daysOver === 1 ? "" : "en"}`;
  }
  const d = Math.round(u.remainingDays);
  if (u.dueThisWeek) {
    if (d === 0) return "Heute fällig";
    return `Diese Woche · noch ${d} Tag${d === 1 ? "" : "e"}`;
  }
  return weekHeading(u);
}

function buildTaskCard(task, opts) {
  const forHome = opts && opts.forHome;
  const u = taskUrgency(task);
  const overdue = u.remainingMs < 0;
  const widthPct = Math.round(u.fractionRemaining * 100);
  const weekId = weekAssigneeId(task);
  const teamNames = task.assigned_member_ids && task.assigned_member_ids.length
    ? task.assigned_member_ids.map((id) => memberName(id)).join(", ")
    : "Alle";
  const weekName = weekId ? memberName(weekId) : teamNames;
  const doneThisWeek =
    window.WGSchedule &&
    u.dueThisWeek &&
    window.WGSchedule.doneInWeek(task, window.WGSchedule.currentMonday());
  const whenLabel = u.dueThisWeek || u.overdue ? "Zuständig" : weekHeading(u);
  const assigneeLine = forHome
    ? whenLabel + ": " + weekName
    : "Team: " + teamNames + (weekId ? " · " + weekHeading(u) + ": " + memberName(weekId) : "");

  const card = document.createElement("div");
  card.className = "task-card" + (doneThisWeek && u.dueThisWeek ? " done-week" : "");
  card.innerHTML = `
    <div class="task-top">
      <div class="task-title">${escapeHtml(task.title)}${doneThisWeek && u.dueThisWeek ? '<span class="task-done-badge">erledigt</span>' : ""}</div>
      <div class="task-points">${task.points} P.</div>
    </div>
    <div class="task-assignees">${escapeHtml(assigneeLine)}</div>
    <div class="urgency-track"><div class="urgency-fill" style="width:${overdue ? 100 : widthPct}%; background:${urgencyColor(u.remainingDays, overdue)}"></div></div>
    <div class="urgency-label" style="color:${urgencyColor(u.remainingDays, overdue)}">${urgencyLabel(u)}</div>
  `;
  card.onclick = () => openDetailModal(task);
  return card;
}

function sortByUrgency(tasks) {
  return [...tasks].sort((a, b) => taskUrgency(a).remainingMs - taskUrgency(b).remainingMs);
}

function renderHomeTaskList() {
  const el = document.getElementById("taskList");
  el.innerHTML = "";
  let tasks = state.tasks;
  if (state.homeFilter !== "all") {
    tasks = tasks.filter((t) => weekAssigneeId(t) === state.homeFilter);
  }
  tasks = sortByUrgency(tasks);
  if (tasks.length === 0) {
    el.innerHTML = '<p class="empty-state">Keine Aufgaben. Füge welche unter „Aktivitäten“ hinzu.</p>';
    return;
  }
  let lastHeading = null;
  tasks.forEach((t) => {
    const heading = weekHeading(taskUrgency(t));
    if (heading !== lastHeading) {
      lastHeading = heading;
      const h = document.createElement("div");
      h.className = "week-group-title";
      h.textContent = heading;
      el.appendChild(h);
    }
    el.appendChild(buildTaskCard(t, { forHome: true }));
  });
}

function renderTasksView() {
  const el = document.getElementById("allTaskList");
  el.innerHTML = "";
  const tasks = sortByUrgency(state.tasks);
  if (tasks.length === 0) {
    el.innerHTML = '<p class="empty-state">Noch keine Aufgaben erstellt.</p>';
    return;
  }
  tasks.forEach((t) => el.appendChild(buildTaskCard(t, { forHome: false })));
}

function memberName(id) {
  const m = state.members.find((x) => x.id === id);
  return m ? m.name : "Ehemaliges Mitglied";
}

function taskTitleById(id) {
  const t = state.tasks.find((x) => x.id === id);
  return t ? t.title : "(gelöschte Aufgabe)";
}

function formatDateTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function renderHistory() {
  const el = document.getElementById("historyList");
  if (!el) return;
  el.innerHTML = "";
  if (state.completions.length === 0) {
    el.innerHTML = '<p class="empty-state">Noch keine erledigten Aufgaben.</p>';
    return;
  }
  state.completions.forEach((c) => {
    const item = document.createElement("div");
    item.className = "history-item";
    item.innerHTML = `
      <div class="history-top">
        <span class="history-task">${escapeHtml(taskTitleById(c.task_id))}</span>
        <span class="history-points">+${c.points} P.</span>
      </div>
      <div class="history-meta">${escapeHtml(memberName(c.member_id))} · ${formatDateTime(c.completed_at)}</div>
    `;
    el.appendChild(item);
  });
}

// ---------------- NAV ----------------

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("view-" + btn.dataset.view).classList.add("active");
  };
});

document.getElementById("btnSwitchProfile").onclick = () => {
  localStorage.removeItem(LS.memberId);
  state.me = null;
  renderProfilePicker();
  showScreen("pickProfile");
};

// ---------------- TASK MODAL (create/edit) ----------------

let editingTaskId = null;
let selectedAssignees = new Set();

document.getElementById("cycleDaysSlider").oninput = (e) => {
  document.getElementById("cycleDaysLabel").textContent = e.target.value + " Tage";
};
document.getElementById("pointsSlider").oninput = (e) => {
  document.getElementById("pointsLabel").textContent = e.target.value;
};

function openTaskModal(task) {
  editingTaskId = task ? task.id : null;
  document.getElementById("taskModalTitle").textContent = task ? "Aufgabe bearbeiten" : "Neue Aufgabe";
  document.getElementById("taskTitle").value = task ? task.title : "";
  document.getElementById("taskDetails").value = task ? task.details || "" : "";
  const cycle = task ? task.cycle_days : 7;
  const points = task ? task.points : 20;
  document.getElementById("cycleDaysSlider").value = cycle;
  document.getElementById("cycleDaysLabel").textContent = cycle + " Tage";
  document.getElementById("pointsSlider").value = points;
  document.getElementById("pointsLabel").textContent = points;

  selectedAssignees = new Set(task && task.assigned_member_ids ? task.assigned_member_ids : []);
  renderAssigneeChips();

  document.getElementById("btnDeleteTask").classList.toggle("hidden", !task);
  document.getElementById("taskModal").classList.add("show");
}

function renderAssigneeChips() {
  const wrap = document.getElementById("assigneeChips");
  wrap.innerHTML = "";
  state.members.forEach((m) => {
    const chip = document.createElement("div");
    chip.className = "assignee-chip" + (selectedAssignees.has(m.id) ? " selected" : "");
    chip.textContent = m.name;
    chip.onclick = () => {
      if (selectedAssignees.has(m.id)) selectedAssignees.delete(m.id);
      else selectedAssignees.add(m.id);
      renderAssigneeChips();
    };
    wrap.appendChild(chip);
  });
}

function closeTaskModal() {
  document.getElementById("taskModal").classList.remove("show");
  editingTaskId = null;
}

document.getElementById("btnAddTask").onclick = () => openTaskModal(null);
document.getElementById("btnCancelTask").onclick = closeTaskModal;

document.getElementById("btnSaveTask").onclick = async () => {
  const title = document.getElementById("taskTitle").value.trim();
  if (!title) return showToast("Bitte einen Titel eingeben.");
  const payload = {
    title,
    details: document.getElementById("taskDetails").value.trim(),
    cycle_days: parseInt(document.getElementById("cycleDaysSlider").value, 10),
    points: parseInt(document.getElementById("pointsSlider").value, 10),
    assigned_member_ids: Array.from(selectedAssignees),
  };

  if (editingTaskId) {
    const { error } = await sb.from("tasks").update(payload).eq("id", editingTaskId);
    if (error) return showToast("Fehler: " + error.message);
  } else {
    payload.wg_id = state.wg.id;
    payload.last_done_at = window.WGSchedule
      ? window.WGSchedule.addDays(window.WGSchedule.currentMonday(), -1).toISOString()
      : new Date().toISOString();
    const { error } = await sb.from("tasks").insert(payload);
    if (error) return showToast("Fehler: " + error.message);
  }
  closeTaskModal();
  await refreshApp(true);
  showToast("Gespeichert ✓");
};

document.getElementById("btnDeleteTask").onclick = async () => {
  if (!editingTaskId) return;
  if (!confirm("Diese Aufgabe wirklich löschen?")) return;
  const { error } = await sb.from("tasks").delete().eq("id", editingTaskId);
  if (error) return showToast("Fehler: " + error.message);
  closeTaskModal();
  document.getElementById("detailModal").classList.remove("show");
  await refreshApp(true);
};

// ---------------- DETAIL MODAL ----------------

let detailTaskId = null;
let detailDoneBy = null;

function openDetailModal(task) {
  detailTaskId = task.id;
  detailDoneBy = weekAssigneeId(task) || (state.me ? state.me.id : null);

  document.getElementById("detailTitle").textContent = task.title;
  document.getElementById("detailDetails").textContent = task.details || "";

  const u = taskUrgency(task);
  const overdue = u.remainingMs < 0;
  const statusEl = document.getElementById("detailStatus");
  statusEl.textContent = urgencyLabel(u);
  statusEl.style.color = urgencyColor(u.remainingDays, overdue);

  const assignedNames = task.assigned_member_ids && task.assigned_member_ids.length
    ? task.assigned_member_ids.map((id) => memberName(id)).join(", ")
    : "Alle";
  const weekId = weekAssigneeId(task);
  const weekLine = weekId ? memberName(weekId) : assignedNames;
  document.getElementById("detailMeta").textContent =
    `${weekHeading(u)}: ${weekLine} · Team: ${assignedNames} · Wert: ${task.points} Punkte · Zyklus: alle ${task.cycle_days} Tage`;

  const doneBySelect = document.getElementById("detailDoneBySelect");
  doneBySelect.innerHTML = "";
  state.members.forEach((m) => {
    const chip = document.createElement("div");
    chip.className = "assignee-chip" + (detailDoneBy === m.id ? " selected" : "");
    chip.textContent = m.name;
    chip.onclick = () => {
      detailDoneBy = m.id;
      doneBySelect.querySelectorAll(".assignee-chip").forEach((c) => c.classList.remove("selected"));
      chip.classList.add("selected");
    };
    doneBySelect.appendChild(chip);
  });

  document.getElementById("detailModal").classList.add("show");
}

document.getElementById("btnCloseDetail").onclick = () => {
  document.getElementById("detailModal").classList.remove("show");
};

document.getElementById("btnEditTask").onclick = () => {
  const task = state.tasks.find((t) => t.id === detailTaskId);
  document.getElementById("detailModal").classList.remove("show");
  if (task) openTaskModal(task);
};

document.getElementById("btnCompleteTask").onclick = async () => {
  if (!detailDoneBy) return showToast("Bitte auswählen, wer erledigt hat.");
  const task = state.tasks.find((t) => t.id === detailTaskId);
  if (!task) return;

  const nowIso = new Date().toISOString();

  const { error: taskErr } = await sb.from("tasks").update({ last_done_at: nowIso }).eq("id", task.id);
  if (taskErr) return showToast("Fehler: " + taskErr.message);

  const member = state.members.find((m) => m.id === detailDoneBy);
  const { error: memberErr } = await sb
    .from("members")
    .update({ points: member.points + task.points })
    .eq("id", detailDoneBy);
  if (memberErr) return showToast("Fehler: " + memberErr.message);

  await sb.from("completions").insert({ task_id: task.id, member_id: detailDoneBy, points: task.points });

  document.getElementById("detailModal").classList.remove("show");
  await refreshApp(false);
  playCelebration();
  showToast(`✓ Erledigt! +${task.points} Punkte für ${memberName(detailDoneBy)}`);
};

// ---------------- SETTINGS ----------------

function quotaSum() {
  return state.members.reduce((s, m) => s + Number(m.quota_percent), 0);
}

function renderQuotaSumBox() {
  const box = document.getElementById("quotaSumBox");
  if (!box) return;
  if (state.members.length === 0) {
    box.textContent = "Noch keine Mitglieder";
    box.className = "quota-sum-box invalid";
    return;
  }
  const sum = Math.round(quotaSum() * 10) / 10;
  const sumDisplay = Math.round(sum);
  // Gültigkeit anhand der gerundeten, angezeigten Zahl prüfen (nicht der
  // exakten Nachkommazahl) - sonst kann die Box z.B. "100%" anzeigen und
  // trotzdem rot sein, weil im Hintergrund 100,1 o.ä. steckt.
  const valid = sumDisplay >= 98 && sumDisplay <= 100;
  box.textContent = valid
    ? `Summe der Soll-Anteile: ${sumDisplay}% ✓`
    : `Summe der Soll-Anteile: ${sumDisplay}% (muss zwischen 98% und 100% liegen)`;
  box.className = "quota-sum-box " + (valid ? "valid" : "invalid");
}

function renderSettingsMembers() {
  // Während jemand gerade einen Regler bewegt, nicht neu aufbauen -
  // sonst reißt ein zeitgleiches Live-Sync-Update die Bedienung ab.
  // Zwei unabhängige Prüfungen, falls ein Event-Typ im Browser mal nicht feuert.
  const focusedInSlider =
    document.activeElement && document.activeElement.closest(".quota-slider-wrap");
  if (quotaInteracting || focusedInSlider) return;

  renderQuotaSumBox();
  const list = document.getElementById("memberSettingsList");
  list.innerHTML = "";
  state.members.forEach((m) => {
    const row = document.createElement("div");
    row.className = "member-settings-row";
    const displayVal = Math.round(Number(m.quota_percent));
    row.innerHTML = `
      <div class="member-settings-name">${escapeHtml(m.name)}</div>
      <div class="quota-slider-wrap">
        <input type="range" min="0" max="100" step="1" value="${displayVal}" class="slider" data-id="${m.id}">
        <span class="quota-value">${displayVal}%</span>
      </div>
      <button class="remove-member-btn" data-id="${m.id}">✕</button>
    `;
    list.appendChild(row);
  });

  list.querySelectorAll('input[type="range"]').forEach((slider) => {
    const markActive = () => {
      quotaInteracting = true;
    };
    // Mehrere Event-Typen, da je nach Browser/Eingabeart (Maus, Touch,
    // Safari-Responsive-Modus) nicht immer dieselben Events zuverlässig feuern.
    slider.addEventListener("pointerdown", markActive);
    slider.addEventListener("mousedown", markActive);
    slider.addEventListener("touchstart", markActive, { passive: true });
    slider.addEventListener("focus", markActive);
    slider.addEventListener("blur", () => {
      quotaInteracting = false;
    });
    slider.oninput = (e) => {
      e.target.closest(".member-settings-row").querySelector(".quota-value").textContent =
        e.target.value + "%";
    };
    slider.onchange = async (e) => {
      // Beim manuellen Ziehen immer ganze Prozent speichern, damit Anzeige
      // und gespeicherter Wert exakt übereinstimmen (keine Nachkomma-Drift,
      // die die Summenanzeige auf z.B. 101% springen lässt). Nachkommastellen
      // gibt es nur, wenn "Gleichmäßig verteilen" das für eine ungerade
      // Mitgliederzahl braucht.
      const newVal = Math.round(parseFloat(e.target.value));
      quotaInteracting = false;
      e.target.blur(); // Fokus abgeben, damit der anstehende Re-Render nicht blockiert wird
      const { error } = await sb
        .from("members")
        .update({ quota_percent: newVal })
        .eq("id", e.target.dataset.id);
      if (error) {
        // Speichern ist fehlgeschlagen (z.B. weil die Datenbank-Spalte noch
        // keine Nachkommastellen zulässt) - Nutzer informieren statt stillschweigend
        // auf den alten Wert zurückzuspringen.
        showToast("⚠️ Speichern fehlgeschlagen: " + error.message);
      }
      await refreshApp(true);
    };
  });

  list.querySelectorAll(".remove-member-btn").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("Dieses Mitglied wirklich entfernen?")) return;
      await sb.from("members").delete().eq("id", btn.dataset.id);
      await refreshApp(true);
    };
  });
}

async function evenlySplitQuotas() {
  const n = state.members.length;
  if (n === 0) return;
  const base = Math.floor(1000 / n) / 10; // eine Nachkommastelle, abgerundet
  const values = new Array(n).fill(base);
  let remainder = Math.round((100 - base * n) * 10) / 10;
  let i = 0;
  while (remainder > 0.05) {
    values[i % n] = Math.round((values[i % n] + 0.1) * 10) / 10;
    remainder = Math.round((remainder - 0.1) * 10) / 10;
    i++;
  }
  const updates = state.members.map((m, idx) =>
    sb.from("members").update({ quota_percent: values[idx] }).eq("id", m.id)
  );
  const results = await Promise.all(updates);
  const failed = results.find((r) => r.error);
  if (failed) {
    showToast("⚠️ Speichern fehlgeschlagen: " + failed.error.message);
  } else {
    showToast("Gleichmäßig verteilt ✓");
  }
  await refreshApp(true);
}

document.getElementById("btnEvenSplit").onclick = evenlySplitQuotas;

document.getElementById("btnLeaveWg").onclick = () => {
  if (!confirm("WG wirklich verlassen? Du kannst jederzeit mit dem Beitrittscode wieder beitreten.")) return;
  if (sb && sb.removeAllChannels) sb.removeAllChannels();
  realtimeReady = false;
  localStorage.removeItem(LS.wgId);
  localStorage.removeItem(LS.wgCode);
  localStorage.removeItem(LS.wgName);
  localStorage.removeItem(LS.memberId);
  state = { wg: null, members: [], tasks: [], completions: [], weeklyAssignments: [], me: null, homeFilter: "all" };
  document.getElementById("newWgName").value = "";
  document.getElementById("joinCode").value = "";
  showScreen("onboarding");
};

document.getElementById("btnSettingsAddMember").onclick = async () => {
  const input = document.getElementById("settingsNewMemberName");
  const name = input.value.trim();
  if (!name) return;
  const { error } = await sb.from("members").insert({ wg_id: state.wg.id, name, quota_percent: 100, points: 0 });
  if (error) return showToast("Fehler: " + error.message);
  input.value = "";
  await refreshApp(true);
};

document.getElementById("btnResetPoints").onclick = async () => {
  if (!confirm("Wirklich alle Punktestände auf 0 setzen?")) return;
  await sb.from("members").update({ points: 0 }).eq("wg_id", state.wg.id);
  await refreshApp(false);
};

// ---------------- ONBOARDING EVENTS ----------------

document.getElementById("btnCreateWg").onclick = createWg;
document.getElementById("btnJoinWg").onclick = joinWg;
document.getElementById("btnAddMemberOnboard").onclick = addMemberOnboard;

// ---------------- HAPTIK & FEIER ----------------

function haptic(pattern = 10) {
  if (navigator.vibrate) {
    try {
      navigator.vibrate(pattern);
    } catch (e) {
      /* ignore */
    }
  }
}

document.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button, .chip, .assignee-chip, .task-card, .profile-pill, .nav-btn")) {
    haptic(10);
  }
});

function playFanfare() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.value = freq;
      const startTime = ctx.currentTime + i * 0.1;
      gain.gain.setValueAtTime(0, startTime);
      gain.gain.linearRampToValueAtTime(0.2, startTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.3);
      osc.connect(gain).connect(ctx.destination);
      osc.start(startTime);
      osc.stop(startTime + 0.35);
    });
    setTimeout(() => ctx.close(), 900);
  } catch (e) {
    /* Web Audio nicht verfügbar - ignorieren */
  }
}

function playCelebration() {
  const overlay = document.getElementById("celebrationOverlay");
  overlay.classList.remove("show");
  void overlay.offsetWidth; // Animation neu starten
  overlay.classList.add("show");
  haptic([15, 40, 15, 40, 60]);
  playFanfare();
  clearTimeout(overlay._timer);
  overlay._timer = setTimeout(() => overlay.classList.remove("show"), 1400);
}

// ---------------- UTIL ----------------

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove("show"), 2800);
}

// refresh urgency bars periodically without full reload
setInterval(() => {
  if (document.getElementById("app").classList.contains("show")) {
    renderHomeTaskList();
    renderTasksView();
  }
}, 60000);

boot();
