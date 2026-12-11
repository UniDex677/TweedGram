export type User = { id: number; username: string | null; displayName: string };
export type Message = { id: number; chatId: number; senderId: number; text: string; createdAt: string };
export type Chat = { id: number; peer: User; lastMessage: Omit<Message, "chatId"> | null };

const TOKEN_KEY = "messenger_token";
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "Ошибка запроса");
  return data as T;
}

type AuthResult = { token: string; user: User };

export const api = {
  register: (username: string, password: string, displayName?: string) =>
    request<AuthResult>("POST", "/api/auth/register", { username, password, displayName: displayName || undefined }),
  login: (username: string, password: string) => request<AuthResult>("POST", "/api/auth/login", { username, password }),
  smsRequest: (phone: string) => request<{ ok: true; devMode: boolean }>("POST", "/api/auth/sms/request", { phone }),
  smsVerify: (phone: string, code: string) => request<AuthResult>("POST", "/api/auth/sms/verify", { phone, code }),
  me: () => request<{ user: User }>("GET", "/api/me"),
  updateMe: (displayName: string) => request<{ user: User }>("PATCH", "/api/me", { displayName }),
  search: (q: string) => request<{ users: User[] }>("GET", `/api/users/search?q=${encodeURIComponent(q)}`),
  chats: () => request<{ chats: Chat[] }>("GET", "/api/chats"),
  openChat: (userId: number) => request<{ chat: Chat }>("POST", "/api/chats", { userId }),
  messages: (chatId: number, before?: number) =>
    request<{ messages: Message[] }>("GET", `/api/chats/${chatId}/messages${before ? `?before=${before}` : ""}`),
};

export function connectSocket(onMessage: (m: Message) => void, onStatus: (online: boolean) => void) {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 1000;

  const open = () => {
    const token = getToken();
    if (!token || closed) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      retry = 1000;
      onStatus(true);
    };
    ws.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === "message") onMessage(data.message as Message);
      } catch {
        /* ignore */
      }
    };
    ws.onclose = () => {
      onStatus(false);
      if (closed) return;
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  open();

  return {
    send(chatId: number, text: string) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "send", chatId, text }));
        return true;
      }
      return false;
    },
    close() {
      closed = true;
      ws?.close();
    },
  };
}
