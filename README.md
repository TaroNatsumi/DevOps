й# RoboClub Modules Lending System

Web system for student registration and module lending requests with admin approval.

## Quick start

1. Prepare environment variables (PowerShell example):

   $env:DATABASE_URL="postgresql://postgres:password@db.example.supabase.co:5432/postgres"
   $env:SUPABASE_URL="https://YOUR_PROJECT.supabase.co"
   $env:SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY"
   $env:SUPABASE_STORAGE_BUCKET="student-photos"
   $env:SESSION_SECRET="change-me"

   For local Postgres without SSL you can add:

   $env:DATABASE_SSL="false"

2. Install dependencies:

   npm install

3. Start the server:

   npm start

4. Open http://localhost:3000

## Default data

On first run an admin user is created:

- Username: `admin`
- Password: `admin123`

Change them via environment variables:

- `ADMIN_USER`
- `ADMIN_PASS`

## MVP features

- Student registration and login (unique studentId)
- Modules catalog and cart
- Requests with mandatory reason
- Statuses: Pending / Approved / Rejected / Issued / Returned
- Admin panel for request processing
- Catalog management
- Admin audit logs (audit_logs)

## Structure

- `server.js` - main server and routes
- `views/` - EJS templates
- `public/` - styles and static files
- Supabase (PostgreSQL) - primary database

## Security notes

- Passwords are stored hashed (bcrypt)
- Basic security headers enabled (helmet)

## Telegram notifications

To receive notifications about new requests, set bot and chat environment variables:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`

Note: the bot must have access to the chat (if it is a group, add the bot to the group).

## Deploy on Render (recommended for Windows)

1. Push the project to GitHub.
2. In Render: New -> Web Service and connect the repo.
3. Use commands:

   Build Command: npm install
   Start Command: node server.js

4. In Render -> Environment add variables:

   DATABASE_URL
   SUPABASE_URL
   SUPABASE_SERVICE_ROLE_KEY
   SUPABASE_STORAGE_BUCKET
   SESSION_SECRET
   ADMIN_USER
   ADMIN_PASS
   TELEGRAM_BOT_TOKEN
   TELEGRAM_CHAT_ID

5. Click Deploy.

## Supabase setup (free disk alternative)

1. Create a project in Supabase.
2. In Project Settings -> Database copy the connection string and set DATABASE_URL.
3. In Project Settings -> API copy SUPABASE_URL and SERVICE_ROLE_KEY.
4. In Storage create a public bucket `student-photos` (or set SUPABASE_STORAGE_BUCKET).

Note: without SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, photo uploads work only locally in public/uploads. Keep SERVICE_ROLE_KEY on the server only.
