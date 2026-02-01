# RoboClub Modules Lending System

Веб‑система для регистрации студентов и оформления заявок на выдачу модулей робоклуба с подтверждением администратора.

## Быстрый старт

1. Установите зависимости:

   ```bash
   npm install
   ```

2. Запустите сервер:

   ```bash
   npm run start
   ```

3. Откройте `http://localhost:3000`.

## Данные по умолчанию

При первом запуске создается администратор:

- Логин: `admin`
- Пароль: `admin123`

Измените их через переменные окружения:

```bash
set ADMIN_USER=your_admin
set ADMIN_PASS=strong_password
set SESSION_SECRET=your_secret
```

## Что реализовано в MVP

- Регистрация и вход студентов (уникальный studentId)
- Каталог модулей и корзина
- Создание заявок с обязательной причиной
- Статусы: На рассмотрении / Одобрено / Отклонено / Выдано
- Админ‑панель для обработки заявок
- Управление каталогом модулей
- Логи действий админа (audit_logs)

## Структура

- `server.js` — основной сервер и маршруты
- `views/` — EJS‑шаблоны интерфейса
- `public/` — стили и статические файлы
- `db/data.db` — SQLite база данных

## Примечания по безопасности

- Пароли хранятся только в хэшированном виде (bcrypt)
- Добавлен базовый набор заголовков безопасности (helmet)



docker run -it --rm --entrypoint sh node:24-alpine
## Уведомления в Telegram

Чтобы получать уведомления о новых заявках, укажите переменные окружения бота и чата:

```bash
set TELEGRAM_BOT_TOKEN=your_bot_token
set TELEGRAM_CHAT_ID=your_chat_id
```

Примечание: бот должен иметь доступ к чату (если это группа — добавьте бота в группу).

## Развертывание на Render (рекомендуется для Windows)

1. Загрузите проект в GitHub.
2. В Render: **New → Web Service** и подключите репозиторий.
3. Укажите команды:

   ```bash
   Build Command: npm install
   Start Command: node server.js
   ```

4. Добавьте **Persistent Disk** и задайте mount path: `/var/data`.
5. В Render → Environment добавьте переменные:

   ```bash
   DB_PATH=/var/data/data.db
   UPLOADS_DIR=/var/data/uploads
   ```

6. Нажмите **Deploy**.

⚠️ Без диска SQLite база и загруженные фото будут теряться после перезапуска.

