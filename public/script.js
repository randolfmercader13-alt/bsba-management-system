let token = null;
let currentUser = null;
let transactions = [];
let events = null;
let refreshTimer = null;
let pollTimer = null;
let refreshing = false;

const $ = (id) => document.getElementById(id);
const isAdmin = () => currentUser && currentUser.role === "admin";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function badge(status) {
  const cls = status === "Approved" ? "badge-approved" : status === "Rejected" ? "badge-rejected" : "badge-pending";
  return `<span class="badge px-3 py-2 ${cls}">${esc(status)}</span>`;
}

function showMsg(el, text, ok = true) {
  el.textContent = text;
  el.className = `small fw-semibold ${ok ? "text-success" : "text-danger"}`;
}

function toast(text) {
  const el = document.createElement("div");
  el.className = "toast-msg";
  el.textContent = text;
  $("toastBox").appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

async function api(url, method = "GET", body) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token) logout();
    throw new Error(data.error || "Request failed");
  }
  return data;
}

// ---------- Login / Logout ----------
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const data = await api("/api/login", "POST", {
      role: $("userRole").value,
      username: $("loginUser").value.trim(),
      password: $("loginPass").value
    });
    token = data.token;
    currentUser = data;
    $("loginError").classList.add("hidden");
    $("loginSection").classList.add("hidden");
    $("dashboardSection").classList.remove("hidden");
    applyRole();
    await loadAll();
    connectEvents();
    startPolling();
  } catch (err) {
    $("loginError").classList.remove("hidden");
  }
});

function logout() {
  if (events) {
    events.close();
    events = null;
  }
  clearInterval(pollTimer);
  token = null;
  currentUser = null;
  $("dashboardSection").classList.add("hidden");
  $("loginSection").classList.remove("hidden");
  $("loginForm").reset();
}
$("logoutBtn").addEventListener("click", logout);

function applyRole() {
  const admin = isAdmin();
  document.querySelectorAll(".admin-only").forEach((el) => el.classList.toggle("hidden", !admin));
  $("welcomeUser").textContent = `Logged in as: ${currentUser.name || currentUser.username}`;
  $("navRoleTitle").textContent = admin ? "Administrator Portal" : "Student Portal";
  $("bannerText").textContent = admin
    ? "Review, approve, reject and manage all student transactions."
    : "Submit your transactions and track their status in real time.";
  $("txTitle").textContent = admin ? "Student Financial & Document Transactions" : "My Transactions";
  $("txSubmitBtn").textContent = admin ? "Add Transaction" : "Submit Request";
}

async function loadAll() {
  await loadTransactions();
}

// ---------- Live updates ----------
function snapshot() {
  const m = {};
  transactions.forEach((t) => (m["t" + t.id] = { label: t.type, status: t.status }));
  return m;
}

async function refreshAll() {
  if (!token || refreshing) return;
  refreshing = true;
  const before = snapshot();
  try {
    await loadAll();
    if (!isAdmin()) {
      const after = snapshot();
      for (const k in after) {
        if (before[k] && before[k].status !== after[k].status) {
          toast(`Transaction: ${after[k].label} was ${after[k].status}.`);
        }
      }
    }
  } catch (err) {
    /* ignore, the next update will try again */
  } finally {
    refreshing = false;
  }
}

// Backup in case the live connection is blocked: re-check every 4 seconds
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!document.hidden) refreshAll();
  }, 4000);
}

function connectEvents() {
  if (events) events.close();
  let opened = false;
  events = new EventSource("/api/events?token=" + encodeURIComponent(token));
  events.onopen = () => {
    if (opened) refreshAll(); // reconnected, so catch up on anything missed
    opened = true;
  };
  events.onmessage = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshAll, 150);
  };
}

// ---------- Transactions ----------
async function loadTransactions() {
  transactions = await api("/api/transactions");
  renderTransactions();
}

function renderTransactions() {
  const q = $("searchTransaction").value.toLowerCase();
  const st = $("filterStatus").value;
  const data = transactions.filter(
    (tx) =>
      (tx.name.toLowerCase().includes(q) || tx.student_id.toLowerCase().includes(q)) &&
      (st === "all" || tx.status === st)
  );

  const body = $("transactionTableBody");
  if (data.length === 0) {
    body.innerHTML = `<tr><td colspan="${isAdmin() ? 6 : 5}" class="text-center text-muted">No transactions found.</td></tr>`;
    return;
  }

  body.innerHTML = data
    .map(
      (tx) => `
      <tr>
        <td>${esc(tx.student_id)}</td>
        <td><strong>${esc(tx.name)}</strong></td>
        <td>${esc(tx.type)}</td>
        <td>${esc(tx.details)}</td>
        <td>${badge(tx.status)}</td>
        ${
          isAdmin()
            ? `<td class="text-nowrap">
                <button class="btn btn-sm btn-success" data-act="tx-status" data-id="${tx.id}" data-status="Approved">Approve</button>
                <button class="btn btn-sm btn-warning" data-act="tx-status" data-id="${tx.id}" data-status="Rejected">Reject</button>
                <button class="btn btn-sm btn-outline-danger" data-act="tx-delete" data-id="${tx.id}">Delete</button>
              </td>`
            : ""
        }
      </tr>`
    )
    .join("");
}

$("searchTransaction").addEventListener("input", renderTransactions);
$("filterStatus").addEventListener("change", renderTransactions);

$("txForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/transactions", "POST", {
      student_id: $("txStudentId").value.trim(),
      type: $("txType").value,
      details: $("txDetails").value.trim()
    });
    $("txForm").reset();
    showMsg($("txMessage"), isAdmin() ? "Transaction added." : "Request submitted. Please wait for admin approval.");
    await loadTransactions();
  } catch (err) {
    showMsg($("txMessage"), err.message, false);
  }
});

// ---------- Button actions ----------
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const { act, id, status } = btn.dataset;

  try {
    if (act === "tx-status") {
      await api(`/api/transactions/${id}`, "PATCH", { status });
      await loadTransactions();
    } else if (act === "tx-delete") {
      if (!confirm("Delete this transaction?")) return;
      await api(`/api/transactions/${id}`, "DELETE");
      await loadTransactions();
    }
  } catch (err) {
    alert(err.message);
  }
});