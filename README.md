# RoboClub Modules Lending System

Веб‑система для регистрации студентов и оформления заявок на выдачу модулей робоклуба с подтверждением администратора.

## Быстрый старт

1. Подготовьте переменные окружения (пример для PowerShell):

   ```bash
   set DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/postgres
   set SUPABASE_URL=https://your-project.supabase.co
   set SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
   set SUPABASE_STORAGE_BUCKET=student-photos
   set SESSION_SECRET=your_secret
   ```

   Для локального Postgres без SSL можно добавить:

   ```bash
   set DATABASE_SSL=false
   ```

2. Установите зависимости:

   ```bash
   npm install
   ```

3. Запустите сервер:

   ```bash
   npm run start
   ```

4. Откройте `http://localhost:3000`.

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
- Supabase (PostgreSQL) — основная база данных

## Примечания по безопасности

- Пароли хранятся только в хэшированном виде (bcrypt)
- Добавлен базовый набор заголовков безопасности (helmet)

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

4. В Render → Environment добавьте переменные:

   ```bash
   DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/postgres
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
   SUPABASE_STORAGE_BUCKET=student-photos
   SESSION_SECRET=your_secret
   ```

5. Нажмите **Deploy**.

## Настройка Supabase (вариант без оплаты диска)

1. Создайте проект в Supabase.
2. В **Project Settings → Database** возьмите connection string и задайте `DATABASE_URL`.
3. В **Project Settings → API** возьмите `SUPABASE_URL` и `SERVICE_ROLE_KEY`.
4. В **Storage** создайте публичный bucket `student-photos` (или задайте имя в `SUPABASE_STORAGE_BUCKET`).

Примечание: без `SUPABASE_URL` и `SUPABASE_SERVICE_ROLE_KEY` загрузка фото будет работать только локально (папка `public/uploads`). Ключ `SERVICE_ROLE_KEY` храните только на сервере.

