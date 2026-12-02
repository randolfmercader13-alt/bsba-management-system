const express = require("express");
const Database = require("better-sqlite3");
const path = require("path");
const crypto = require("crypto");

const app = express();
const db = new Database(path.join(__dirname, "portal.db"));
db.pragma("busy_timeout = 5000");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ---------- Auth ----------
const sessions = new Map();

function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  const user = sessions.get(token);
  if (!user) return res.status(401).json({ error: "Please log in again." });
  req.user = user;
  next();
}

function adminOnly(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admins only." });
  next();
}

// ---------- Live updates (Server-Sent Events) ----------
const clients = new Set();

app.get("/api/events", (req, res) => {
  const user = sessions.get(req.query.token);
  if (!user) return res.status(401).end();

  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  res.write("retry: 2000\n\n");

  clients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => {
    clearInterval(ping);
    clients.delete(res);
  });
});

function broadcast() {
  for (const res of clients) res.write(`data: ${JSON.stringify({ type: "refresh" })}\n\n`);
}

// Any successful change (add, approve, reject, delete, reserve) notifies everyone
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.path !== "/login") {
    res.on("finish", () => {
      if (res.statusCode < 400) broadcast();
    });
  }
  next();
});

app.post("/api/login", (req, res) => {
  const { role, username, password } = req.body;
  const user = db
    .prepare("SELECT role, username, name FROM users WHERE role = ? AND username = ? AND password = ?")
    .get(role, username, password);
  if (!user) return res.status(401).json({ error: "Invalid credentials" });
  const token = crypto.randomUUID();
  sessions.set(token, user);
  res.json({ token, ...user });
});

// ---------- Transactions ----------
const STATUSES = ["Pending", "Approved", "Rejected"];

app.get("/api/transactions", auth, (req, res) => {
  if (req.user.role === "admin") {
    return res.json(db.prepare("SELECT * FROM transactions ORDER BY id DESC").all());
  }
  res.json(
    db.prepare("SELECT * FROM transactions WHERE student_id = ? ORDER BY id DESC").all(req.user.username)
  );
});

app.post("/api/transactions", auth, (req, res) => {
  const type = (req.body.type || "").trim();
  const details = (req.body.details || "").trim();
  if (!type || !details) return res.status(400).json({ error: "Type and details are required." });

  let studentId, name, status;
  if (req.user.role === "admin") {
    const student = db
      .prepare("SELECT username, name FROM users WHERE role = 'student' AND username = ?")
      .get((req.body.student_id || "").trim());
    if (!student) return res.status(400).json({ error: "Student ID not found." });
    studentId = student.username;
    name = student.name;
    status = "Approved";
  } else {
    studentId = req.user.username;
    name = req.user.name;
    status = "Pending";
  }

  db.prepare(
    "INSERT INTO transactions (student_id, name, type, details, status) VALUES (?, ?, ?, ?, ?)"
  ).run(studentId, name, type, details, status);
  res.json({ ok: true });
});

app.patch("/api/transactions/:id", auth, adminOnly, (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status." });
  db.prepare("UPDATE transactions SET status = ? WHERE id = ?").run(status, req.params.id);
  res.json({ ok: true });
});

app.delete("/api/transactions/:id", auth, adminOnly, (req, res) => {
  db.prepare("DELETE FROM transactions WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

// ---------- Rooms ----------
app.get("/api/rooms", auth, (req, res) => {
  res.json(db.prepare("SELECT * FROM rooms ORDER BY name").all());
});

app.post("/api/rooms", auth, adminOnly, (req, res) => {
  const name = (req.body.name || "").trim();
  const capacity = (req.body.capacity || "").trim();
  const type = (req.body.type || "").trim();
  if (!name) return res.status(400).json({ error: "Room name is required." });
  if (db.prepare("SELECT 1 FROM rooms WHERE name = ?").get(name)) {
    return res.status(409).json({ error: "A room with that name already exists." });
  }
  db.prepare("INSERT INTO rooms (name, capacity, type, status) VALUES (?, ?, ?, 'Available')").run(
    name, capacity, type
  );
  res.json({ ok: true });
});

app.patch("/api/rooms/:id", auth, adminOnly, (req, res) => {
  const { status } = req.body;
  if (!["Available", "Unavailable"].includes(status)) {
    return res.status(400).json({ error: "Invalid status." });
  }
  db.prepare("UPDATE rooms SET status = ? WHERE id = ?").run(status, req.params.id);
  res.json({ ok: true });
});

app.delete("/api/rooms/:id", auth, adminOnly, (req, res) => {
  db.prepare("DELETE FROM rooms WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

// ---------- Availability ----------
app.get("/api/availability", auth, (req, res) => {
  const { date, start, end } = req.query;
  if (!date || !start || !end) return res.status(400).json({ error: "Date, start and end are required." });
  if (start >= end) return res.status(400).json({ error: "End time must be after start time." });

  const rooms = db.prepare("SELECT * FROM rooms ORDER BY name").all();
  const busy = new Set(
    db
      .prepare(
        "SELECT room FROM reservations WHERE status = 'Approved' AND date = ? AND start_time < ? AND ? < end_time"
      )
      .all(date, end, start)
      .map((r) => r.room)
  );

  res.json(
    rooms.map((r) => {
      let reason = "";
      if (r.status !== "Available") reason = "Closed / under maintenance";
      else if (busy.has(r.name)) reason = "Already booked for this time";
      return { ...r, available: reason === "", reason };
    })
  );
});

// Approved bookings from today onward (no personal names, so students can see them)
app.get("/api/schedule", auth, (req, res) => {
  res.json(
    db
      .prepare(
        `SELECT room, date, start_time, end_time FROM reservations
         WHERE status = 'Approved' AND date >= date('now', 'localtime')
         ORDER BY date, start_time`
      )
      .all()
  );
});

// ---------- Reservations ----------
function hasConflict(room, date, start, end, excludeId = 0) {
  return !!db
    .prepare(
      `SELECT 1 FROM reservations
       WHERE room = ? AND date = ? AND status = 'Approved' AND id <> ?
       AND start_time < ? AND ? < end_time`
    )
    .get(room, date, excludeId, end, start);
}

app.get("/api/reservations", auth, (req, res) => {
  if (req.user.role === "admin") {
    return res.json(db.prepare("SELECT * FROM reservations ORDER BY date DESC, start_time DESC").all());
  }
  res.json(
    db
      .prepare("SELECT * FROM reservations WHERE student_id = ? ORDER BY date DESC, start_time DESC")
      .all(req.user.username)
  );
});

app.post("/api/reservations", auth, (req, res) => {
  const { room, date, start_time, end_time } = req.body;
  if (!room || !date || !start_time || !end_time) {
    return res.status(400).json({ error: "Room, date and time are required." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start_time) || !/^\d{2}:\d{2}$/.test(end_time)) {
    return res.status(400).json({ error: "Invalid date or time format." });
  }
  if (start_time >= end_time) return res.status(400).json({ error: "End time must be after start time." });

  const r = db.prepare("SELECT * FROM rooms WHERE name = ?").get(room);
  if (!r) return res.status(404).json({ error: "Room not found." });
  if (r.status !== "Available") return res.status(409).json({ error: "That room is currently unavailable." });
  if (hasConflict(room, date, start_time, end_time)) {
    return res.status(409).json({ error: "That room is already booked for this time." });
  }

  const isAdmin = req.user.role === "admin";
  const studentId = isAdmin ? "admin" : req.user.username;
  const name = isAdmin ? (req.body.name || "").trim() || "Admin" : req.user.name;
  const status = isAdmin ? "Approved" : "Pending";

  db.prepare(
    "INSERT INTO reservations (student_id, name, room, date, start_time, end_time, status) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(studentId, name, room, date, start_time, end_time, status);
  res.json({ ok: true, status });
});

app.patch("/api/reservations/:id", auth, adminOnly, (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status." });
  const resv = db.prepare("SELECT * FROM reservations WHERE id = ?").get(req.params.id);
  if (!resv) return res.status(404).json({ error: "Reservation not found." });
  if (status === "Approved" && hasConflict(resv.room, resv.date, resv.start_time, resv.end_time, resv.id)) {
    return res.status(409).json({ error: "Another approved booking already uses that room and time." });
  }
  db.prepare("UPDATE reservations SET status = ? WHERE id = ?").run(status, req.params.id);
  res.json({ ok: true });
});

app.delete("/api/reservations/:id", auth, (req, res) => {
  if (req.user.role === "admin") {
    db.prepare("DELETE FROM reservations WHERE id = ?").run(req.params.id);
  } else {
    db.prepare("DELETE FROM reservations WHERE id = ? AND student_id = ?").run(req.params.id, req.user.username);
  }
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});