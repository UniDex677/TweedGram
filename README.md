# Messenger (MVP)

Веб/PWA-мессенджер: вход по логину и паролю или по номеру + SMS, личные чаты в реальном времени.

**Стек:** Node.js + TypeScript (Express, ws), Postgres, React (Vite).

## Запуск локально

```bash
# нужен Postgres; для Neon подойдёт её строка подключения
export DATABASE_URL="postgres://user:pass@host/db"
export JWT_SECRET="длинная-случайная-строка"

npm --prefix server install && npm --prefix client install
npm run dev:server        # http://localhost:3000
npm run dev:client        # http://localhost:5173 (проксирует /api и /ws)
```

Таблицы создаются автоматически при старте сервера.

## Деплой на Render

1. Залей папку в GitHub-репозиторий.
2. Render → New → Blueprint → выбери репозиторий (подхватит `render.yaml`).
3. В переменных окружения задай `DATABASE_URL` (строка Neon). `JWT_SECRET` генерируется сам.
4. Free-план Render засыпает после ~15 минут без трафика: первый запрос после простоя идёт ~30-60 с.

## SMS

Без `TWILIO_*` переменных SMS-коды печатаются в лог сервера (режим разработки).
Для настоящих SMS задай `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`. SMS платные.

## API

| Метод | Путь | Описание |
|---|---|---|
| POST | `/api/auth/register` | `{username, password, displayName?}` |
| POST | `/api/auth/login` | `{username, password}` |
| POST | `/api/auth/sms/request` | `{phone}` (формат `+48123456789`) |
| POST | `/api/auth/sms/verify` | `{phone, code}` |
| GET | `/api/chats` | список чатов |
| POST | `/api/chats` | `{userId}` открыть чат |
| GET/POST | `/api/chats/:id/messages` | история / отправка |
| WS | `/ws?token=JWT` | входящие сообщения, отправка `{type:"send", chatId, text}` |

## Дальше по плану

Группы, медиа, NFT-номера и подарки, звёзды, премиум.
