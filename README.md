# RoboClub Modules Lending System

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

## Health and metrics

```bash
curl http://localhost:3000/health
curl http://localhost:3000/metrics
```

Metrics are exposed for Prometheus and include custom RoboClub counters such as
catalog views, add-to-cart events, and request totals.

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

## Docker

```bash
docker build -t roboclub-inventory:local .
docker run -p 3000:3000 \\
  -e DATABASE_URL="postgresql://user:password@db:5432/postgres" \\
  -e SESSION_SECRET="change-me" \\
  -e ADMIN_USER="admin" \\
  -e ADMIN_PASS="admin123" \\
  roboclub-inventory:local
```

## Kubernetes (Helm)

Update the image in `helm/roboclub-inventory/values.yaml`, then:

```bash
helm upgrade --install roboclub-inventory ./helm/roboclub-inventory \\
  --namespace roboclub-inventory --create-namespace
```

Port-forward the service:

```bash
kubectl port-forward svc/roboclub-inventory 3002:80 -n roboclub-inventory
```

Open `http://localhost:3002/`.

## Argo CD

Edit `deploy/argocd-application.yaml` with your repo URL if needed, then:

```bash
kubectl apply -f deploy/argocd-application.yaml
```

## Grafana

The Helm chart includes a dashboard ConfigMap labeled `grafana_dashboard=1`.
If Grafana watches dashboard ConfigMaps, it will auto-import.

```bash
kubectl port-forward svc/kube-prometheus-stack-grafana -n monitoring 3001:80
```

Visit `http://localhost:3001` and login as `admin`. Get the password:

```bash
kubectl -n monitoring get secret kube-prometheus-stack-grafana \\
  -o jsonpath="{.data.admin-password}" | base64 -d; echo
```

## Logs (Loki)

Application logs are JSON to stdout. Example Loki query:

```
{namespace="roboclub-inventory", app="roboclub-inventory"}
```

## CI/CD

GitHub Actions workflow is in `.github/workflows/ci.yml` and runs tests plus Docker build.
