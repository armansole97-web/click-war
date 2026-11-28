import express from "express";
import Database from "better-sqlite3";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config();
const app = express();
const db = new Database("clickwar.sqlite");
const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  language TEXT DEFAULT 'en',
  balance REAL DEFAULT 100,
  rate REAL DEFAULT 10,
  last_claim INTEGER DEFAULT (strftime('%s','now')),
  level INTEGER DEFAULT 1,
  invited_by TEXT,
  created_at INTEGER DEFAULT (strftime('%s','now'))
);
CREATE TABLE IF NOT EXISTS referrals (
  inviter_id TEXT NOT NULL,
  invited_id TEXT UNIQUE NOT NULL,
  created_at INTEGER DEFAULT (strftime('%s','now'))
);
`);

app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

function verifyTelegram(initData) {
  if (!BOT_TOKEN || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheck = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(calculated, "hex"))) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now()/1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get("user") || "null"); } catch { return null; }
}

function currentUser(req, res, next) {
  const initData = req.headers["x-telegram-init-data"];
  const telegramUser = verifyTelegram(initData);
  if (!telegramUser?.id) return res.status(401).json({ error: "Open this app inside Telegram." });
  const id = String(telegramUser.id);
  let user = db.prepare("SELECT * FROM users WHERE telegram_id=?").get(id);
  if (!user) {
    const ref = String(req.headers["x-start-param"] || "").replace(/^ref_/, "");
    const validInviter = ref && ref !== id && db.prepare("SELECT telegram_id FROM users WHERE telegram_id=?").get(ref);
    db.prepare(`INSERT INTO users (telegram_id, username, first_name, invited_by)
      VALUES (?, ?, ?, ?)`).run(id, telegramUser.username || "", telegramUser.first_name || "", validInviter ? ref : null);
    if (validInviter) {
      db.prepare("INSERT OR IGNORE INTO referrals (inviter_id, invited_id) VALUES (?,?)").run(ref, id);
      db.prepare("UPDATE users SET balance=balance+250 WHERE telegram_id=?").run(ref);
      db.prepare("UPDATE users SET balance=balance+250 WHERE telegram_id=?").run(id);
    }
    user = db.prepare("SELECT * FROM users WHERE telegram_id=?").get(id);
  }
  req.user = user;
  next();
}

function accrued(user) {
  const now = Math.floor(Date.now()/1000);
  const elapsed = Math.max(0, Math.min(now - user.last_claim, 8 * 3600));
  return { now, elapsed, earned: elapsed * user.rate / 3600 };
}

app.get("/api/me", currentUser, (req,res) => {
  const u = req.user, a = accrued(u);
  res.json({ id:u.telegram_id, username:u.username, firstName:u.first_name, language:u.language,
    balance:Number(u.balance.toFixed(4)), rate:u.rate, level:u.level,
    pending:Number(a.earned.toFixed(4)), elapsed:a.elapsed, maxOfflineHours:8 });
});

app.post("/api/claim", currentUser, (req,res) => {
  const u = req.user, a = accrued(u);
  db.prepare("UPDATE users SET balance=balance+?, last_claim=? WHERE telegram_id=?")
    .run(a.earned, a.now, u.telegram_id);
  const fresh = db.prepare("SELECT balance FROM users WHERE telegram_id=?").get(u.telegram_id);
  res.json({ balance:Number(fresh.balance.toFixed(4)), claimed:Number(a.earned.toFixed(4)) });
});

app.post("/api/upgrade", currentUser, (req,res) => {
  const u = req.user;
  const cost = Math.floor(250 * Math.pow(1.7, u.level - 1));
  const tx = db.transaction(() => {
    const fresh = db.prepare("SELECT * FROM users WHERE telegram_id=?").get(u.telegram_id);
    const accruedNow = accrued(fresh);
    const total = fresh.balance + accruedNow.earned;
    if (total < cost) return { error:"NOT_ENOUGH", cost, balance:total };
    db.prepare(`UPDATE users SET balance=?, rate=rate+5, level=level+1, last_claim=? WHERE telegram_id=?`)
      .run(total - cost, accruedNow.now, u.telegram_id);
    return { balance:Number((total-cost).toFixed(4)), rate:fresh.rate+5, level:fresh.level+1, cost };
  });
  const result = tx();
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.get("/api/referrals", currentUser, (req,res) => {
  const count = db.prepare("SELECT COUNT(*) AS n FROM referrals WHERE inviter_id=?").get(req.user.telegram_id).n;
  res.json({ count, rewardPerInvite:250 });
});

app.post("/api/language", currentUser, (req,res) => {
  const language = req.body?.language === "fa" ? "fa" : "en";
  db.prepare("UPDATE users SET language=? WHERE telegram_id=?").run(language, req.user.telegram_id);
  res.json({ language });
});

app.get("/health", (_req,res) => res.json({ ok:true, app:"CLICK WAR" }));
app.listen(PORT, () => console.log(`CLICK WAR running on port ${PORT}`));
