const path = require("path");
const fs = require("fs");
const multer = require("multer");
const express = require("express");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");
const helmet = require("helmet");
require("dotenv").config();

const app = express();
const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, "db", "data.db");
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}
const db = new Database(dbPath);
const uploadsDir = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(__dirname, "public", "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase();
      const name = `${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`;
      cb(null, name);
    }
  }),
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith("image/")) {
      return cb(null, true);
    }
    cb(new Error("Допустимы только изображения."));
  }
});

const statusLabels = {
  pending: "\u041d\u0430 \u0440\u0430\u0441\u0441\u043c\u043e\u0442\u0440\u0435\u043d\u0438\u0438",
  approved: "\u041e\u0434\u043e\u0431\u0440\u0435\u043d\u043e",
  rejected: "\u041e\u0442\u043a\u043b\u043e\u043d\u0435\u043d\u043e",
  issued: "\u0412\u044b\u0434\u0430\u043d\u043e",
  returned: "\u0412\u043e\u0437\u0432\u0440\u0430\u0449\u0435\u043d\u043e"
};

const statusClasses = {
  pending: "badge--pending",
  approved: "badge--approved",
  rejected: "badge--rejected",
  issued: "badge--issued",
  returned: "badge--returned"
};

const actionLabels = {
  request_create: "\u0417\u0430\u044f\u0432\u043a\u0430 \u0441\u043e\u0437\u0434\u0430\u043d\u0430",
  approve: "\u041e\u0434\u043e\u0431\u0440\u0435\u043d\u043e",
  reject: "\u041e\u0442\u043a\u043b\u043e\u043d\u0435\u043d\u043e",
  issue: "\u0412\u044b\u0434\u0430\u043d\u043e",
  return: "\u0412\u043e\u0437\u0432\u0440\u0430\u0449\u0435\u043d\u043e"
};

const captchaTtlMs = 5 * 60 * 1000;
const telegramTimeoutMs = 6000;

initDb();
seedDb();

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(uploadsDir));
app.use(
  session({
    secret: process.env.SESSION_SECRET || "dev-secret-change",
    resave: false,
    saveUninitialized: false
  })
);

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.flash = req.session.flash || null;
  res.locals.statusLabels = statusLabels;
  res.locals.statusClasses = statusClasses;
  res.locals.actionLabels = actionLabels;
  res.locals.formatDate = formatDate;
  res.locals.cartCount = getCartCount(req);
  if (req.session.flash) {
    delete req.session.flash;
  }
  next();
});

app.get("/", (req, res) => {
  if (req.session.user?.role === "student") {
    return res.redirect("/catalog");
  }
  if (req.session.user?.role === "admin") {
    return res.redirect("/admin/requests");
  }
  res.render("home");
});

app.get("/register", (req, res) => {
  res.render("register");
});

app.get("/captcha.svg", (req, res) => {
  const code = generateNumericCode(5);
  req.session.captcha = { code, createdAt: Date.now() };
  req.session.captchaVerified = false;
  res.set("Content-Type", "image/svg+xml");
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.send(renderCaptchaSvg(code));
});


app.post("/captcha/verify", (req, res) => {
  const captchaValue = req.body.captcha?.trim();
  if (!captchaValue) {
    return res.status(400).json({ ok: false, message: "Введите код с картинки." });
  }
  const captchaSession = req.session.captcha;
  if (!captchaSession) {
    return res.status(400).json({ ok: false, message: "Код капчи устарел. Обновите картинку." });
  }
  if (Date.now() - captchaSession.createdAt > captchaTtlMs) {
    return res.status(400).json({ ok: false, message: "Код капчи устарел. Обновите картинку." });
  }
  if (captchaSession.code !== captchaValue) {
    return res.status(400).json({ ok: false, message: "Неверный код с картинки." });
  }
  req.session.captchaVerified = true;
  return res.json({ ok: true, message: "Капча подтверждена." });
});

app.post("/register", uploadPhoto, (req, res) => {
  const {
    fullName,
    studentId,
    faculty,
    course,
    group,
    phone,
    password,
    passwordConfirm
  } = req.body;

  const errors = [];
  const studentIdValue = studentId?.trim();
  const courseValue = course?.trim();
  const groupValue = group?.trim();
  const phoneValue = phone?.trim();
  const photoPath = req.file ? `/uploads/${req.file.filename}` : null;

  if (!fullName?.trim()) errors.push("Введите ФИО.");
  if (!studentIdValue) errors.push("Введите студенческий ID.");
  if (!faculty?.trim()) errors.push("Введите факультет.");
  if (!courseValue) errors.push("Введите курс.");
  if (!groupValue) errors.push("Введите группу.");
  if (studentIdValue && !isDigits(studentIdValue))
    errors.push("Студенческий ID должен содержать только цифры.");
  if (courseValue && !isDigits(courseValue))
    errors.push("Курс должен содержать только цифры.");
  if (groupValue && !isGroupFormat(groupValue))
    errors.push("Группа должна быть в формате 22-301.");
  if (!phoneValue) errors.push("Введите телефон.");
  if (phoneValue && !isPhoneFormat(phoneValue))
    errors.push("Телефон должен быть в формате +998-00-000-00-00.");
  if (!req.session.captchaVerified) {
    errors.push("Подтвердите капчу.");
  }

  if (!password || password.length < 6)
    errors.push("Пароль должен быть не короче 6 символов.");
  if (password !== passwordConfirm)
    errors.push("Пароли не совпадают.");

  if (errors.length) {
    if (req.file) {
      try {
        fs.unlinkSync(path.join(uploadsDir, req.file.filename));
      } catch (err) {
        console.error("Failed to удалить файл фото", err);
      }
    }
    setFlash(req, "error", errors.join(" "));
    return res.redirect("/register");
  }

  const existing = db
    .prepare("SELECT id FROM students WHERE student_id = ?")
    .get(studentIdValue);
  if (existing) {
    if (req.file) {
      try {
        fs.unlinkSync(path.join(uploadsDir, req.file.filename));
      } catch (err) {
        console.error("Failed to удалить файл фото", err);
      }
    }
    setFlash(req, "error", "Студенческий ID уже зарегистрирован.");
    return res.redirect("/register");
  }

  const passwordHash = bcrypt.hashSync(password, 10);
  const stmt = db.prepare(
    `INSERT INTO students
      (full_name, student_id, faculty, course, group_name, phone, photo_url, password_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  stmt.run(
    fullName.trim(),
    studentIdValue,
    faculty.trim(),
    courseValue,
    groupValue,
    phoneValue || null,
    photoPath,
    passwordHash,
    nowISO()
  );
  req.session.captcha = null;
  req.session.captchaVerified = false;

  setFlash(req, "success", "Регистрация завершена. Войдите в систему.");
  res.redirect("/login");
});

app.get("/login", (req, res) => {
  res.render("login");
});

app.post("/login", (req, res) => {
  const { studentId, password } = req.body;
  const studentIdValue = studentId?.trim();
  if (!studentIdValue || !password) {
    setFlash(req, "error", "Введите студенческий ID и пароль.");
    return res.redirect("/login");
  }
  if (!isDigits(studentIdValue)) {
    setFlash(req, "error", "Студенческий ID должен содержать только цифры.");
    return res.redirect("/login");
  }

  const student = db
    .prepare("SELECT * FROM students WHERE student_id = ?")
    .get(studentIdValue);
  if (!student) {
    setFlash(req, "error", "Неверный ID или пароль.");
    return res.redirect("/login");
  }

  const isValid = bcrypt.compareSync(password, student.password_hash);
  if (!isValid) {
    setFlash(req, "error", "Неверный ID или пароль.");
    return res.redirect("/login");
  }

  req.session.user = {
    id: student.id,
    role: "student",
    name: student.full_name
  };
  res.redirect("/catalog");
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.redirect("/");
  });
});

app.get("/catalog", requireAuth("student"), (req, res) => {
  const search = req.query.q?.trim();
  const inStock = req.query.inStock === "1";
  let query = "SELECT * FROM modules WHERE is_active = 1";
  const params = [];

  if (search) {
    query += " AND (name LIKE ? OR description LIKE ?)";
    params.push(`%${search}%`, `%${search}%`);
  }
  if (inStock) {
    query += " AND available_qty > 0";
  }
  query += " ORDER BY name";

  const modules = db.prepare(query).all(...params);
  res.render("catalog", {
    modules,
    cart: getCart(req),
    filters: { q: search || "", inStock }
  });
});

app.post("/cart/add", requireAuth("student"), (req, res) => {
  const moduleId = Number(req.body.moduleId);
  const qty = Number(req.body.qty || 1);
  const moduleItem = db
    .prepare("SELECT * FROM modules WHERE id = ? AND is_active = 1")
    .get(moduleId);

  if (!moduleItem) {
    setFlash(req, "error", "Модуль недоступен.");
    return res.redirect("/catalog");
  }

  if (!Number.isInteger(qty) || qty <= 0) {
    setFlash(req, "error", "Некорректное количество.");
    return res.redirect("/catalog");
  }

  const cart = getCart(req);
  const currentQty = cart[moduleId] || 0;
  const newQty = currentQty + qty;

  if (newQty > moduleItem.available_qty) {
    setFlash(
      req,
      "error",
      "Нельзя выбрать количество больше доступного."
    );
    return res.redirect("/catalog");
  }

  cart[moduleId] = newQty;
  setFlash(req, "success", "Модуль добавлен в корзину.");
  res.redirect("/catalog");
});

app.get("/cart", requireAuth("student"), (req, res) => {
  const cartItems = buildCartItems(req);
  res.render("cart", { cartItems });
});

app.post("/cart/update", requireAuth("student"), (req, res) => {
  const moduleId = Number(req.body.moduleId);
  const qty = Number(req.body.qty || 0);
  const moduleItem = db
    .prepare("SELECT * FROM modules WHERE id = ? AND is_active = 1")
    .get(moduleId);

  if (!moduleItem) {
    setFlash(req, "error", "Модуль недоступен.");
    return res.redirect("/cart");
  }

  if (!Number.isInteger(qty) || qty < 0) {
    setFlash(req, "error", "Некорректное количество.");
    return res.redirect("/cart");
  }

  const cart = getCart(req);

  if (qty === 0) {
    delete cart[moduleId];
  } else if (qty > moduleItem.available_qty) {
    setFlash(
      req,
      "error",
      "Нельзя выбрать количество больше доступного."
    );
    return res.redirect("/cart");
  } else {
    cart[moduleId] = qty;
  }

  setFlash(req, "success", "Корзина обновлена.");
  res.redirect("/cart");
});

app.post("/cart/remove", requireAuth("student"), (req, res) => {
  const moduleId = Number(req.body.moduleId);
  const cart = getCart(req);
  delete cart[moduleId];
  setFlash(req, "success", "Модуль удален из корзины.");
  res.redirect("/cart");
});

app.post("/requests", requireAuth("student"), (req, res) => {
  const reason = req.body.reason?.trim();
  const syncResult = syncCartFromRequest(req);
  if (!syncResult.ok) {
    setFlash(req, "error", syncResult.message);
    return res.redirect("/cart");
  }
  const cartItems = buildCartItems(req);

  if (!cartItems.length) {
    setFlash(req, "error", "Корзина пуста.");
    return res.redirect("/cart");
  }

  if (!reason) {
    setFlash(req, "error", "Укажите причину использования.");
    return res.redirect("/cart");
  }

  const unavailable = cartItems.find(
    (item) => item.qty > item.available_qty || !item.is_active
  );
  if (unavailable) {
    setFlash(req, "error", "Некоторые модули больше недоступны.");
    return res.redirect("/cart");
  }

  const requestNumber = generateRequestNumber();
  const createRequest = db.transaction(() => {
    const requestStmt = db.prepare(
      `INSERT INTO requests
        (request_number, student_id, status, reason_text, created_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    const result = requestStmt.run(
      requestNumber,
      req.session.user.id,
      "pending",
      reason,
      nowISO()
    );

    const requestId = result.lastInsertRowid;
    const itemStmt = db.prepare(
      "INSERT INTO request_items (request_id, module_id, qty) VALUES (?, ?, ?)"
    );

    for (const item of cartItems) {
      itemStmt.run(requestId, item.id, item.qty);
    }

    return requestId;
  });

  const requestId = createRequest();
  req.session.cart = {};
  const student = db
    .prepare(
      `SELECT full_name, student_id, faculty, course, group_name, phone
       FROM students
       WHERE id = ?`
    )
    .get(req.session.user.id);

  if (student) {
    const actorName = `${student.full_name} (${student.student_id})`;
    const itemsSummary = cartItems
      .map((item) => `${item.name} x${item.qty}`)
      .join(", ");
    logActivity("student", actorName, "request_create", requestId,
      `\u041f\u0440\u0438\u0447\u0438\u043d\u0430: ${reason}. \u041c\u043e\u0434\u0443\u043b\u0438: ${itemsSummary}`
    );

    const telegramMessage = buildTelegramRequestMessage({
      student,
      requestNumber,
      reason,
      items: cartItems
    });

    sendTelegramMessage(telegramMessage).catch((err) => {
      console.error("Telegram notify error", err);
    });
  }

  setFlash(req, "success", "Заявка отправлена на рассмотрение.");
  res.redirect("/requests");
});

app.get("/requests", requireAuth("student"), (req, res) => {
  const requests = db
    .prepare(
      `SELECT r.*, s.full_name
       FROM requests r
       JOIN students s ON s.id = r.student_id
       WHERE r.student_id = ?
       ORDER BY r.created_at DESC`
    )
    .all(req.session.user.id);
  res.render("requests", { requests });
});

app.get("/requests/:id", requireAuth("student"), (req, res) => {
  const requestId = Number(req.params.id);
  const request = getRequestWithItems(requestId);
  if (!request || request.student_id !== req.session.user.id) {
    return res.status(404).render("not-found");
  }
  res.render("request-details", { request, isAdmin: false });
});

app.get("/admin/login", (req, res) => {
  res.render("admin/login");
});

app.post("/admin/login", (req, res) => {
  const { username, password } = req.body;
  if (!username?.trim() || !password) {
    setFlash(req, "error", "Введите логин и пароль.");
    return res.redirect("/admin/login");
  }

  const admin = db
    .prepare("SELECT * FROM admins WHERE username = ?")
    .get(username.trim());
  if (!admin) {
    setFlash(req, "error", "Неверный логин или пароль.");
    return res.redirect("/admin/login");
  }

  const isValid = bcrypt.compareSync(password, admin.password_hash);
  if (!isValid) {
    setFlash(req, "error", "Неверный логин или пароль.");
    return res.redirect("/admin/login");
  }

  req.session.user = {
    id: admin.id,
    role: "admin",
    name: admin.full_name
  };
  res.redirect("/admin/requests");
});

app.get("/admin", requireAuth("admin"), (req, res) => {
  res.redirect("/admin/requests");
});

app.get("/admin/requests", requireAuth("admin"), (req, res) => {
  const statusFilter = req.query.status;
  let query =
    "SELECT r.*, s.full_name, s.student_id FROM requests r JOIN students s ON s.id = r.student_id";
  const params = [];
  if (statusFilter && statusLabels[statusFilter]) {
    query += " WHERE r.status = ?";
    params.push(statusFilter);
  }
  query += " ORDER BY r.created_at DESC";
  const requests = db.prepare(query).all(...params);

  const counters = db
    .prepare(
      "SELECT status, COUNT(*) as count FROM requests GROUP BY status"
    )
    .all();
  const totalCount = db
    .prepare("SELECT COUNT(*) as count FROM requests")
    .get().count;
  res.render("admin/requests", {
    requests,
    statusFilter,
    counters,
    totalCount
  });
});

app.get("/admin/telegram/test", requireAuth("admin"), async (req, res) => {
  const token = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || "").toString().trim();
  if (!token || !chatId) {
    setFlash(req, "error", "\u0422\u0435\u043b\u0435\u0433\u0440\u0430\u043c \u043d\u0435 \u043d\u0430\u0441\u0442\u0440\u043e\u0435\u043d. \u0423\u043a\u0430\u0436\u0438\u0442\u0435 TELEGRAM_BOT_TOKEN \u0438 TELEGRAM_CHAT_ID.");
    return res.redirect("/admin/requests");
  }

  const message = `\u0422\u0435\u0441\u0442\u043e\u0432\u043e\u0435 \u0443\u0432\u0435\u0434\u043e\u043c\u043b\u0435\u043d\u0438\u0435 \u043e\u0442 RoboClub (${new Date().toLocaleString("ru-RU")})`;
  const result = await sendTelegramMessage(message, chatId);
  if (result.ok) {
    setFlash(req, "success", "\u0422\u0435\u0441\u0442\u043e\u0432\u043e\u0435 \u0441\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u0435 \u043e\u0442\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043e \u0432 Telegram.");
  } else {
    setFlash(req, "error", result.message || "\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u043e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c \u0441\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u0435 \u0432 Telegram.");
  }
  res.redirect("/admin/requests");
});

app.get("/admin/logs", requireAuth("admin"), (req, res) => {
  const logs = db
    .prepare(
      `SELECT l.*, r.request_number
       FROM activity_logs l
       LEFT JOIN requests r ON r.id = l.request_id
       ORDER BY l.created_at DESC
       LIMIT 200`
    )
    .all();
  res.render("admin/logs", { logs });
});

app.get("/admin/requests/:id", requireAuth("admin"), (req, res) => {
  const requestId = Number(req.params.id);
  const request = getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  res.render("admin/request-details", { request });
});

app.post("/admin/requests/:id/approve", requireAuth("admin"), (req, res) => {
  const requestId = Number(req.params.id);
  const request = getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "pending") {
    setFlash(req, "error", "Заявка уже обработана.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  const insufficient = request.items.find(
    (item) => item.qty > item.available_qty
  );
  if (insufficient) {
    setFlash(
      req,
      "error",
      "Недостаточно модулей на складе для одобрения."
    );
    return res.redirect(`/admin/requests/${requestId}`);
  }

  const approveTx = db.transaction(() => {
    const updateModule = db.prepare(
      "UPDATE modules SET available_qty = available_qty - ? WHERE id = ?"
    );
    for (const item of request.items) {
      updateModule.run(item.qty, item.module_id);
    }

    db.prepare(
      `UPDATE requests
       SET status = ?, decided_at = ?, decided_by_admin_id = ?
       WHERE id = ?`
    ).run("approved", nowISO(), req.session.user.id, requestId);

    logAdminAction(req.session.user.id, "approve", requestId, "Заявка одобрена");
  });

  approveTx();
  setFlash(req, "success", "Заявка одобрена.");
  res.redirect(`/admin/requests/${requestId}`);
});

app.post("/admin/requests/:id/reject", requireAuth("admin"), (req, res) => {
  const requestId = Number(req.params.id);
  const rejectReason = req.body.rejectReason?.trim();
  const request = getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "pending") {
    setFlash(req, "error", "Заявка уже обработана.");
    return res.redirect(`/admin/requests/${requestId}`);
  }
  if (!rejectReason) {
    setFlash(req, "error", "Укажите причину отказа.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  db.prepare(
    `UPDATE requests
     SET status = ?, decided_at = ?, decided_by_admin_id = ?, reject_reason = ?
     WHERE id = ?`
  ).run("rejected", nowISO(), req.session.user.id, rejectReason, requestId);

  logAdminAction(req.session.user.id, "reject", requestId, rejectReason);
  setFlash(req, "success", "Заявка отклонена.");
  res.redirect(`/admin/requests/${requestId}`);
});

app.post("/admin/requests/:id/issue", requireAuth("admin"), (req, res) => {
  const requestId = Number(req.params.id);
  const request = getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "approved") {
    setFlash(req, "error", "Выдать можно только одобренную заявку.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  db.prepare(
    `UPDATE requests
     SET status = ?, issued_at = ?
     WHERE id = ?`
  ).run("issued", nowISO(), requestId);

  logAdminAction(req.session.user.id, "issue", requestId, "Модули выданы");
  setFlash(req, "success", "Статус обновлен на Выдано.");
  res.redirect(`/admin/requests/${requestId}`);
});

app.post("/admin/requests/:id/return", requireAuth("admin"), (req, res) => {
  const requestId = Number(req.params.id);
  const request = getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "issued") {
    setFlash(req, "error", "Возврат возможен только после выдачи.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  const returnTx = db.transaction(() => {
    const updateModule = db.prepare(
      "UPDATE modules SET available_qty = available_qty + ? WHERE id = ?"
    );
    for (const item of request.items) {
      updateModule.run(item.qty, item.module_id);
    }

    db.prepare(
      `UPDATE requests
       SET status = ?, returned_at = ?
       WHERE id = ?`
    ).run("returned", nowISO(), requestId);

    logAdminAction(req.session.user.id, "return", requestId, "Модули возвращены");
  });

  returnTx();
  setFlash(req, "success", "Статус обновлен на Возвращено.");
  res.redirect(`/admin/requests/${requestId}`);
});
app.get("/admin/modules", requireAuth("admin"), (req, res) => {
  const modules = db.prepare("SELECT * FROM modules ORDER BY name").all();
  res.render("admin/modules", { modules });
});

app.post("/admin/modules/create", requireAuth("admin"), (req, res) => {
  const { name, description, availableQty, isActive } = req.body;
  if (!name?.trim()) {
    setFlash(req, "error", "Введите название модуля.");
    return res.redirect("/admin/modules");
  }

  const qty = Number(availableQty || 0);
  if (!Number.isInteger(qty) || qty < 0) {
    setFlash(req, "error", "Некорректное количество.");
    return res.redirect("/admin/modules");
  }

  db.prepare(
    `INSERT INTO modules (name, description, available_qty, is_active)
     VALUES (?, ?, ?, ?)`
  ).run(name.trim(), description?.trim() || "", qty, isActive ? 1 : 0);

  setFlash(req, "success", "Модуль добавлен.");
  res.redirect("/admin/modules");
});

app.post("/admin/modules/:id/update", requireAuth("admin"), (req, res) => {
  const moduleId = Number(req.params.id);
  const { name, description, availableQty, isActive } = req.body;
  const qty = Number(availableQty || 0);
  if (!name?.trim()) {
    setFlash(req, "error", "Название не может быть пустым.");
    return res.redirect("/admin/modules");
  }
  if (!Number.isInteger(qty) || qty < 0) {
    setFlash(req, "error", "Некорректное количество.");
    return res.redirect("/admin/modules");
  }

  db.prepare(
    `UPDATE modules
     SET name = ?, description = ?, available_qty = ?, is_active = ?
     WHERE id = ?`
  ).run(name.trim(), description?.trim() || "", qty, isActive ? 1 : 0, moduleId);

  setFlash(req, "success", "Модуль обновлен.");
  res.redirect("/admin/modules");
});

app.use((req, res) => {
  res.status(404).render("not-found");
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`RoboClub app is running on http://localhost:${port}`);
});

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      student_id TEXT NOT NULL UNIQUE,
      faculty TEXT NOT NULL,
      course TEXT NOT NULL,
      group_name TEXT NOT NULL,
      phone TEXT,
      photo_url TEXT,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS modules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      available_qty INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_number TEXT NOT NULL UNIQUE,
      student_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by_admin_id INTEGER,
      reject_reason TEXT,
      issued_at TEXT,
      returned_at TEXT,
      FOREIGN KEY (student_id) REFERENCES students (id)
    );

    CREATE TABLE IF NOT EXISTS request_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL,
      module_id INTEGER NOT NULL,
      qty INTEGER NOT NULL,
      FOREIGN KEY (request_id) REFERENCES requests (id),
      FOREIGN KEY (module_id) REFERENCES modules (id)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      request_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      details TEXT,
      FOREIGN KEY (admin_id) REFERENCES admins (id),
      FOREIGN KEY (request_id) REFERENCES requests (id)
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_role TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      request_id INTEGER,
      created_at TEXT NOT NULL,
      details TEXT,
      FOREIGN KEY (request_id) REFERENCES requests (id)
    );
  `);

  addColumnIfMissing("requests", "returned_at", "TEXT");
}

function addColumnIfMissing(tableName, columnName, columnType) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = columns.some((col) => col.name === columnName);
  if (!exists) {
    db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`).run();
  }
}

function seedDb() {
  const adminCount = db.prepare("SELECT COUNT(*) as count FROM admins").get()
    .count;
  if (adminCount === 0) {
    const username = process.env.ADMIN_USER || "admin";
    const password = process.env.ADMIN_PASS || "admin123";
    const passwordHash = bcrypt.hashSync(password, 10);
    db.prepare(
      "INSERT INTO admins (username, full_name, password_hash, created_at) VALUES (?, ?, ?, ?)"
    ).run(username, "Администратор", passwordHash, nowISO());
    console.log(
      `Created default admin: ${username} / ${password}. Change via ADMIN_USER/ADMIN_PASS env vars.`
    );
  }

  const moduleCount = db.prepare("SELECT COUNT(*) as count FROM modules").get()
    .count;
  if (moduleCount === 0) {
    const insert = db.prepare(
      "INSERT INTO modules (name, description, available_qty, is_active) VALUES (?, ?, ?, ?)"
    );
    const modules = [
      ["Arduino Uno", "Базовая плата микроконтроллера", 8, 1],
      ["Raspberry Pi 4", "Одноплатный компьютер", 4, 1],
      ["HC-SR04", "Ультразвуковой датчик расстояния", 15, 1],
      ["MG996R", "Сервопривод", 10, 1],
      ["L298N", "Драйвер моторов", 6, 1]
    ];

    for (const moduleItem of modules) {
      insert.run(...moduleItem);
    }
  }
}

function uploadPhoto(req, res, next) {
  upload.single("photo")(req, res, (err) => {
    if (err) {
      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? "Фото должно быть не больше 3MB."
          : err.message || "Ошибка загрузки фото.";
      setFlash(req, "error", message);
      return res.redirect("/register");
    }
    next();
  });
}

function isDigits(value) {
  return /^\d+$/.test(value);
}

function isGroupFormat(value) {
  return /^\d{2}-\d{3}$/.test(value);
}

function isPhoneFormat(value) {
  return /^\+998-\d{2}-\d{3}-\d{2}-\d{2}$/.test(value);
}

function normalizePhone(value) {
  return value ? value.replace(/\D/g, "") : "";
}

function generateNumericCode(length) {
  return Array.from({ length }, () => Math.floor(Math.random() * 10)).join("");
}

let eskizToken = null;
let eskizTokenExpiresAt = 0;

async function sendSms(phone, message) {
  if (process.env.ESKIZ_EMAIL && process.env.ESKIZ_PASSWORD) {
    return sendSmsEskiz(phone, message);
  }

  const apiId = process.env.SMS_RU_API_ID;
  if (apiId) {
    return sendSmsSmsRu(phone, message, apiId);
  }

  console.warn("SMS сервис не настроен.");
  return {
    ok: false,
    message: "SMS сервис не настроен. Укажите ESKIZ_EMAIL/ESKIZ_PASSWORD или SMS_RU_API_ID."
  };
}

async function sendSmsSmsRu(phone, message, apiId) {
  const url = new URL("https://sms.ru/sms/send");
  url.searchParams.set("api_id", apiId);
  url.searchParams.set("to", phone.replace(/\D/g, ""));
  url.searchParams.set("msg", message);
  url.searchParams.set("json", "1");

  try {
    const response = await fetch(url);
    const data = await response.json();
    if (data.status === "OK") {
      return { ok: true };
    }
    return {
      ok: false,
      message: data.status_text || "Не удалось отправить SMS."
    };
  } catch (err) {
    console.error("SMS send error", err);
    return { ok: false, message: "Ошибка соединения с SMS сервисом." };
  }
}

async function getEskizToken() {
  if (eskizToken && Date.now() < eskizTokenExpiresAt) {
    return eskizToken;
  }

  const email = process.env.ESKIZ_EMAIL;
  const password = process.env.ESKIZ_PASSWORD;
  const url = "https://notify.eskiz.uz/api/auth/login";

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ email, password })
  });

  const data = await response.json();
  const token =
    data?.data?.token ||
    data?.token ||
    data?.access_token ||
    data?.data?.access_token;

  if (!token) {
    throw new Error("Не удалось получить токен Eskiz.");
  }

  eskizToken = token;
  eskizTokenExpiresAt = Date.now() + 50 * 60 * 1000;
  return eskizToken;
}

async function sendSmsEskiz(phone, message) {
  const from = process.env.ESKIZ_FROM;
  if (!from) {
    return { ok: false, message: "Укажите ESKIZ_FROM (альфа-имя или короткий код)." };
  }

  try {
    const token = await getEskizToken();
    const response = await fetch("https://notify.eskiz.uz/api/message/sms/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        mobile_phone: phone.replace(/\D/g, ""),
        message,
        from
      })
    });

    const data = await response.json();
    if (data?.status === "success" || data?.status === "OK") {
      return { ok: true };
    }
    if (data?.message) {
      return { ok: false, message: data.message };
    }
    return { ok: false, message: "Не удалось отправить SMS." };
  } catch (err) {
    console.error("Eskiz SMS error", err);
    return { ok: false, message: "Ошибка соединения с SMS сервисом." };
  }
}

function buildTelegramRequestMessage({ student, requestNumber, reason, items }) {
  const lines = [
    "\u041d\u043e\u0432\u0430\u044f \u0437\u0430\u044f\u0432\u043a\u0430 \u043d\u0430 \u043c\u043e\u0434\u0443\u043b\u0438",
    "\u041d\u043e\u043c\u0435\u0440: " + requestNumber,
    "\u0421\u0442\u0443\u0434\u0435\u043d\u0442: " + student.full_name + " (" + student.student_id + ")",
    "\u0424\u0430\u043a\u0443\u043b\u044c\u0442\u0435\u0442: " + student.faculty,
    "\u041a\u0443\u0440\u0441: " + student.course,
    "\u0413\u0440\u0443\u043f\u043f\u0430: " + student.group_name,
    "\u0422\u0435\u043b\u0435\u0444\u043e\u043d: " + (student.phone || "\u2014"),
    "\u041f\u0440\u0438\u0447\u0438\u043d\u0430: " + reason,
    "\u041c\u043e\u0434\u0443\u043b\u0438:"
  ];

  items.forEach((item) => {
    lines.push("- " + item.name + " x" + item.qty);
  });

  return lines.join("\n");
}

async function sendTelegramMessage(text, chatIdOverride) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = (chatIdOverride || process.env.TELEGRAM_CHAT_ID || "").toString().trim();
  if (!token || !chatId) {
    console.warn("Telegram not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.");
    return { ok: false, message: "Telegram not configured" };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), telegramTimeoutMs);

  try {
    const response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true
      }),
      signal: controller.signal
    });

    const data = await response.json();
    if (data && data.ok) {
      return { ok: true };
    }
    return { ok: false, message: (data && data.description) || "Telegram send failed" };
  } catch (err) {
    console.error("Telegram send error", err);
    return { ok: false, message: "Telegram send failed" };
  } finally {
    clearTimeout(timeout);
  }
}

function renderCaptchaSvg(text) {
  const width = 170;
  const height = 54;
  const chars = text.split("");
  const lines = Array.from({ length: 8 })
    .map(() => {
      const x1 = Math.floor(Math.random() * width);
      const y1 = Math.floor(Math.random() * height);
      const x2 = Math.floor(Math.random() * width);
      const y2 = Math.floor(Math.random() * height);
      const stroke = `rgba(255,255,255,${0.15 + Math.random() * 0.25})`;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="1" />`;
    })
    .join("");

  const circles = Array.from({ length: 10 })
    .map(() => {
      const cx = Math.floor(Math.random() * width);
      const cy = Math.floor(Math.random() * height);
      const r = Math.floor(Math.random() * 6) + 2;
      const fill = `rgba(255,255,255,${0.05 + Math.random() * 0.1})`;
      return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" />`;
    })
    .join("");

  const textNodes = chars
    .map((char, index) => {
      const x = 18 + index * 28 + Math.floor(Math.random() * 6);
      const y = 34 + Math.floor(Math.random() * 10);
      const rotate = Math.floor(Math.random() * 24) - 12;
      const opacity = 0.85 + Math.random() * 0.15;
      return `<text x="${x}" y="${y}" fill="rgba(226,232,240,${opacity})" font-size="22" font-family="'Space Grotesk', sans-serif" transform="rotate(${rotate} ${x} ${y})">${char}</text>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f1624" />
      <stop offset="100%" stop-color="#121826" />
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="12" fill="url(#bg)" />
  ${circles}
  ${lines}
  ${textNodes}
</svg>`;
}

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function requireAuth(role) {
  return (req, res, next) => {
    if (!req.session.user || req.session.user.role !== role) {
      return res.redirect(role === "admin" ? "/admin/login" : "/login");
    }
    next();
  };
}

function getCart(req) {
  if (!req.session.cart) {
    req.session.cart = {};
  }
  return req.session.cart;
}

function getCartCount(req) {
  const cart = req.session.cart || {};
  return Object.values(cart).reduce((sum, qty) => sum + qty, 0);
}

function syncCartFromRequest(req) {
  const entries = Object.entries(req.body || {}).filter(([key]) => key.startsWith("qty_"));
  if (!entries.length) return { ok: true };

  const ids = entries
    .map(([key]) => Number(key.replace("qty_", "")))
    .filter((id) => Number.isInteger(id));
  if (!ids.length) return { ok: true };

  const placeholders = ids.map(() => "?").join(",");
  const modules = db
    .prepare(`SELECT id, available_qty, is_active FROM modules WHERE id IN (${placeholders})`)
    .all(...ids);
  const moduleMap = new Map(modules.map((item) => [item.id, item]));
  const cart = getCart(req);

  for (const [key, rawValue] of entries) {
    const id = Number(key.replace("qty_", ""));
    if (!Number.isInteger(id)) continue;
    const qty = Number(rawValue || 0);
    if (!Number.isInteger(qty) || qty < 0) {
      return { ok: false, message: "\u041d\u0435\u043a\u043e\u0440\u0440\u0435\u043a\u0442\u043d\u043e\u0435 \u043a\u043e\u043b\u0438\u0447\u0435\u0441\u0442\u0432\u043e." };
    }

    const moduleItem = moduleMap.get(id);
    if (!moduleItem || !moduleItem.is_active) {
      return { ok: false, message: "\u041c\u043e\u0434\u0443\u043b\u044c \u043d\u0435\u0434\u043e\u0441\u0442\u0443\u043f\u0435\u043d." };
    }
    if (qty > moduleItem.available_qty) {
      return { ok: false, message: "\u041d\u0435\u043b\u044c\u0437\u044f \u0432\u044b\u0431\u0440\u0430\u0442\u044c \u043a\u043e\u043b\u0438\u0447\u0435\u0441\u0442\u0432\u043e \u0431\u043e\u043b\u044c\u0448\u0435 \u0434\u043e\u0441\u0442\u0443\u043f\u043d\u043e\u0433\u043e." };
    }

    if (qty === 0) {
      delete cart[id];
    } else {
      cart[id] = qty;
    }
  }

  return { ok: true };
}

function buildCartItems(req) {
  const cart = getCart(req);
  const moduleIds = Object.keys(cart).map((id) => Number(id));
  if (!moduleIds.length) return [];

  const placeholders = moduleIds.map(() => "?").join(",");
  const modules = db
    .prepare(`SELECT * FROM modules WHERE id IN (${placeholders})`)
    .all(...moduleIds);

  return modules.map((moduleItem) => ({
    ...moduleItem,
    qty: cart[moduleItem.id] || 0
  }));
}

function generateRequestNumber() {
  const date = new Date();
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  let number = "";
  do {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    number = `RC-${y}${m}${d}-${suffix}`;
  } while (db.prepare("SELECT 1 FROM requests WHERE request_number = ?").get(number));
  return number;
}

function getRequestWithItems(requestId) {
  const request = db
    .prepare(
      `SELECT r.*, s.full_name, s.student_id AS student_code, s.faculty, s.course, s.group_name, s.phone, s.photo_url
       FROM requests r
       JOIN students s ON s.id = r.student_id
       WHERE r.id = ?`
    )
    .get(requestId);

  if (!request) return null;

  const items = db
    .prepare(
      `SELECT ri.*, m.name, m.description, m.available_qty, m.is_active
       FROM request_items ri
       JOIN modules m ON m.id = ri.module_id
       WHERE ri.request_id = ?`
    )
    .all(requestId);

  return { ...request, items };
}

function logActivity(actorRole, actorName, action, requestId, details) {
  db.prepare(
    "INSERT INTO activity_logs (actor_role, actor_name, action, request_id, created_at, details) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(actorRole, actorName, action, requestId || null, nowISO(), details || null);
}

function logAdminAction(adminId, action, requestId, details) {
  db.prepare(
    "INSERT INTO audit_logs (admin_id, action, request_id, created_at, details) VALUES (?, ?, ?, ?, ?)"
  ).run(adminId, action, requestId, nowISO(), details || null);

  const admin = db
    .prepare("SELECT full_name FROM admins WHERE id = ?")
    .get(adminId);
  const actorName = admin && admin.full_name ? admin.full_name : "Admin #" + adminId;
  logActivity("admin", actorName, action, requestId, details);
}

function nowISO() {
  return new Date().toISOString();
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return new Intl.DateTimeFormat("ru-RU", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}












































