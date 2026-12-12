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

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});