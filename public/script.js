let token = null;
let currentUser = null;
let transactions = [];
let rooms = [];
let reservations = [];
let schedule = [];
let events = null;
let refreshTimer = null;
let pollTimer = null;
let refreshing = false;
let lastQuery = null;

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
  lastQuery = null;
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
    ? "Manage all student transactions, rooms and room reservations."
    : "Submit your transactions and check which rooms are free for your next class.";
  $("txTitle").textContent = admin ? "Student Financial & Document Transactions" : "My Transactions";
  $("txSubmitBtn").textContent = admin ? "Add Transaction" : "Submit Request";
  $("resTitle").textContent = admin ? "All Room Reservations" : "My Room Reservations";
  $("availDate").min = new Date().toLocaleDateString("en-CA");
}

async function loadAll() {
  await Promise.all([loadTransactions(), loadRooms(), loadReservations(), loadSchedule()]);
}

// ---------- Live updates ----------
function snapshot() {
  const m = {};
  transactions.forEach((t) => (m["t" + t.id] = { label: t.type, status: t.status }));
  reservations.forEach((r) => (m["r" + r.id] = { label: `${r.room} on ${r.date}`, status: r.status }));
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
          toast(`${k[0] === "t" ? "Transaction" : "Reservation"}: ${after[k].label} was ${after[k].status}.`);
        }
      }
    }
    await runAvailability();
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

// ---------- Rooms ----------
async function loadRooms() {
  rooms = await api("/api/rooms");
  renderRooms();
}

function renderRooms() {
  $("roomGrid").innerHTML = rooms
    .map((room) => {
      const open = room.status === "Available";
      return `
      <div class="col-md-4">
        <div class="card h-100 border shadow-sm p-3">
          <div class="card-body">
            <h5 class="card-title fw-bold">${esc(room.name)}</h5>
            <p class="text-muted small mb-2">${esc(room.type)} • Capacity: ${esc(room.capacity)}</p>
            <p class="fw-semibold mb-2">Status: <span class="${open ? "text-success" : "text-danger"}">${esc(room.status)}</span></p>
            ${
              isAdmin()
                ? `<button class="btn btn-sm btn-outline-dark" data-act="room-toggle" data-id="${room.id}" data-status="${open ? "Unavailable" : "Available"}">
                     Mark ${open ? "Unavailable" : "Available"}
                   </button>
                   <button class="btn btn-sm btn-outline-danger" data-act="room-delete" data-id="${room.id}">Delete</button>`
                : ""
            }
          </div>
        </div>
      </div>`;
    })
    .join("");
}

$("roomForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/rooms", "POST", {
      name: $("newRoomName").value,
      capacity: $("newRoomCapacity").value,
      type: $("newRoomType").value
    });
    $("roomForm").reset();
    showMsg($("roomMessage"), "Room added.");
    await loadRooms();
  } catch (err) {
    showMsg($("roomMessage"), err.message, false);
  }
});

// ---------- Find & reserve ----------
async function runAvailability() {
  if (!lastQuery) return;
  const { date, start, end } = lastQuery;
  const list = await api(`/api/availability?date=${date}&start=${start}&end=${end}`);
  const free = list.filter((r) => r.available).length;
  showMsg(
    $("availMessage"),
    free ? `${free} room(s) available on ${date}, ${start} to ${end}.` : `No rooms are available on ${date}, ${start} to ${end}.`,
    free > 0
  );
  $("availGrid").innerHTML = list
    .map(
      (r) => `
      <div class="col-md-4">
        <div class="card h-100 border p-3">
          <h6 class="fw-bold mb-1">${esc(r.name)}</h6>
          <p class="text-muted small mb-2">${esc(r.type)} • ${esc(r.capacity)}</p>
          ${
            r.available
              ? `<button class="btn btn-sm btn-dark" data-act="reserve" data-room="${esc(r.name)}">${isAdmin() ? "Reserve" : "Request this room"}</button>`
              : `<span class="text-danger small fw-semibold">${esc(r.reason)}</span>`
          }
        </div>
      </div>`
    )
    .join("");
}

$("availForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  lastQuery = { date: $("availDate").value, start: $("availStart").value, end: $("availEnd").value };
  try {
    await runAvailability();
  } catch (err) {
    $("availGrid").innerHTML = "";
    showMsg($("availMessage"), err.message, false);
  }
});

// ---------- Reservations ----------
async function loadReservations() {
  reservations = await api("/api/reservations");
  renderReservations();
}

function renderReservations() {
  const body = $("reservationTableBody");
  if (reservations.length === 0) {
    body.innerHTML = `<tr><td colspan="${isAdmin() ? 6 : 5}" class="text-center text-muted">No reservations yet.</td></tr>`;
    return;
  }
  body.innerHTML = reservations
    .map(
      (r) => `
      <tr>
        <td><strong>${esc(r.room)}</strong></td>
        <td>${esc(r.date)}</td>
        <td>${esc(r.start_time)} - ${esc(r.end_time)}</td>
        ${isAdmin() ? `<td>${esc(r.name)}</td>` : ""}
        <td>${badge(r.status)}</td>
        <td class="text-nowrap">
          ${
            isAdmin()
              ? `<button class="btn btn-sm btn-success" data-act="res-status" data-id="${r.id}" data-status="Approved">Approve</button>
                 <button class="btn btn-sm btn-warning" data-act="res-status" data-id="${r.id}" data-status="Rejected">Reject</button>
                 <button class="btn btn-sm btn-outline-danger" data-act="res-delete" data-id="${r.id}">Delete</button>`
              : `<button class="btn btn-sm btn-outline-danger" data-act="res-delete" data-id="${r.id}">Cancel</button>`
          }
        </td>
      </tr>`
    )
    .join("");
}

async function loadSchedule() {
  schedule = await api("/api/schedule");
  const body = $("scheduleTableBody");
  body.innerHTML = schedule.length
    ? schedule
        .map((s) => `<tr><td>${esc(s.room)}</td><td>${esc(s.date)}</td><td>${esc(s.start_time)} - ${esc(s.end_time)}</td></tr>`)
        .join("")
    : `<tr><td colspan="3" class="text-center text-muted">No upcoming bookings.</td></tr>`;
}

// ---------- Button actions ----------
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const { act, id, status, room } = btn.dataset;

  try {
    if (act === "tx-status") {
      await api(`/api/transactions/${id}`, "PATCH", { status });
      await loadTransactions();
    } else if (act === "tx-delete") {
      if (!confirm("Delete this transaction?")) return;
      await api(`/api/transactions/${id}`, "DELETE");
      await loadTransactions();
    } else if (act === "room-toggle") {
      await api(`/api/rooms/${id}`, "PATCH", { status });
      await loadRooms();
      await runAvailability();
    } else if (act === "room-delete") {
      if (!confirm("Delete this room?")) return;
      await api(`/api/rooms/${id}`, "DELETE");
      await loadRooms();
      await runAvailability();
    } else if (act === "res-status") {
      await api(`/api/reservations/${id}`, "PATCH", { status });
      await Promise.all([loadReservations(), loadSchedule()]);
    } else if (act === "res-delete") {
      if (!confirm(isAdmin() ? "Delete this reservation?" : "Cancel this reservation?")) return;
      await api(`/api/reservations/${id}`, "DELETE");
      await Promise.all([loadReservations(), loadSchedule()]);
    } else if (act === "reserve") {
      const result = await api("/api/reservations", "POST", {
        room,
        date: lastQuery.date,
        start_time: lastQuery.start,
        end_time: lastQuery.end,
        name: $("resName").value
      });
      await Promise.all([loadReservations(), loadSchedule()]);
      await runAvailability();
      showMsg(
        $("availMessage"),
        result.status === "Approved"
          ? `${room} has been reserved.`
          : `Request for ${room} sent. Please wait for admin approval.`
      );
    }
  } catch (err) {
    alert(err.message);
  }
});