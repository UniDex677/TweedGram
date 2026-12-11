import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { migrate, pool } from "./db.js";
import { sendSms, smsConfigured } from "./sms.js";

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error("JWT_SECRET is not set");
const PORT = Number(process.env.PORT ?? 3000);

type AuthedRequest = Request & { userId: number };

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json({ limit: "32kb" }));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const smsLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });

// ---------- helpers ----------

const usernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/, "username: 3-24 символа, a-z, 0-9, _");
const phoneSchema = z.string().trim().regex(/^\+[1-9]\d{7,14}$/, "телефон в формате +48123456789");
const passwordSchema = z.string().min(8).max(128);

function signToken(userId: number): string {
  return jwt.sign({ sub: String(userId) }, JWT_SECRET!, { expiresIn: "30d" });
}

function verifyToken(token: string): number | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET!) as jwt.JwtPayload;
    const id = Number(payload.sub);
    return Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

function auth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const userId = verifyToken(token);
  if (!userId) return res.status(401).json({ error: "unauthorized" });
  (req as AuthedRequest).userId = userId;
  next();
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

function publicUser(row: { id: string; username: string | null; display_name: string }) {
  return { id: Number(row.id), username: row.username, displayName: row.display_name };
}

function hashCode(code: string): string {
  return crypto.createHmac("sha256", JWT_SECRET!).update(code).digest("hex");
}

// ---------- realtime ----------

const sockets = new Map<number, Set<WebSocket>>();

function pushToUser(userId: number, payload: unknown) {
  const set = sockets.get(userId);
  if (!set) return;
  const data = JSON.stringify(payload);
  for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
}

async function createMessage(userId: number, chatId: number, text: string) {
  const chat = await pool.query("SELECT user_a, user_b FROM chats WHERE id = $1", [chatId]);
  const row = chat.rows[0];
  if (!row || (Number(row.user_a) !== userId && Number(row.user_b) !== userId)) return null;
  const ins = await pool.query(
    "INSERT INTO messages (chat_id, sender_id, text) VALUES ($1, $2, $3) RETURNING id, created_at",
    [chatId, userId, text],
  );
  const message = {
    id: Number(ins.rows[0].id),
    chatId,
    senderId: userId,
    text,
    createdAt: ins.rows[0].created_at,
  };
  pushToUser(Number(row.user_a), { type: "message", message });
  pushToUser(Number(row.user_b), { type: "message", message });
  return message;
}

// ---------- auth ----------

app.post(
  "/api/auth/register",
  authLimiter,
  wrap(async (req, res) => {
    const body = z
      .object({ username: usernameSchema, password: passwordSchema, displayName: z.string().trim().min(1).max(40).optional() })
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: body.error.issues[0]?.message ?? "invalid" });
    const { username, password } = body.data;
    const hash = await bcrypt.hash(password, 11);
    try {
      const r = await pool.query(
        "INSERT INTO users (username, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id, username, display_name",
        [username, hash, body.data.displayName ?? username],
      );
      const user = publicUser(r.rows[0]);
      res.json({ token: signToken(user.id), user });
    } catch (e: any) {
      if (e.code === "23505") return res.status(409).json({ error: "username занят" });
      throw e;
    }
  }),
);

app.post(
  "/api/auth/login",
  authLimiter,
  wrap(async (req, res) => {
    const body = z.object({ username: usernameSchema, password: z.string().max(128) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "invalid" });
    const r = await pool.query("SELECT id, username, display_name, password_hash FROM users WHERE username = $1", [
      body.data.username,
    ]);
    const row = r.rows[0];
    const ok = row?.password_hash ? await bcrypt.compare(body.data.password, row.password_hash) : false;
    if (!ok) return res.status(401).json({ error: "неверный логин или пароль" });
    const user = publicUser(row);
    res.json({ token: signToken(user.id), user });
  }),
);

app.post(
  "/api/auth/sms/request",
  smsLimiter,
  wrap(async (req, res) => {
    const body = z.object({ phone: phoneSchema }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: body.error.issues[0]?.message ?? "invalid" });
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    await pool.query(
      `INSERT INTO sms_codes (phone, code_hash, expires_at, attempts)
       VALUES ($1, $2, now() + interval '5 minutes', 0)
       ON CONFLICT (phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0`,
      [body.data.phone, hashCode(code)],
    );
    await sendSms(body.data.phone, `Код входа: ${code}`);
    res.json({ ok: true, devMode: !smsConfigured });
  }),
);

app.post(
  "/api/auth/sms/verify",
  authLimiter,
  wrap(async (req, res) => {
    const body = z.object({ phone: phoneSchema, code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "invalid" });
    const { phone, code } = body.data;
    const r = await pool.query("SELECT code_hash, expires_at, attempts FROM sms_codes WHERE phone = $1", [phone]);
    const row = r.rows[0];
    if (!row || new Date(row.expires_at) < new Date() || row.attempts >= 5) {
      return res.status(400).json({ error: "код недействителен, запроси новый" });
    }
    const a = Buffer.from(hashCode(code));
    const b = Buffer.from(row.code_hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      await pool.query("UPDATE sms_codes SET attempts = attempts + 1 WHERE phone = $1", [phone]);
      return res.status(400).json({ error: "неверный код" });
    }
    await pool.query("DELETE FROM sms_codes WHERE phone = $1", [phone]);
    const found = await pool.query("SELECT id, username, display_name FROM users WHERE phone = $1", [phone]);
    let userRow = found.rows[0];
    if (!userRow) {
      const created = await pool.query(
        "INSERT INTO users (phone, display_name) VALUES ($1, $2) RETURNING id, username, display_name",
        [phone, phone.slice(0, -4) + "••••"],
      );
      userRow = created.rows[0];
    }
    const user = publicUser(userRow);
    res.json({ token: signToken(user.id), user });
  }),
);

// ---------- users & chats ----------

app.get(
  "/api/me",
  auth,
  wrap(async (req, res) => {
    const r = await pool.query("SELECT id, username, display_name FROM users WHERE id = $1", [(req as AuthedRequest).userId]);
    if (!r.rows[0]) return res.status(401).json({ error: "unauthorized" });
    res.json({ user: publicUser(r.rows[0]) });
  }),
);

app.patch(
  "/api/me",
  auth,
  wrap(async (req, res) => {
    const body = z.object({ displayName: z.string().trim().min(1).max(40) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "invalid" });
    const r = await pool.query(
      "UPDATE users SET display_name = $1 WHERE id = $2 RETURNING id, username, display_name",
      [body.data.displayName, (req as AuthedRequest).userId],
    );
    res.json({ user: publicUser(r.rows[0]) });
  }),
);

app.get(
  "/api/users/search",
  auth,
  wrap(async (req, res) => {
    const q = String(req.query.q ?? "").trim().toLowerCase().replace(/^@/, "");
    if (q.length < 2) return res.json({ users: [] });
    const r = await pool.query(
      `SELECT id, username, display_name FROM users
       WHERE username LIKE $1 AND id <> $2 ORDER BY username LIMIT 20`,
      [q.replace(/[%_\\]/g, "\\$&") + "%", (req as AuthedRequest).userId],
    );
    res.json({ users: r.rows.map(publicUser) });
  }),
);

app.get(
  "/api/chats",
  auth,
  wrap(async (req, res) => {
    const me = (req as AuthedRequest).userId;
    const r = await pool.query(
      `SELECT c.id AS chat_id, u.id, u.username, u.display_name,
              m.id AS m_id, m.text AS m_text, m.sender_id AS m_sender, m.created_at AS m_created
       FROM chats c
       JOIN users u ON u.id = CASE WHEN c.user_a = $1 THEN c.user_b ELSE c.user_a END
       LEFT JOIN LATERAL (
         SELECT id, text, sender_id, created_at FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1
       ) m ON true
       WHERE c.user_a = $1 OR c.user_b = $1
       ORDER BY COALESCE(m.created_at, c.created_at) DESC`,
      [me],
    );
    res.json({
      chats: r.rows.map((row) => ({
        id: Number(row.chat_id),
        peer: publicUser(row),
        lastMessage: row.m_id
          ? { id: Number(row.m_id), text: row.m_text, senderId: Number(row.m_sender), createdAt: row.m_created }
          : null,
      })),
    });
  }),
);

app.post(
  "/api/chats",
  auth,
  wrap(async (req, res) => {
    const me = (req as AuthedRequest).userId;
    const body = z.object({ userId: z.number().int().positive() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "invalid" });
    const peerId = body.data.userId;
    if (peerId === me) return res.status(400).json({ error: "нельзя написать самому себе" });
    const peer = await pool.query("SELECT id, username, display_name FROM users WHERE id = $1", [peerId]);
    if (!peer.rows[0]) return res.status(404).json({ error: "пользователь не найден" });
    const [a, b] = me < peerId ? [me, peerId] : [peerId, me];
    const r = await pool.query(
      `INSERT INTO chats (user_a, user_b) VALUES ($1, $2)
       ON CONFLICT (user_a, user_b) DO UPDATE SET user_a = EXCLUDED.user_a RETURNING id`,
      [a, b],
    );
    res.json({ chat: { id: Number(r.rows[0].id), peer: publicUser(peer.rows[0]), lastMessage: null } });
  }),
);

app.get(
  "/api/chats/:id/messages",
  auth,
  wrap(async (req, res) => {
    const me = (req as AuthedRequest).userId;
    const chatId = Number(req.params.id);
    if (!Number.isInteger(chatId)) return res.status(400).json({ error: "invalid" });
    const before = req.query.before ? Number(req.query.before) : null;
    const access = await pool.query("SELECT 1 FROM chats WHERE id = $1 AND (user_a = $2 OR user_b = $2)", [chatId, me]);
    if (!access.rows[0]) return res.status(404).json({ error: "чат не найден" });
    const r = await pool.query(
      `SELECT id, sender_id, text, created_at FROM messages
       WHERE chat_id = $1 AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT 50`,
      [chatId, before],
    );
    res.json({
      messages: r.rows.reverse().map((m) => ({
        id: Number(m.id),
        chatId,
        senderId: Number(m.sender_id),
        text: m.text,
        createdAt: m.created_at,
      })),
    });
  }),
);

app.post(
  "/api/chats/:id/messages",
  auth,
  wrap(async (req, res) => {
    const body = z.object({ text: z.string().trim().min(1).max(4000) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "invalid" });
    const message = await createMessage((req as AuthedRequest).userId, Number(req.params.id), body.data.text);
    if (!message) return res.status(404).json({ error: "чат не найден" });
    res.json({ message });
  }),
);

// ---------- static client ----------

const here = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.resolve(here, "../../client/dist");
app.use(express.static(clientDist));
app.get(/^\/(?!api|ws).*/, (_req, res) => res.sendFile(path.join(clientDist, "index.html")));

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "internal error" });
});

// ---------- server + websocket ----------

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url ?? "", "http://localhost");
  const userId = verifyToken(url.searchParams.get("token") ?? "");
  if (!userId) {
    ws.close(4001, "unauthorized");
    return;
  }
  let set = sockets.get(userId);
  if (!set) sockets.set(userId, (set = new Set()));
  set.add(ws);

  let alive = true;
  ws.on("pong", () => (alive = true));
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 30_000);

  ws.on("message", async (raw) => {
    try {
      const msg = z
        .object({ type: z.literal("send"), chatId: z.number().int().positive(), text: z.string().trim().min(1).max(4000) })
        .parse(JSON.parse(raw.toString()));
      await createMessage(userId, msg.chatId, msg.text);
    } catch {
      /* ignore malformed frames */
    }
  });

  ws.on("close", () => {
    clearInterval(ping);
    set!.delete(ws);
    if (set!.size === 0) sockets.delete(userId);
  });
});

await migrate();
server.listen(PORT, () => console.log(`server listening on :${PORT}`));
