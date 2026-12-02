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
  taskAssignments: [], // { task_id, occurrence_date, week_start, member_id, completed_at } - wer welches konkrete Vorkommnis einer rotierenden Aufgabe macht
  teams: [], // { id, wg_id, name }
  teamMembers: [], // { team_id, member_id, quota_percent, points } - Mitgliedschaft + Soll-Anteil + Team-Punkte
  quotaHistory: [], // { id, team_id, member_id, quota_percent, effective_from } - Protokoll aller Soll-Anteil-Änderungen über die Zeit
  me: null,
  homeFilter: "all", // "all" oder eine member_id - steuert Home: "Diese Woche" + "Zukünftige Aufgaben"
  taskViewFilter: "all", // "all" oder eine team_id - steuert die Team-Gliederung in Aktivitäten
};

// Feste Farbpalette für Teams, der Reihe nach (nach created_at) zugewiesen.
const TEAM_COLORS = ["#6c5ce7", "#00b894", "#e17055", "#0984e3", "#fdcb6e", "#e84393", "#00cec9", "#d63031"];

function teamColorByIndex(idx) {
  return TEAM_COLORS[idx % TEAM_COLORS.length];
}

function teamColorById(teamId) {
  const idx = state.teams.findIndex((t) => t.id === teamId);
  return idx >= 0 ? teamColorByIndex(idx) : null;
}

// Die Farbe einer Aufgabe = die Farbe ihres (ersten) Teams, oder null wenn die
// Aufgabe auf kein Team eingeschränkt ist (teamübergreifend / feste Zuweisung).
function colorForTask(task) {
  if (!task.team_ids || task.team_ids.length === 0) return null;
  return teamColorById(task.team_ids[0]);
}

function teamNamesForTask(task) {
  if (!task.team_ids || task.team_ids.length === 0) return null;
  const names = task.team_ids.map((id) => {
    const t = state.teams.find((x) => x.id === id);
    return t ? t.name : null;
  }).filter(Boolean);
  return names.length ? names.join(", ") : null;
}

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

function enterApp() {
  document.getElementById("wgNameLabel").textContent = state.wg.name || "WG";
  document.getElementById("meLabel").textContent = state.me ? "👤 " + state.me.name : "";
  document.getElementById("wgCodeBox").textContent = state.wg.code;
  showScreen("app");
  renderAll();
}

// ---------------- DATA LOADING ----------------

async function loadData() {
  const [membersRes, tasksRes, teamsRes] = await Promise.all([
    sb.from("members").select("*").eq("wg_id", state.wg.id).order("created_at"),
    sb.from("tasks").select("*").eq("wg_id", state.wg.id).order("created_at"),
    sb.from("teams").select("*").eq("wg_id", state.wg.id).order("created_at"),
  ]);
  state.members = membersRes.data || [];
  state.tasks = tasksRes.data || [];
  state.teams = teamsRes.data || [];

  // Verlauf (completions) und Wochen-Zuteilungen (task_assignments) haben
  // keine eigene wg_id-Spalte, daher über die Aufgaben-IDs dieser WG filtern.
  const taskIds = state.tasks.map((t) => t.id);
  if (taskIds.length > 0) {
    const [completionsRes, assignmentsRes] = await Promise.all([
      sb.from("completions").select("*").in("task_id", taskIds).order("completed_at", { ascending: false }),
      sb.from("task_assignments").select("*").in("task_id", taskIds),
    ]);
    state.completions = completionsRes.data || [];
    state.taskAssignments = assignmentsRes.data || [];
  } else {
    state.completions = [];
    state.taskAssignments = [];
  }

  const teamIds = state.teams.map((t) => t.id);
  if (teamIds.length > 0) {
    const [tmRes, qhRes] = await Promise.all([
      sb.from("team_members").select("*").in("team_id", teamIds),
      sb.from("quota_history").select("*").in("team_id", teamIds).order("effective_from"),
    ]);
    state.teamMembers = tmRes.data || [];
    state.quotaHistory = qhRes.data || [];
  } else {
    state.teamMembers = [];
    state.quotaHistory = [];
  }
}

function subscribeRealtime() {
  sb.channel("wg_" + state.wg.id)
    .on("postgres_changes", { event: "*", schema: "public", table: "members", filter: "wg_id=eq." + state.wg.id }, onRemoteChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "tasks", filter: "wg_id=eq." + state.wg.id }, onRemoteChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "teams", filter: "wg_id=eq." + state.wg.id }, onRemoteChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "team_members" }, onRemoteChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "quota_history" }, onRemoteChange)
    .subscribe();
}

async function onRemoteChange() {
  await loadData();
  const meRefresh = state.members.find((m) => m.id === (state.me && state.me.id));
  if (meRefresh) state.me = meRefresh;
  await renderAll();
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

async function renderAll() {
  await planHorizon();
  renderLeaderboard();
  renderTeamBoards();
  renderFilterRow();
  renderHomeTaskList();
  renderTaskFilterRow();
  renderTasksView();
  renderHistory();
  renderSettingsMembers();
  renderTeamsSettings();
  document.getElementById("wgCodeBox").textContent = state.wg.code;
  document.getElementById("wgNameLabel").textContent = state.wg.name;
  document.getElementById("meLabel").textContent = state.me ? "👤 " + state.me.name : "";
}

// Kombinierter Soll-Anteil einer Person: einfacher Durchschnitt ihrer
// Quoten über alle Teams, in denen sie Mitglied ist. null = in keinem Team.
function rawCombinedQuota(memberId) {
  // Durchschnittlicher Quota-Anteil dieser Person über alle Teams, in denen sie Mitglied ist.
  // Noch NICHT über alle WG-Mitglieder normalisiert (Summe kann z.B. >100 sein, wenn
  // jemand in mehreren Teams mit je hohem Anteil ist, oder <100, wenn es "team-lose" Personen gibt).
  const rows = state.teamMembers.filter((tm) => tm.member_id === memberId);
  if (rows.length === 0) return null;
  return rows.reduce((s, r) => s + Number(r.quota_percent), 0) / rows.length;
}

function combinedQuotaForMember(memberId) {
  // Soll-Anteil für die Home-Anzeige: rawCombinedQuota, aber über ALLE WG-Mitglieder normalisiert,
  // damit die angezeigten Soll-Prozente in Summe immer 100% ergeben. Eine Person, die nur in einem
  // kleinen Team mit niedrigem Anteil ist, bekommt dadurch automatisch einen kleineren Soll-Anteil
  // als jemand, der in mehreren Teams mit hohem Anteil vertreten ist.
  const raw = rawCombinedQuota(memberId);
  if (raw === null) return null;
  const total = state.members.reduce((sum, m) => {
    const r = rawCombinedQuota(m.id);
    return sum + (r !== null ? r : 0);
  }, 0);
  if (total <= 0) return null;
  return (raw / total) * 100;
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
    const targetPct = combinedQuotaForMember(m.id); // kombiniert über alle Teams dieser Person, oder null

    row.innerHTML = `
      <div class="member-row-top">
        <div class="member-name">${escapeHtml(m.name)} ${m.points === minPoints ? '<span class="member-badge">hinten</span>' : ""}</div>
        <div class="member-points"><b>${m.points}</b> Punkte</div>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width:0%" data-target="${pct}"></div></div>
      <div class="share-track">
        <div class="share-fill" style="width:0%" data-target="${actualShare}"></div>
        ${targetPct !== null ? `<div class="share-target-marker" style="left:${Math.min(99, targetPct)}%"></div>` : ""}
      </div>
      <div class="share-label"><span>Ist-Anteil: ${Math.round(actualShare)}%</span><span>Soll: ${targetPct !== null ? Math.round(targetPct) + "%" : "– (kein Team)"}</span></div>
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

// Einfaches, zusätzliches Balkendiagramm pro Team (Punkte je Mitglied
// innerhalb dieses Teams) - nur Teams mit Mitgliedern werden angezeigt.
function renderTeamBoards() {
  const el = document.getElementById("teamBoards");
  if (!el) return;
  el.innerHTML = "";
  state.teams.forEach((team, idx) => {
    const rows = state.teamMembers.filter((tm) => tm.team_id === team.id);
    if (rows.length === 0) return;
    const color = teamColorByIndex(idx);
    const maxPts = Math.max(1, ...rows.map((r) => Number(r.points)));
    const card = document.createElement("div");
    card.className = "team-board-card";
    card.style.borderLeft = `4px solid ${color}`;
    const rowsHtml = rows
      .map((r) => {
        const pct = Math.round((Number(r.points) / maxPts) * 100);
        return `
          <div class="team-board-row">
            <span class="team-board-name">${escapeHtml(memberName(r.member_id))}</span>
            <span class="team-board-pts">${r.points} P. <small>(Soll ${Math.round(Number(r.quota_percent))}%)</small></span>
          </div>
          <div class="bar-track small"><div class="bar-fill" style="width:${pct}%; background:${color}"></div></div>
        `;
      })
      .join("");
    card.innerHTML = `<div class="team-board-title" style="color:${color}">${escapeHtml(team.name)}</div>${rowsHtml}`;
    el.appendChild(card);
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

// Team-Gliederung oben in "Aktivitäten": Alle / Team A / Team B / ...
function renderTaskFilterRow() {
  const row = document.getElementById("taskFilterRow");
  if (!row) return;
  row.innerHTML = '<button class="chip' + (state.taskViewFilter === "all" ? " active" : "") + '" data-filter="all">Alle</button>';
  state.teams.forEach((team, idx) => {
    const color = teamColorByIndex(idx);
    const b = document.createElement("button");
    b.className = "chip team-chip" + (state.taskViewFilter === team.id ? " active" : "");
    b.dataset.filter = team.id;
    b.textContent = team.name;
    b.style.setProperty("--chip-color", color);
    row.appendChild(b);
  });
  row.querySelectorAll(".chip").forEach((chip) => {
    chip.onclick = () => {
      state.taskViewFilter = chip.dataset.filter;
      renderTaskFilterRow();
      renderTasksView();
    };
  });
}

// Baut ein Fälligkeits-Objekt für ein beliebiges Datum (z.B. ein konkretes
// vorausgeplantes Vorkommnis einer rotierenden Aufgabe, nicht nur das
// "aktuelle" last_done_at-basierte Fälligkeitsdatum).
function urgencyForDueDate(dueDate, cycleMs) {
  const remainingMs = dueDate.getTime() - Date.now();
  const remainingDays = remainingMs / 86400000;
  const fractionRemaining = Math.max(0, Math.min(1, remainingMs / cycleMs));
  return { remainingMs, remainingDays, fractionRemaining, cycleMs, dueDate };
}

// Das reale, aus last_done_at hochgerechnete Fälligkeitsdatum einer Aufgabe -
// für feste Aufgaben weiterhin die einzige Quelle; für rotierende Aufgaben nur
// noch der Ausgangspunkt für das allererste Vorkommnis (siehe projectOccurrences).
function taskUrgency(task) {
  const dueAt = new Date(task.last_done_at).getTime() + task.cycle_days * 86400000;
  return urgencyForDueDate(new Date(dueAt), task.cycle_days * 86400000);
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
  if (d === 0) return "Heute fällig";
  // Innerhalb der laufenden Kalenderwoche: nur der Wochentag.
  // Weiter weg: Datum + Wochentag.
  const weekEnd = getWeekEnd(getWeekStart(new Date()));
  if (u.dueDate < weekEnd) {
    return "Fällig: " + u.dueDate.toLocaleDateString("de-DE", { weekday: "long" });
  }
  return "Fällig: " + u.dueDate.toLocaleDateString("de-DE", { weekday: "short", day: "2-digit", month: "short" });
}

// ---------------- WOCHENPLAN / ROTATION ----------------

const DAY_MS = 86400000;

// Montag 00:00 der Woche, in der "date" liegt.
function getWeekStart(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay(); // 0 = Sonntag ... 6 = Samstag
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMonday);
  return d;
}

function getWeekEnd(weekStart) {
  const d = new Date(weekStart);
  d.setDate(d.getDate() + 7);
  return d;
}

function getMonthStart(date) {
  const d = new Date(date);
  return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
}

function pointsEarnedInRange(memberId, start, end) {
  return state.completions
    .filter((c) => c.member_id === memberId && new Date(c.completed_at) >= start && new Date(c.completed_at) < end)
    .reduce((s, c) => s + c.points, 0);
}

// Letzter Zeitpunkt, an dem "memberId" genau diese Aufgabe erledigt hat (oder -Infinity, falls nie).
function lastCompletedTaskAt(taskId, memberId) {
  let last = -Infinity;
  state.completions.forEach((c) => {
    if (c.task_id === taskId && c.member_id === memberId) {
      const t = new Date(c.completed_at).getTime();
      if (t > last) last = t;
    }
  });
  return last;
}

// Wer eine Aufgabe an einem bestimmten Vorkommnis-Datum macht/machen wird -
// schaut zuerst in die in diesem Planungslauf gerade entschiedenen, sonst in
// die bereits persistierten Zuteilungen.
function assigneeForOccurrence(taskId, occurrenceDateStr, decidedMap) {
  if (decidedMap[taskId] && decidedMap[taskId][occurrenceDateStr] !== undefined) {
    return decidedMap[taskId][occurrenceDateStr];
  }
  return assignmentFor(taskId, occurrenceDateStr);
}

// Die beiden Vorkommnis-Daten dieser Aufgabe unmittelbar VOR
// "occurrenceDateStr" (persistiert oder in diesem Planungslauf schon
// entschieden), chronologisch sortiert.
function previousTwoOccurrenceDates(taskId, occurrenceDateStr, decidedMap) {
  const known = new Set([
    ...Object.keys(decidedMap[taskId] || {}),
    ...state.taskAssignments.filter((a) => a.task_id === taskId).map((a) => a.occurrence_date),
  ]);
  return Array.from(known)
    .filter((d) => d < occurrenceDateStr)
    .sort()
    .slice(-2);
}

// Falls dieselbe Person diese Aufgabe die letzten 2 Vorkommnisse in Folge
// macht/gemacht hat, muss dieses Mal zwingend jemand anderes ran. (Bei einer
// Aufgabe, die mehrmals pro Woche fällig ist, sind das nicht zwangsläufig 2
// Kalenderwochen, sondern die letzten 2 tatsächlichen Vorkommnisse.)
function mustRotateAwayFromAt(taskId, occurrenceDateStr, decidedMap) {
  const prevTwo = previousTwoOccurrenceDates(taskId, occurrenceDateStr, decidedMap);
  if (prevTwo.length < 2) return null;
  const [d1, d2] = prevTwo;
  const m1 = assigneeForOccurrence(taskId, d1, decidedMap);
  const m2 = assigneeForOccurrence(taskId, d2, decidedMap);
  if (m1 && m1 === m2) return m1;
  return null;
}

// Das nächste noch offene (nicht erledigte) Vorkommnis einer rotierenden
// Aufgabe - für Ansichten, die nur EIN repräsentatives Datum brauchen
// (Aktivitäten-Liste, Detailansicht ohne konkreten Wochen-Kontext).
function nextOpenOccurrence(taskId) {
  const open = state.taskAssignments
    .filter((a) => a.task_id === taskId && !a.completed_at)
    .sort((a, b) => (a.occurrence_date < b.occurrence_date ? -1 : a.occurrence_date > b.occurrence_date ? 1 : 0));
  return open.length ? open[0] : null;
}

// Datum als "YYYY-MM-DD" in LOKALER Zeit (nicht toISOString(), das würde bei
// Zeitzonen wie UTC+1 auf den falschen Kalendertag verschieben).
function isoDateOnly(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Zuteilung für ein bestimmtes Vorkommnis-Datum (YYYY-MM-DD) nachschlagen.
function assignmentFor(taskId, occurrenceDateStr) {
  const row = state.taskAssignments.find((a) => a.task_id === taskId && a.occurrence_date === occurrenceDateStr);
  return row ? row.member_id : null;
}

// Ein "Fairness-Kontext" ist entweder ein bestimmtes Team (oder eine feste
// Kombination mehrerer Teams), oder - wenn eine Aufgabe auf kein Team
// eingeschränkt ist - "__all__" (teamübergreifend, alle Mitglieder).
function scopeKeyForTask(task) {
  if (task.team_ids && task.team_ids.length) {
    return [...task.team_ids].sort().join(",");
  }
  return "__all__";
}

// Alle Mitglieder, die zu diesem Fairness-Kontext gehören.
function poolForScope(scopeKey) {
  if (scopeKey === "__all__") return state.members.map((m) => m.id);
  const teamIds = scopeKey.split(",");
  return [...new Set(state.teamMembers.filter((tm) => teamIds.includes(tm.team_id)).map((tm) => tm.member_id))];
}

// Soll-Anteil (Durchschnitt über die beteiligten Teams, AKTUELLER Stand) und
// bereits verdiente Team-Punkte (Summe über die beteiligten Teams) einer
// Person in diesem Kontext. null = die Person ist in keinem der beteiligten
// Teams Mitglied. Die "earned"-Zahl hier ist nur noch eine Hilfsgröße für
// die Anzeige/den Gleichverteilungs-Fallback - die eigentliche
// Fairness-Rechnung nutzt stattdessen historicalDeficitsForScope() (Verlauf).
function quotaAndEarnedForScope(memberId, scopeKey) {
  const teamIds = scopeKey === "__all__" ? state.teams.map((t) => t.id) : scopeKey.split(",");
  const rows = state.teamMembers.filter((tm) => tm.member_id === memberId && teamIds.includes(tm.team_id));
  if (rows.length === 0) return null;
  const quota = rows.reduce((s, r) => s + Number(r.quota_percent), 0) / rows.length;
  const earned = rows.reduce((s, r) => s + Number(r.points), 0);
  return { quota, earned };
}

// Alle Team-IDs, die zu diesem Fairness-Kontext gehören.
function scopeTeamIds(scopeKey) {
  return scopeKey === "__all__" ? state.teams.map((t) => t.id) : scopeKey.split(",");
}

// Alle Erledigungen (aus dem Verlauf), deren Aufgabe zu diesem
// Fairness-Kontext gehört.
function completionsForScope(scopeKey) {
  return state.completions.filter((c) => {
    const task = state.tasks.find((t) => t.id === c.task_id);
    return task && scopeKeyForTask(task) === scopeKey;
  });
}

// Welcher Soll-Anteil für "memberId" in den beteiligten Teams zum Zeitpunkt
// atMs GALT (nicht der heutige!) - gemittelt über die beteiligten Teams.
// Liegt atMs vor der ersten protokollierten Änderung, gilt rückwirkend der
// jeweils ÄLTESTE bekannte Wert (bessere Annahme, als gar nichts zu zählen).
// Gibt es für ein Team/Mitglied überhaupt keinen Protokoll-Eintrag (z. B.
// weil die Änderungshistorie erst nachträglich eingeführt wurde), wird für
// dieses Team ersatzweise der aktuelle team_members.quota_percent-Wert
// angenommen (als hätte er schon immer gegolten).
function quotaAtScopeTime(memberId, teamIds, atMs) {
  const vals = [];
  teamIds.forEach((teamId) => {
    const rows = state.quotaHistory.filter((h) => h.team_id === teamId && h.member_id === memberId);
    if (rows.length > 0) {
      const sorted = [...rows].sort((a, b) => new Date(a.effective_from) - new Date(b.effective_from));
      let chosen = sorted[0];
      for (const r of sorted) {
        if (new Date(r.effective_from).getTime() <= atMs) chosen = r;
        else break;
      }
      vals.push(Number(chosen.quota_percent));
      return;
    }
    const tm = state.teamMembers.find((x) => x.team_id === teamId && x.member_id === memberId);
    if (tm) vals.push(Number(tm.quota_percent));
  });
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

// Herzstück der Verlaufs-basierten Fairness: für jede Person im Pool die
// Abweichung (Soll laut der JEWEILS zum Zeitpunkt der Erledigung gültigen
// Quote minus tatsächlich erledigte Punkte), aufsummiert über den KOMPLETTEN
// Verlauf dieses Fairness-Kontexts. Ändert sich eine Quote irgendwann (siehe
// quota_history), zählen ältere Erledigungen weiterhin mit der damals
// gültigen Quote - neuere mit der neuen. So wird nach einer Änderung immer
// so fair wie möglich auf die GESAMTE Zeit der Rechengrundlage hin
// ausgeglichen, ohne die Vergangenheit zu verfälschen. Ein positiver Wert =
// diese Person hat weniger erledigt, als ihr nach ihrem Soll zugestanden
// hätte ("im Rückstand"), ein negativer Wert = sie liegt vorn.
function historicalDeficitsForScope(scopeKey, pool) {
  const teamIds = scopeTeamIds(scopeKey);
  const comps = completionsForScope(scopeKey);
  const ideal = {};
  const actual = {};
  pool.forEach((id) => {
    ideal[id] = 0;
    actual[id] = 0;
  });
  comps.forEach((c) => {
    const pts = Number(c.points) || 0;
    if (actual[c.member_id] !== undefined) actual[c.member_id] += pts;
    const atMs = new Date(c.completed_at).getTime();
    const quotaFallback = 100 / pool.length;
    pool.forEach((id) => {
      const q = quotaAtScopeTime(id, teamIds, atMs);
      ideal[id] += ((q !== null ? q : quotaFallback) / 100) * pts;
    });
  });
  const deficits = {};
  pool.forEach((id) => {
    deficits[id] = (ideal[id] || 0) - (actual[id] || 0);
  });
  return deficits;
}

// Wie viele Wochen im Voraus geplant werden (~2 Monate).
const PLANNING_HORIZON_WEEKS = 8;

// Die Montage der Planungs-Horizont-Wochen, beginnend mit der laufenden Woche.
function horizonWeekStarts() {
  const start = getWeekStart(new Date());
  const weeks = [];
  for (let i = 0; i < PLANNING_HORIZON_WEEKS; i++) {
    const w = new Date(start);
    w.setDate(w.getDate() + i * 7);
    weeks.push(w);
  }
  return weeks;
}

// Projiziert, welche künftigen Vorkommnisse einer rotierenden Aufgabe noch
// NEU in den Horizont fallen (jeweils ein konkretes Datum - bei einer
// 2-tägigen Aufgabe z.B. 3 Vorkommnisse pro Woche, nicht nur eins). Setzt
// dort fort, wo die Aufgabe schon geplant ist (jüngstes bekanntes
// Vorkommnis-Datum + 1 Zyklus); gibt es noch gar kein Vorkommnis, startet die
// Projektion beim ECHTEN aktuellen Fälligkeitsdatum. Danach läuft die Reihe
// STARR im Zyklus-Rhythmus weiter, unabhängig davon, ob ein Vorkommnis
// pünktlich/vorzeitig erledigt wird - sonst würde ein frühzeitiges Erledigen
// alle künftig schon verplanten Termine verschieben.
function projectOccurrences(task, weekStarts) {
  const occurrences = [];
  const horizonEnd = getWeekEnd(weekStarts[weekStarts.length - 1]);

  const knownDates = state.taskAssignments
    .filter((a) => a.task_id === task.id)
    .map((a) => a.occurrence_date)
    .sort();
  const latestKnown = knownDates.length ? knownDates[knownDates.length - 1] : null;

  let dueDate = latestKnown
    ? new Date(new Date(latestKnown + "T00:00:00").getTime() + task.cycle_days * DAY_MS)
    : taskUrgency(task).dueDate;

  let guard = 0;
  while (dueDate < horizonEnd && guard < 60) {
    guard++;
    let weekStart = weekStarts.find((w) => dueDate < getWeekEnd(w));
    if (!weekStart && dueDate < weekStarts[0]) weekStart = weekStarts[0]; // stark überfällig -> laufende Woche
    if (weekStart) {
      occurrences.push({
        task,
        dueDate: new Date(dueDate),
        occurrenceDateStr: isoDateOnly(dueDate),
        weekStart,
        weekStartStr: isoDateOnly(weekStart),
      });
    }
    dueDate = new Date(dueDate.getTime() + task.cycle_days * DAY_MS);
  }
  return occurrences;
}

// Plant den kompletten Horizont (laufende Woche + die nächsten
// PLANNING_HORIZON_WEEKS - 1 Wochen, insgesamt "ein Monat") für alle
// rotierenden Aufgaben in einem Rutsch. Schon bestehende Zuteilungen werden
// NIE überschrieben (stabil) - sie zählen aber als bereits "verbraucht" für
// den Rest der Verteilung, damit jemand, der in Woche 1 schon viel bekommen
// hat, in Woche 2-4 nicht erneut bevorzugt wird. Innerhalb der Verteilung wird
// chronologisch (Woche für Woche, Tag für Tag) vorgegangen, damit nach
// Möglichkeit schon jede einzelne Woche für sich fair verteilt ist - die
// laufend mitgeführten virtuellen Punktestände sorgen zusätzlich dafür, dass
// es spätestens über den ganzen Monat hinweg passt.
//
// Jedes Team (bzw. jede Team-Kombination/die teamübergreifende "Alle"-Gruppe)
// ist dabei eine eigene, unabhängige Fairness-Blase: eine Aufgabe für Team A
// beeinflusst nie, wer in Team B dran ist.
async function planHorizon() {
  if (state.members.length === 0) return;

  const rotatingTasks = state.tasks.filter((t) => t.rotation_enabled);
  if (rotatingTasks.length === 0) return;

  const weekStarts = horizonWeekStarts();
  const horizonStartStr = isoDateOnly(weekStarts[0]);
  const horizonEndStr = isoDateOnly(getWeekEnd(weekStarts[weekStarts.length - 1]));

  // Brandneue, noch nicht persistierte Vorkommnisse, die diesmal entschieden werden müssen.
  let newOccurrences = [];
  rotatingTasks.forEach((t) => {
    newOccurrences = newOccurrences.concat(projectOccurrences(t, weekStarts));
  });
  if (newOccurrences.length === 0) return;

  // Schon bestehende (persistierte, noch nicht erledigte) Vorkommnisse
  // innerhalb des Horizonts - zählen als bereits vergeben für die
  // Fairness-Rechnung, werden aber nicht neu entschieden.
  const existingOpen = state.taskAssignments.filter(
    (a) => !a.completed_at && a.occurrence_date >= horizonStartStr && a.occurrence_date < horizonEndStr
  );

  // Nach Fairness-Kontext gruppieren - jeder Kontext wird unabhängig geplant.
  const groups = {}; // scopeKey -> { pending: [...occurrence...], already: [{memberId, points}] }
  newOccurrences.forEach((o) => {
    const key = scopeKeyForTask(o.task);
    groups[key] = groups[key] || { pending: [], already: [] };
    groups[key].pending.push(o);
  });
  existingOpen.forEach((a) => {
    const task = state.tasks.find((t) => t.id === a.task_id);
    if (!task) return;
    const key = scopeKeyForTask(task);
    groups[key] = groups[key] || { pending: [], already: [] };
    groups[key].already.push({ memberId: a.member_id, points: task.points, weekStartStr: a.week_start });
  });

  const inserts = [];

  // decidedMap: task_id -> { occurrenceDateStr: memberId } - sowohl bereits
  // persistierte (jeder Status) als auch in diesem Lauf neu entschiedene
  // Zuteilungen, damit die "höchstens 2 Vorkommnisse in Folge"-Regel auch
  // innerhalb dieses einen Planungslaufs greift.
  const decidedMap = {};
  state.taskAssignments.forEach((a) => {
    decidedMap[a.task_id] = decidedMap[a.task_id] || {};
    decidedMap[a.task_id][a.occurrence_date] = a.member_id;
  });

  Object.keys(groups).forEach((scopeKey) => {
    const fullPool = poolForScope(scopeKey);
    if (fullPool.length === 0) return;

    // AKTUELLE Soll-Quote je Person in diesem Kontext - gilt für alles, was
    // ab JETZT neu zugeteilt wird (nicht rückwirkend).
    const quotaFallback = 100 / fullPool.length;
    const currentQuota = {};
    fullPool.forEach((id) => {
      const qe = quotaAndEarnedForScope(id, scopeKey);
      currentQuota[id] = qe ? qe.quota : quotaFallback;
    });

    // Historische Abweichung (Soll laut jeweils damals gültiger Quote minus
    // tatsächlich Erledigtes) aus dem KOMPLETTEN Verlauf dieses Kontexts.
    // Das ist die eigentliche Rechengrundlage für Fairness - nicht die
    // rücksetzbaren Team-Punkte. Ändert sich eine Quote (siehe quota_history),
    // fließt das automatisch korrekt ein: ältere Erledigungen zählen mit der
    // damals gültigen Quote, neuere mit der neuen.
    const historicalDeficit = historicalDeficitsForScope(scopeKey, fullPool);

    // Virtuelle Buchführung NUR für das, was ab jetzt (in diesem Planungslauf,
    // inkl. schon bestehender, noch offener Zuteilungen) dazukommt - startet
    // bei 0 und wächst mit jeder Entscheidung. Zusammen mit historicalDeficit
    // ergibt sich pro Person die langfristige Gesamt-Abweichung (siehe unten) -
    // die dient hier nur noch als TIE-BREAKER.
    const virtualEarned = {};
    fullPool.forEach((id) => {
      virtualEarned[id] = 0;
    });
    let virtualTotal = 0;

    // ZUSÄTZLICH: eine eigene, pro Kalenderwoche zurückgesetzte Buchführung.
    // Das ist jetzt das PRIMÄRE Kriterium bei jeder Entscheidung: "Wer hat
    // INNERHALB dieser einen Woche bisher am wenigsten von seinem Soll
    // bekommen?" - das sorgt dafür, dass schon jede einzelne Woche für sich
    // möglichst konstant/proportional verteilt wird, statt sich nur über
    // mehrere Wochen hinweg auszugleichen (auch wenn das rechnerisch am Ende
    // genauso fair wäre, schwankt es dann von Woche zu Woche zu stark).
    const weekEarned = {}; // weekStartStr -> { memberId: points }
    const weekTotal = {}; // weekStartStr -> points

    // Bereits zugeteilte (gesperrte) Vorkommnisse zuerst "einbuchen" - sie
    // werden nicht neu entschieden, zählen aber für den Rest der Verteilung
    // als bereits vergeben (das war der Kernfehler der wochenweisen Planung:
    // jeder Lauf kannte nur die echten, bereits erledigten Punkte, nicht die
    // noch offenen Zuteilungen anderer Wochen im selben Zeitraum).
    groups[scopeKey].already.forEach(({ memberId, points, weekStartStr }) => {
      virtualEarned[memberId] = (virtualEarned[memberId] || 0) + points;
      virtualTotal += points;
      if (weekStartStr) {
        weekEarned[weekStartStr] = weekEarned[weekStartStr] || {};
        weekEarned[weekStartStr][memberId] = (weekEarned[weekStartStr][memberId] || 0) + points;
        weekTotal[weekStartStr] = (weekTotal[weekStartStr] || 0) + points;
      }
    });

    // Chronologisch zuerst (Woche für Woche, Tag für Tag), bei Gleichstand
    // größte Punktwerte zuerst.
    const pending = [...groups[scopeKey].pending].sort(
      (a, b) => a.dueDate - b.dueDate || b.task.points - a.task.points
    );

    pending.forEach((o) => {
      const t = o.task;
      const taskPool = t.assigned_member_ids && t.assigned_member_ids.length
        ? t.assigned_member_ids.filter((id) => fullPool.includes(id))
        : fullPool;
      if (taskPool.length === 0) return;

      // Harte Regel: höchstens 2 Vorkommnisse in Folge dieselbe Person -
      // außer es gibt schlicht niemand anderen im Pool.
      const forbidden = mustRotateAwayFromAt(t.id, o.occurrenceDateStr, decidedMap);
      const pool = taskPool.length > 1 && forbidden ? taskPool.filter((id) => id !== forbidden) : taskPool;

      const wk = o.weekStartStr;
      weekEarned[wk] = weekEarned[wk] || {};
      const weekPoolTotalSoFar = weekTotal[wk] || 0;

      let best = null;
      let bestWeekDeficit = -Infinity;
      let bestOverallDeficit = -Infinity;
      let bestLastDone = Infinity;

      pool.forEach((id) => {
        const quota = currentQuota[id] !== undefined ? currentQuota[id] : quotaFallback;

        // PRIMÄR: Abweichung INNERHALB dieser einen Woche.
        const weekIdealShare = (quota / 100) * weekPoolTotalSoFar;
        const weekDeficit = weekIdealShare - (weekEarned[wk][id] || 0);

        // Tie-Breaker: die langfristige Gesamt-Abweichung (Verlauf + ab jetzt).
        const idealShareFromNow = (quota / 100) * virtualTotal;
        const overallDeficit = (historicalDeficit[id] || 0) + idealShareFromNow - (virtualEarned[id] || 0);

        const lastDone = lastCompletedTaskAt(t.id, id);

        const better =
          weekDeficit > bestWeekDeficit + 0.001 ||
          (Math.abs(weekDeficit - bestWeekDeficit) <= 0.001 &&
            (overallDeficit > bestOverallDeficit + 0.001 ||
              (Math.abs(overallDeficit - bestOverallDeficit) <= 0.001 && lastDone < bestLastDone)));
        if (better) {
          best = id;
          bestWeekDeficit = weekDeficit;
          bestOverallDeficit = overallDeficit;
          bestLastDone = lastDone;
        }
      });

      if (best) {
        virtualEarned[best] = (virtualEarned[best] || 0) + t.points;
        virtualTotal += t.points;
        weekEarned[wk][best] = (weekEarned[wk][best] || 0) + t.points;
        weekTotal[wk] = (weekTotal[wk] || 0) + t.points;
        decidedMap[t.id] = decidedMap[t.id] || {};
        decidedMap[t.id][o.occurrenceDateStr] = best;
        const row = { task_id: t.id, occurrence_date: o.occurrenceDateStr, week_start: o.weekStartStr, member_id: best };
        // Direkt im State ergänzen, damit die Anzeige sofort passt, ohne auf
        // einen erneuten loadData()-Roundtrip warten zu müssen.
        state.taskAssignments.push(row);
        inserts.push(row);
      }
    });
  });

  if (inserts.length > 0) {
    await sb.from("task_assignments").upsert(inserts, { onConflict: "task_id,occurrence_date" });
  }
}

// Anzeige-Text für die Zuständigkeit einer Aufgabe (Karte + Detailansicht).
// occurrenceDateStr (optional) = für welches konkrete Vorkommnis-Datum die
// Zuteilung angezeigt werden soll - Standard: das nächste noch offene
// Vorkommnis (bzw. das reale aktuelle Fälligkeitsdatum, falls noch keins
// geplant ist).
function assigneeLine(task, occurrenceDateStr) {
  if (task.rotation_enabled) {
    const ds = occurrenceDateStr || (nextOpenOccurrence(task.id) ? nextOpenOccurrence(task.id).occurrence_date : null);
    const assignedId = ds ? assignmentFor(task.id, ds) : null;
    return assignedId ? "🔁 " + memberName(assignedId) : "🔁 Rotierend";
  }
  const assignedNames = task.assigned_member_ids && task.assigned_member_ids.length
    ? task.assigned_member_ids.map((id) => memberName(id)).join(", ")
    : "Alle";
  return "👥 " + assignedNames;
}

// Das für eine Karte/Detailansicht relevante Fälligkeitsdatum: bei einem
// konkreten Vorkommnis (occ) dessen eigenes Datum, sonst - für rotierende
// Aufgaben - das nächste noch offene Vorkommnis, sonst das reale,
// last_done_at-basierte Fälligkeitsdatum (feste Aufgaben, oder rotierende
// Aufgaben, für die noch nichts geplant wurde).
function effectiveUrgency(task, occ) {
  const cycleMs = task.cycle_days * DAY_MS;
  if (occ) return urgencyForDueDate(occ.dueDate, cycleMs);
  if (task.rotation_enabled) {
    const next = nextOpenOccurrence(task.id);
    if (next) return urgencyForDueDate(new Date(next.occurrence_date + "T00:00:00"), cycleMs);
  }
  return taskUrgency(task);
}

// occ (optional): { dueDate, occurrenceDateStr } - ein konkretes Vorkommnis
// (für die Wochen-Abschnitte der Monatsansicht). Ohne occ wird für rotierende
// Aufgaben automatisch das nächste offene Vorkommnis herangezogen (z.B. für
// die flache Aktivitäten-Liste).
function buildTaskCard(task, occ) {
  const u = effectiveUrgency(task, occ);
  const overdue = u.remainingMs < 0;
  const widthPct = Math.round(u.fractionRemaining * 100);
  const occurrenceDateStr = occ ? occ.occurrenceDateStr : undefined;
  const color = colorForTask(task);
  const teamLabel = teamNamesForTask(task);

  const card = document.createElement("div");
  card.className = "task-card";
  if (color) card.style.borderLeft = `4px solid ${color}`;
  card.innerHTML = `
    <div class="task-top">
      <div class="task-title">${escapeHtml(task.title)}</div>
      <div class="task-points">${task.points} P.</div>
    </div>
    <div class="task-assignees">${escapeHtml(assigneeLine(task, occurrenceDateStr))}</div>
    ${teamLabel ? `<div class="task-team-label" style="color:${color}">🏷 ${escapeHtml(teamLabel)}</div>` : ""}
    <div class="urgency-track"><div class="urgency-fill" style="width:${overdue ? 100 : widthPct}%; background:${urgencyColor(u.remainingDays, overdue)}"></div></div>
    <div class="urgency-label" style="color:${urgencyColor(u.remainingDays, overdue)}">${urgencyLabel(u)}</div>
  `;
  card.onclick = () => openDetailModal(task, occ || null);
  return card;
}

function sortByUrgency(tasks) {
  return [...tasks].sort((a, b) => effectiveUrgency(a).remainingMs - effectiveUrgency(b).remainingMs);
}

const WEEK_LABELS = ["Diese Woche", "Nächste Woche", "In 2 Wochen", "In 3 Wochen"];

function formatWeekRange(weekStart) {
  const weekEndIncl = new Date(getWeekEnd(weekStart).getTime() - DAY_MS);
  const fmt = (d) => d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" });
  return `${fmt(weekStart)}–${fmt(weekEndIncl)}`;
}

// Baut die Liste der relevanten { task, occ }-Einträge für eine einzelne
// Kalenderwoche (für die aktuelle Home-Ansicht Alle / eine Person). Eine
// rotierende Aufgabe, die mehrmals pro Woche fällig ist (z.B. alle 2 Tage),
// erscheint dabei als mehrere eigene Einträge mit je eigenem Datum und ggf.
// eigener zuständiger Person - echte To-Do-Liste statt nur eines Platzhalters
// pro Woche. Ein erledigtes Vorkommnis verschwindet sofort wieder (unabhängig
// vom restlichen Wochenverlauf); feste Aufgaben erscheinen einmalig in der
// Woche, in die ihr aktuelles Fälligkeitsdatum fällt.
function weekItemsFor(weekStart, i) {
  const weekEnd = getWeekEnd(weekStart);
  const weekStartStr = isoDateOnly(weekStart);

  const rotatingItems = state.taskAssignments
    .filter((a) => a.week_start === weekStartStr && !a.completed_at)
    .filter((a) => state.homeFilter === "all" || a.member_id === state.homeFilter)
    .map((a) => {
      const task = state.tasks.find((t) => t.id === a.task_id);
      if (!task) return null;
      return { task, occ: { occurrenceDateStr: a.occurrence_date, dueDate: new Date(a.occurrence_date + "T00:00:00") } };
    })
    .filter(Boolean);

  const fixedItems = state.tasks
    .filter((t) => !t.rotation_enabled)
    .filter((t) => {
      const isMine = state.homeFilter === "all" || !t.assigned_member_ids || t.assigned_member_ids.length === 0 || t.assigned_member_ids.includes(state.homeFilter);
      if (!isMine) return false;
      const due = taskUrgency(t).dueDate;
      if (due >= weekEnd) return false;
      if (i > 0 && due < weekStart) return false; // schon in einer früheren Woche gezeigt (überfällig -> nur "diese Woche")
      return true;
    })
    .map((t) => ({ task: t, occ: null }));

  return [...rotatingItems, ...fixedItems].sort(
    (a, b) => effectiveUrgency(a.task, a.occ).remainingMs - effectiveUrgency(b.task, b.occ).remainingMs
  );
}

// Home-Block "Aufgaben dieser Woche": nur die laufende Kalenderwoche.
function renderHomeTaskListCurrent() {
  const el = document.getElementById("taskListCurrent");
  if (!el) return;
  el.innerHTML = "";
  const weekStart = horizonWeekStarts()[0];
  const items = weekItemsFor(weekStart, 0);
  if (items.length === 0) {
    el.innerHTML = state.homeFilter === "all"
      ? '<p class="empty-state">🎉 Diese Woche ist nichts mehr offen!</p>'
      : '<p class="empty-state">🎉 Für dich ist diese Woche nichts mehr offen!</p>';
    return;
  }
  items.forEach(({ task, occ }) => el.appendChild(buildTaskCard(task, occ)));
}

// Home-Block "Zukünftige Aufgaben": die restlichen Wochen des Planungs-
// Horizonts (Monatsvorschau), weiterhin mit Wochen-Abschnittsüberschriften.
function renderHomeTaskListFuture() {
  const el = document.getElementById("taskListFuture");
  if (!el) return;
  el.innerHTML = "";

  const weekStarts = horizonWeekStarts();
  let anyShown = false;

  weekStarts.forEach((weekStart, i) => {
    if (i === 0) return; // laufende Woche -> siehe renderHomeTaskListCurrent
    const items = weekItemsFor(weekStart, i);
    if (items.length === 0) return;
    anyShown = true;

    const header = document.createElement("div");
    header.className = "week-section-header";
    header.textContent = `${WEEK_LABELS[i] || "In " + i + " Wochen"} · ${formatWeekRange(weekStart)}`;
    el.appendChild(header);

    items.forEach(({ task, occ }) => el.appendChild(buildTaskCard(task, occ)));
  });

  if (!anyShown) {
    el.innerHTML = '<p class="empty-state">Keine weiteren Aufgaben in den nächsten Wochen geplant.</p>';
  }
}

function renderHomeTaskList() {
  renderHomeTaskListCurrent();
  renderHomeTaskListFuture();
}

function renderTasksView() {
  const el = document.getElementById("allTaskList");
  el.innerHTML = "";
  const filtered = state.tasks.filter((t) => {
    if (state.taskViewFilter === "all") return true;
    return t.team_ids && t.team_ids.includes(state.taskViewFilter);
  });
  const tasks = sortByUrgency(filtered);
  if (tasks.length === 0) {
    el.innerHTML = state.taskViewFilter === "all"
      ? '<p class="empty-state">Noch keine Aufgaben erstellt.</p>'
      : '<p class="empty-state">Keine Aufgaben für dieses Team.</p>';
    return;
  }
  tasks.forEach((t) => el.appendChild(buildTaskCard(t)));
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
let selectedTaskTeams = new Set();
let assignMode = "fixed"; // "fixed" | "rotating"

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

  selectedTaskTeams = new Set(task && task.team_ids ? task.team_ids : []);
  renderTaskTeamChips();

  assignMode = task && task.rotation_enabled ? "rotating" : "fixed";
  updateAssignModeUI();

  document.getElementById("btnDeleteTask").classList.toggle("hidden", !task);
  document.getElementById("taskModal").classList.add("show");
}

function updateAssignModeUI() {
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === assignMode);
  });
  // Bei "Rotierend" rotieren immer alle Mitglieder des/der gewählten Teams
  // (bzw. teamübergreifend alle) - keine einzelne Personen-Auswahl nötig.
  document.getElementById("fixedAssigneeSection").classList.toggle("hidden", assignMode === "rotating");
  document.getElementById("rotatingSection").classList.toggle("hidden", assignMode !== "rotating");
}

document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.onclick = () => {
    assignMode = btn.dataset.mode;
    updateAssignModeUI();
  };
});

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

function renderTaskTeamChips() {
  const wrap = document.getElementById("taskTeamChips");
  wrap.innerHTML = "";
  if (state.teams.length === 0) {
    wrap.innerHTML = '<p class="hint">Noch keine Teams angelegt (Einstellungen → Teams).</p>';
    return;
  }
  state.teams.forEach((team) => {
    const chip = document.createElement("div");
    chip.className = "assignee-chip" + (selectedTaskTeams.has(team.id) ? " selected" : "");
    chip.textContent = team.name;
    chip.onclick = () => {
      if (selectedTaskTeams.has(team.id)) selectedTaskTeams.delete(team.id);
      else selectedTaskTeams.add(team.id);
      renderTaskTeamChips();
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
    // Rotierend = immer das/die gewählte(n) Team(s) bzw. alle, keine einzelne
    // Personen-Auswahl mehr möglich.
    assigned_member_ids: assignMode === "rotating" ? [] : Array.from(selectedAssignees),
    rotation_enabled: assignMode === "rotating",
    team_ids: assignMode === "rotating" ? Array.from(selectedTaskTeams) : [],
  };

  if (editingTaskId) {
    const { error } = await sb.from("tasks").update(payload).eq("id", editingTaskId);
    if (error) return showToast("Fehler: " + error.message);
  } else {
    payload.wg_id = state.wg.id;
    payload.last_done_at = new Date().toISOString();
    const { error } = await sb.from("tasks").insert(payload);
    if (error) return showToast("Fehler: " + error.message);
  }
  closeTaskModal();
  await loadData();
  await renderAll();
  showToast("Gespeichert ✓");
};

document.getElementById("btnDeleteTask").onclick = async () => {
  if (!editingTaskId) return;
  if (!confirm("Diese Aufgabe wirklich löschen?")) return;
  const { error } = await sb.from("tasks").delete().eq("id", editingTaskId);
  if (error) return showToast("Fehler: " + error.message);
  closeTaskModal();
  document.getElementById("detailModal").classList.remove("show");
  await loadData();
  await renderAll();
};

// ---------------- DETAIL MODAL ----------------

let detailTaskId = null;
let detailDoneBy = null;
let detailOccurrenceDateStr = null; // welches konkrete Vorkommnis wurde angeklickt (falls eins)

function openDetailModal(task, occ) {
  detailTaskId = task.id;
  detailOccurrenceDateStr = occ ? occ.occurrenceDateStr : null;
  detailDoneBy = state.me ? state.me.id : null;

  document.getElementById("detailTitle").textContent = task.title;
  document.getElementById("detailDetails").textContent = task.details || "";

  const u = effectiveUrgency(task, occ);
  const overdue = u.remainingMs < 0;
  const statusEl = document.getElementById("detailStatus");
  statusEl.textContent = urgencyLabel(u);
  statusEl.style.color = urgencyColor(u.remainingDays, overdue);

  document.getElementById("detailMeta").textContent =
    `Zuständig: ${assigneeLine(task, detailOccurrenceDateStr)} · Wert: ${task.points} Punkte · Zyklus: alle ${task.cycle_days} Tage`;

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

  // Team-Punkte erhöhen, falls die Aufgabe (bei "Rotierend") einem oder
  // mehreren Teams zugeordnet ist - universelle Aufgaben ohne Teamwahl
  // zählen nur in den globalen Punktestand, nicht in einzelne Team-Ledger.
  if (task.team_ids && task.team_ids.length) {
    for (const teamId of task.team_ids) {
      const tm = state.teamMembers.find((x) => x.team_id === teamId && x.member_id === detailDoneBy);
      if (tm) {
        await sb
          .from("team_members")
          .update({ points: Number(tm.points) + task.points })
          .eq("team_id", teamId)
          .eq("member_id", detailDoneBy);
      }
    }
  }

  // Falls diese Erledigung zu einem konkret geplanten Vorkommnis gehört, genau
  // DIESES als erledigt markieren - nicht die ganze Woche/Aufgabe. Dadurch
  // bleiben weitere Vorkommnisse derselben Aufgabe in derselben Woche (z.B.
  // bei einem 2-Tage-Zyklus) unabhängig davon weiterhin offen und sichtbar.
  if (detailOccurrenceDateStr) {
    await sb
      .from("task_assignments")
      .update({ completed_at: nowIso })
      .eq("task_id", task.id)
      .eq("occurrence_date", detailOccurrenceDateStr);
  }

  document.getElementById("detailModal").classList.remove("show");
  await loadData();
  if (state.me) state.me = state.members.find((m) => m.id === state.me.id) || state.me;
  await renderAll();
  playCelebration();
  showToast(`✓ Erledigt! +${task.points} Punkte für ${memberName(detailDoneBy)}`);
};

// ---------------- SETTINGS: MITGLIEDER ----------------

function renderSettingsMembers() {
  const list = document.getElementById("memberSettingsList");
  if (!list) return;
  list.innerHTML = "";
  if (state.members.length === 0) {
    list.innerHTML = '<p class="empty-state">Noch keine Mitglieder.</p>';
    return;
  }
  state.members.forEach((m) => {
    const row = document.createElement("div");
    row.className = "member-settings-row";
    row.innerHTML = `
      <div class="member-settings-name">${escapeHtml(m.name)}</div>
      <button class="remove-member-btn" data-id="${m.id}">✕</button>
    `;
    list.appendChild(row);
  });

  list.querySelectorAll(".remove-member-btn").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("Dieses Mitglied wirklich entfernen? Es wird dadurch auch aus allen Teams entfernt.")) return;
      await sb.from("members").delete().eq("id", btn.dataset.id);
      await loadData();
      await renderAll();
    };
  });
}

// ---------------- SETTINGS: TEAMS ----------------

let editingTeamId = null;
let teamSelectedMembers = new Set();
let teamQuotaValues = {}; // memberId -> Zahl (Soll-Anteil in %), während das Team-Modal offen ist

function renderTeamsSettings() {
  const list = document.getElementById("teamsList");
  if (!list) return;
  list.innerHTML = "";
  if (state.teams.length === 0) {
    list.innerHTML = '<p class="empty-state">Noch keine Teams. Lege eines an, um Soll-Anteile festzulegen.</p>';
  }
  state.teams.forEach((team) => {
    const rows = state.teamMembers.filter((tm) => tm.team_id === team.id);
    const sum = Math.round(rows.reduce((s, r) => s + Number(r.quota_percent), 0));
    const valid = rows.length > 0 && sum >= 98 && sum <= 100;
    const card = document.createElement("div");
    card.className = "team-card";
    card.innerHTML = `
      <div class="team-card-top">
        <div class="team-card-name">${escapeHtml(team.name)}</div>
        <span class="team-card-badge ${valid ? "valid" : "invalid"}">${sum}%</span>
      </div>
      <div class="team-card-members">${
        rows.length
          ? rows.map((r) => `${escapeHtml(memberName(r.member_id))} ${Math.round(Number(r.quota_percent))}%`).join(" · ")
          : "Keine Mitglieder"
      }</div>
      <button class="btn-secondary small team-edit-btn" data-id="${team.id}" style="margin-top:8px;">Bearbeiten</button>
    `;
    list.appendChild(card);
  });
  list.querySelectorAll(".team-edit-btn").forEach((btn) => {
    btn.onclick = () => {
      const team = state.teams.find((t) => t.id === btn.dataset.id);
      if (team) openTeamModal(team);
    };
  });
  document.getElementById("btnAddTeam").classList.toggle("hidden", state.teams.length >= 5);
}

function openTeamModal(team) {
  editingTeamId = team ? team.id : null;
  document.getElementById("teamModalTitle").textContent = team ? "Team bearbeiten" : "Neues Team";
  document.getElementById("teamName").value = team ? team.name : "";

  teamSelectedMembers = new Set(
    team ? state.teamMembers.filter((tm) => tm.team_id === team.id).map((tm) => tm.member_id) : []
  );
  teamQuotaValues = {};
  if (team) {
    state.teamMembers
      .filter((tm) => tm.team_id === team.id)
      .forEach((tm) => {
        teamQuotaValues[tm.member_id] = Number(tm.quota_percent);
      });
  }

  renderTeamMemberChips();
  renderTeamQuotaRows();
  document.getElementById("btnDeleteTeam").classList.toggle("hidden", !team);
  document.getElementById("teamModal").classList.add("show");
}

function closeTeamModal() {
  document.getElementById("teamModal").classList.remove("show");
  editingTeamId = null;
}

function renderTeamMemberChips() {
  const wrap = document.getElementById("teamMemberChips");
  wrap.innerHTML = "";
  if (state.members.length === 0) {
    wrap.innerHTML = '<p class="hint">Noch keine Mitglieder in der WG.</p>';
    return;
  }
  state.members.forEach((m) => {
    const chip = document.createElement("div");
    chip.className = "assignee-chip" + (teamSelectedMembers.has(m.id) ? " selected" : "");
    chip.textContent = m.name;
    chip.onclick = () => {
      if (teamSelectedMembers.has(m.id)) {
        teamSelectedMembers.delete(m.id);
        delete teamQuotaValues[m.id];
      } else {
        teamSelectedMembers.add(m.id);
        if (teamQuotaValues[m.id] === undefined) teamQuotaValues[m.id] = 0;
      }
      renderTeamMemberChips();
      renderTeamQuotaRows();
    };
    wrap.appendChild(chip);
  });
}

function renderTeamQuotaRows() {
  const wrap = document.getElementById("teamQuotaRows");
  wrap.innerHTML = "";
  state.members
    .filter((m) => teamSelectedMembers.has(m.id))
    .forEach((m) => {
      const row = document.createElement("div");
      row.className = "team-quota-row";
      row.innerHTML = `
        <div class="team-quota-name">${escapeHtml(m.name)}</div>
        <input type="number" min="0" max="100" step="1" class="quota-number-input" data-id="${m.id}" value="${teamQuotaValues[m.id] ?? 0}">
        <span class="quota-percent-sign">%</span>
      `;
      wrap.appendChild(row);
    });
  wrap.querySelectorAll(".quota-number-input").forEach((inp) => {
    inp.oninput = (e) => {
      teamQuotaValues[e.target.dataset.id] = Number(e.target.value) || 0;
      renderTeamQuotaSumBox();
    };
  });
  renderTeamQuotaSumBox();
}

function renderTeamQuotaSumBox() {
  const box = document.getElementById("teamQuotaSumBox");
  if (!box) return;
  if (teamSelectedMembers.size === 0) {
    box.textContent = "Noch keine Mitglieder im Team";
    box.className = "quota-sum-box invalid";
    return;
  }
  const sum = Math.round(Object.values(teamQuotaValues).reduce((a, b) => a + Number(b || 0), 0));
  const valid = sum >= 98 && sum <= 100;
  box.textContent = valid ? `Summe: ${sum}% ✓` : `Summe: ${sum}% (muss zwischen 98% und 100% liegen)`;
  box.className = "quota-sum-box " + (valid ? "valid" : "invalid");
}

document.getElementById("btnTeamEvenSplit").onclick = () => {
  const ids = Array.from(teamSelectedMembers);
  const n = ids.length;
  if (n === 0) return;
  const base = Math.floor(100 / n);
  const remainder = 100 - base * n;
  ids.forEach((id, idx) => {
    teamQuotaValues[id] = base + (idx < remainder ? 1 : 0);
  });
  renderTeamQuotaRows();
};

document.getElementById("btnAddTeam").onclick = () => {
  if (state.teams.length >= 5) return showToast("Maximal 5 Teams möglich.");
  openTeamModal(null);
};
document.getElementById("btnCancelTeam").onclick = closeTeamModal;

document.getElementById("btnSaveTeam").onclick = async () => {
  const name = document.getElementById("teamName").value.trim();
  if (!name) return showToast("Bitte einen Teamnamen eingeben.");
  if (teamSelectedMembers.size === 0) return showToast("Bitte mindestens ein Mitglied auswählen.");
  const sum = Math.round(Object.values(teamQuotaValues).reduce((a, b) => a + Number(b || 0), 0));
  if (sum < 98 || sum > 100) return showToast("Die Soll-Anteile müssen zusammen zwischen 98% und 100% ergeben.");

  let teamId = editingTeamId;
  if (teamId) {
    const { error } = await sb.from("teams").update({ name }).eq("id", teamId);
    if (error) return showToast("Fehler: " + error.message);
  } else {
    const { data, error } = await sb.from("teams").insert({ wg_id: state.wg.id, name }).select().single();
    if (error) return showToast("Fehler: " + error.message);
    teamId = data.id;
  }

  // Team-Mitgliedschaften abgleichen: abgewählte Personen entfernen, Rest upserten.
  const existingRows = state.teamMembers.filter((tm) => tm.team_id === teamId);
  for (const tm of existingRows) {
    if (!teamSelectedMembers.has(tm.member_id)) {
      await sb.from("team_members").delete().eq("team_id", teamId).eq("member_id", tm.member_id);
    }
  }
  const upserts = Array.from(teamSelectedMembers).map((memberId) => {
    const existing = existingRows.find((tm) => tm.member_id === memberId);
    return {
      team_id: teamId,
      member_id: memberId,
      quota_percent: Number(teamQuotaValues[memberId]) || 0,
      points: existing ? existing.points : 0,
    };
  });
  if (upserts.length) {
    const { error } = await sb.from("team_members").upsert(upserts, { onConflict: "team_id,member_id" });
    if (error) return showToast("Fehler: " + error.message);
  }

  // Jede tatsächliche Soll-Anteil-Änderung (neues Mitglied im Team oder
  // geänderter Wert) im Verlaufs-Protokoll festhalten, MIT Datum - das ist
  // die Grundlage dafür, dass die Fairness-Rechnung alte Erledigungen mit der
  // damals gültigen Quote bewertet und neue mit der neuen (siehe
  // historicalDeficitsForScope). Unverändertes wird NICHT neu protokolliert.
  const historyInserts = upserts
    .filter((u) => {
      const existing = existingRows.find((tm) => tm.member_id === u.member_id);
      const prevQuota = existing ? Number(existing.quota_percent) : null;
      return prevQuota === null || Math.abs(prevQuota - Number(u.quota_percent)) > 0.001;
    })
    .map((u) => ({ team_id: u.team_id, member_id: u.member_id, quota_percent: u.quota_percent }));
  if (historyInserts.length) {
    const { error } = await sb.from("quota_history").insert(historyInserts);
    if (error) showToast("⚠️ Soll-Änderung konnte nicht protokolliert werden: " + error.message);
  }

  closeTeamModal();
  await loadData();
  await renderAll();
  showToast("Team gespeichert ✓");
};

document.getElementById("btnDeleteTeam").onclick = async () => {
  if (!editingTeamId) return;
  if (!confirm("Dieses Team wirklich löschen?")) return;
  // Aufgaben, die (auch) dieses Team nutzen, von der Teamzuordnung befreien,
  // damit sie nicht "verwaist" auf ein gelöschtes Team zeigen.
  const affectedTasks = state.tasks.filter((t) => t.team_ids && t.team_ids.includes(editingTeamId));
  for (const t of affectedTasks) {
    const newTeamIds = t.team_ids.filter((id) => id !== editingTeamId);
    await sb.from("tasks").update({ team_ids: newTeamIds }).eq("id", t.id);
  }
  await sb.from("teams").delete().eq("id", editingTeamId);
  closeTeamModal();
  await loadData();
  await renderAll();
  showToast("Team gelöscht ✓");
};

document.getElementById("btnReshuffle").onclick = async () => {
  if (
    !confirm(
      "Die Zuteilungen ab nächster Woche neu mischen? Die laufende Woche bleibt unverändert bestehen."
    )
  )
    return;
  // Nur Zuteilungen AB NÄCHSTER Woche löschen - die laufende Woche ist
  // bereits in Arbeit/geplant und bleibt unangetastet. planHorizon() plant
  // die frei gewordenen Wochen danach neu und berücksichtigt dabei die
  // (unverändert gebliebene) laufende Woche weiterhin korrekt als bereits
  // vergeben.
  const currentWeekStartStr = isoDateOnly(getWeekStart(new Date()));
  const taskIds = state.tasks.map((t) => t.id);
  if (taskIds.length > 0) {
    await sb.from("task_assignments").delete().in("task_id", taskIds).gt("week_start", currentWeekStartStr);
  }
  await loadData();
  await planHorizon();
  await renderAll();
  showToast("Neu gemischt ✓ (ab nächster Woche)");
};

document.getElementById("btnLeaveWg").onclick = () => {
  if (!confirm("WG wirklich verlassen? Du kannst jederzeit mit dem Beitrittscode wieder beitreten.")) return;
  if (sb && sb.removeAllChannels) sb.removeAllChannels();
  localStorage.removeItem(LS.wgId);
  localStorage.removeItem(LS.wgCode);
  localStorage.removeItem(LS.wgName);
  localStorage.removeItem(LS.memberId);
  state = {
    wg: null,
    members: [],
    tasks: [],
    completions: [],
    taskAssignments: [],
    teams: [],
    teamMembers: [],
    me: null,
    homeFilter: "all",
  };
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
  await loadData();
  await renderAll();
};

document.getElementById("btnResetAll").onclick = async () => {
  if (
    !confirm(
      "Wirklich ALLES zurücksetzen? Das setzt alle Punktestände auf 0, löscht den kompletten Verlauf und die aktuelle/vorgeplante Wochenzuteilung unwiderruflich."
    )
  )
    return;

  const taskIds = state.tasks.map((t) => t.id);

  await sb.from("members").update({ points: 0 }).eq("wg_id", state.wg.id);

  const teamIds = state.teams.map((t) => t.id);
  if (teamIds.length > 0) {
    await sb.from("team_members").update({ points: 0 }).in("team_id", teamIds);
  }

  if (taskIds.length > 0) {
    // Verlauf und Wochenzuteilungen komplett löschen, damit die Planung
    // wirklich bei null anfängt (sonst "erinnert" sich die Fairness-Logik
    // bzw. die 2-Wochen-Rotationsregel noch an Längst-Zurückgesetztes).
    await sb.from("completions").delete().in("task_id", taskIds);
    await sb.from("task_assignments").delete().in("task_id", taskIds);

    // last_done_at je Aufgabe so weit zurückdatieren, dass sie sofort wieder
    // fällig ist - sonst bliebe jede Aufgabe trotz gelöschter Planung noch
    // tagelang "nicht fällig" (weil last_done_at z.B. erst von vor 5 Minuten
    // stammt) und "Nächste Woche planen" würde weiterhin ins Leere laufen.
    const now = Date.now();
    const updates = state.tasks.map((t) => {
      const freshDueDate = new Date(now - t.cycle_days * 86400000 - 60000).toISOString();
      return sb.from("tasks").update({ last_done_at: freshDueDate }).eq("id", t.id);
    });
    await Promise.all(updates);
  }

  await loadData();
  await renderAll();
  showToast("Alles zurückgesetzt ✓");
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
setInterval(async () => {
  if (document.getElementById("app").classList.contains("show")) {
    await planHorizon(); // No-op außer wenn eine neue Woche in den Horizont nachrückt, falls der Tab offen bleibt
    renderHomeTaskList();
    renderTasksView();
  }
}, 60000);

boot();
