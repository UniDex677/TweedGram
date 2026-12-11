import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, Chat, connectSocket, getToken, Message, setToken, User } from "./api";

type Socket = ReturnType<typeof connectSocket>;

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(Boolean(getToken()));

  useEffect(() => {
    if (!getToken()) return;
    api
      .me()
      .then((r) => setUser(r.user))
      .catch(() => setToken(null))
      .finally(() => setBooting(false));
  }, []);

  if (booting) return <div className="center muted">Загрузка…</div>;
  if (!user) return <AuthScreen onAuth={(token, u) => (setToken(token), setUser(u))} />;
  return (
    <Messenger
      me={user}
      onLogout={() => {
        setToken(null);
        setUser(null);
      }}
    />
  );
}

// ---------------- auth ----------------

type Mode = "login" | "register" | "sms";

function AuthScreen({ onAuth }: { onAuth: (token: string, user: User) => void }) {
  const [mode, setMode] = useState<Mode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [phone, setPhone] = useState("+");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [devMode, setDevMode] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Нет соединения с сервером");
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      if (mode === "login") {
        const r = await api.login(username, password);
        onAuth(r.token, r.user);
      } else if (mode === "register") {
        const r = await api.register(username, password, displayName);
        onAuth(r.token, r.user);
      } else if (!codeSent) {
        const r = await api.smsRequest(phone.replace(/\s/g, ""));
        setDevMode(r.devMode);
        setCodeSent(true);
      } else {
        const r = await api.smsVerify(phone.replace(/\s/g, ""), code);
        onAuth(r.token, r.user);
      }
    });
  };

  const switchMode = (m: Mode) => {
    setMode(m);
    setError("");
    setCodeSent(false);
    setCode("");
  };

  return (
    <div className="center">
      <form className="card" onSubmit={submit}>
        <h1>Messenger</h1>
        <div className="tabs">
          {(["login", "register", "sms"] as Mode[]).map((m) => (
            <button type="button" key={m} className={mode === m ? "tab active" : "tab"} onClick={() => switchMode(m)}>
              {m === "login" ? "Вход" : m === "register" ? "Регистрация" : "По SMS"}
            </button>
          ))}
        </div>

        {mode !== "sms" && (
          <>
            <input placeholder="Логин (a-z, 0-9, _)" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
            {mode === "register" && (
              <input placeholder="Имя (необязательно)" value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={40} />
            )}
            <input
              type="password"
              placeholder="Пароль (мин. 8 символов)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              minLength={mode === "register" ? 8 : undefined}
              required
            />
          </>
        )}

        {mode === "sms" && (
          <>
            <input placeholder="+48123456789" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" disabled={codeSent} required />
            {codeSent && (
              <>
                <input placeholder="Код из SMS" value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" maxLength={6} autoFocus required />
                {devMode && <p className="muted small">SMS-провайдер не подключён: код смотри в логах сервера.</p>}
              </>
            )}
          </>
        )}

        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? "…" : mode === "sms" ? (codeSent ? "Войти" : "Получить код") : mode === "login" ? "Войти" : "Создать аккаунт"}
        </button>
      </form>
    </div>
  );
}

// ---------------- messenger ----------------

function Messenger({ me, onLogout }: { me: User; onLogout: () => void }) {
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Record<number, Message[]>>({});
  const [online, setOnline] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const activeRef = useRef<number | null>(null);
  activeRef.current = activeId;

  const loadChats = useCallback(() => api.chats().then((r) => setChats(r.chats)).catch(() => {}), []);

  const loadMessages = useCallback((chatId: number) => {
    api
      .messages(chatId)
      .then((r) => setMessages((prev) => ({ ...prev, [chatId]: r.messages })))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadChats();
    const socket = connectSocket(
      (m) => {
        setMessages((prev) => {
          const list = prev[m.chatId];
          if (!list) return prev;
          if (list.some((x) => x.id === m.id)) return prev;
          return { ...prev, [m.chatId]: [...list, m] };
        });
        setChats((prev) => {
          const exists = prev.some((c) => c.id === m.chatId);
          if (!exists) {
            loadChats();
            return prev;
          }
          const updated = prev.map((c) => (c.id === m.chatId ? { ...c, lastMessage: m } : c));
          return [...updated].sort((a, b) => (a.id === m.chatId ? -1 : b.id === m.chatId ? 1 : 0));
        });
      },
      (isOnline) => {
        setOnline(isOnline);
        if (isOnline) {
          loadChats();
          if (activeRef.current) loadMessages(activeRef.current);
        }
      },
    );
    socketRef.current = socket;
    return () => socket.close();
  }, [loadChats, loadMessages]);

  const openChat = (chat: Chat) => {
    setChats((prev) => (prev.some((c) => c.id === chat.id) ? prev : [chat, ...prev]));
    setActiveId(chat.id);
    loadMessages(chat.id);
  };

  const active = chats.find((c) => c.id === activeId) ?? null;

  const send = async (text: string) => {
    if (!active) return;
    if (!socketRef.current?.send(active.id, text)) {
      throw new Error("offline");
    }
  };

  return (
    <div className={"layout" + (active ? " chat-open" : "")}>
      <Sidebar me={me} chats={chats} activeId={activeId} online={online} onOpen={openChat} onLogout={onLogout} />
      {active ? (
        <ChatView me={me} chat={active} messages={messages[active.id]} onSend={send} onBack={() => setActiveId(null)} online={online} />
      ) : (
        <div className="empty muted">Выбери чат или найди пользователя</div>
      )}
    </div>
  );
}

function Sidebar(props: {
  me: User;
  chats: Chat[];
  activeId: number | null;
  online: boolean;
  onOpen: (c: Chat) => void;
  onLogout: () => void;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<User[]>([]);

  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) {
      setResults([]);
      return;
    }
    const t = setTimeout(() => api.search(query).then((r) => setResults(r.users)).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [q]);

  const start = async (u: User) => {
    try {
      const r = await api.openChat(u.id);
      props.onOpen(r.chat);
      setQ("");
    } catch {
      /* ignore */
    }
  };

  return (
    <aside className="sidebar">
      <header>
        <div className="me">
          <strong>{props.me.displayName}</strong>
          <span className="muted small">
            {props.me.username ? `@${props.me.username}` : "вход по номеру"} · {props.online ? "онлайн" : "нет связи"}
          </span>
        </div>
        <button className="link" onClick={props.onLogout}>
          Выйти
        </button>
      </header>
      <input className="search" placeholder="Найти по @логину" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="list">
        {q.trim().length >= 2 ? (
          results.length ? (
            results.map((u) => (
              <button key={u.id} className="row" onClick={() => start(u)}>
                <Avatar name={u.displayName} />
                <div className="meta">
                  <strong>{u.displayName}</strong>
                  <span className="muted small">@{u.username}</span>
                </div>
              </button>
            ))
          ) : (
            <p className="muted pad">Никого не найдено</p>
          )
        ) : props.chats.length ? (
          props.chats.map((c) => (
            <button key={c.id} className={"row" + (c.id === props.activeId ? " active" : "")} onClick={() => props.onOpen(c)}>
              <Avatar name={c.peer.displayName} />
              <div className="meta">
                <strong>{c.peer.displayName}</strong>
                <span className="muted small ellipsis">{c.lastMessage ? c.lastMessage.text : "Нет сообщений"}</span>
              </div>
            </button>
          ))
        ) : (
          <p className="muted pad">Чатов пока нет. Найди собеседника по @логину.</p>
        )}
      </div>
    </aside>
  );
}

function Avatar({ name }: { name: string }) {
  const hue = useMemo(() => [...name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 0), [name]);
  return (
    <div className="avatar" style={{ background: `hsl(${hue} 55% 45%)` }}>
      {name.trim().charAt(0).toUpperCase() || "?"}
    </div>
  );
}

function ChatView(props: {
  me: User;
  chat: Chat;
  messages: Message[] | undefined;
  online: boolean;
  onSend: (text: string) => Promise<void>;
  onBack: () => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const list = props.messages ?? [];

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [list.length, props.chat.id]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    try {
      await props.onSend(value);
      setText("");
      setError("");
    } catch {
      setError("Нет соединения, сообщение не отправлено");
    }
  };

  return (
    <section className="chat">
      <header>
        <button className="link back" onClick={props.onBack}>
          ←
        </button>
        <Avatar name={props.chat.peer.displayName} />
        <div className="meta">
          <strong>{props.chat.peer.displayName}</strong>
          {props.chat.peer.username && <span className="muted small">@{props.chat.peer.username}</span>}
        </div>
      </header>
      <div className="messages">
        {props.messages === undefined && <p className="muted pad">Загрузка…</p>}
        {list.map((m) => (
          <div key={m.id} className={"bubble " + (m.senderId === props.me.id ? "mine" : "theirs")}>
            <span className="text">{m.text}</span>
            <span className="time">{new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          </div>
        ))}
        <div ref={endRef} />
      </div>
      {error && <p className="error pad">{error}</p>}
      <form className="composer" onSubmit={submit}>
        <input placeholder="Сообщение" value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} autoFocus />
        <button className="primary" disabled={!text.trim() || !props.online}>
          ➤
        </button>
      </form>
    </section>
  );
}
