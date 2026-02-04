const path = require("path");
const fs = require("fs");
const multer = require("multer");
const crypto = require("crypto");
const xlsx = require("xlsx");
const express = require("express");
const client = require("prom-client");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");
const helmet = require("helmet");
require("dotenv").config();

const app = express();
const appName = process.env.APP_NAME || "roboclub-inventory";

client.collectDefaultMetrics();
client.register.setDefaultLabels({ app: appName });

const httpRequestDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"]
});

const catalogViews = new client.Counter({
  name: "roboclub_catalog_views_total",
  help: "Catalog page views"
});

const addToCartCounter = new client.Counter({
  name: "roboclub_add_to_cart_total",
  help: "Add to cart actions",
  labelNames: ["module_id"]
});

const requestEvents = new client.Counter({
  name: "roboclub_requests_total",
  help: "Request lifecycle events",
  labelNames: ["status"]
});

const requestValue = new client.Histogram({
  name: "roboclub_request_value",
  help: "Total compensation value per request",
  buckets: [0, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000]
});

const lastRequestItems = new client.Gauge({
  name: "roboclub_request_items_last",
  help: "Item count in the most recent request"
});
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false }
});

pool.on("error", (err) => {
  logEvent("error", "postgres_pool_error", { error: err.message });
});

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const storageBucket = process.env.SUPABASE_STORAGE_BUCKET || "student-photos";
const useSupabaseStorage = Boolean(supabaseUrl && supabaseKey);
const supabase = useSupabaseStorage ? createClient(supabaseUrl, supabaseKey) : null;

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function logEvent(level, message, details = {}) {
  const payload = {
    timestamp: new Date().toISOString(),
    level,
    message,
    app: appName,
    ...details
  };
  const output = JSON.stringify(payload);
  if (level === "error") {
    console.error(output);
  } else {
    console.log(output);
  }
}

function normalizeSql(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

async function dbGet(sql, params = []) {
  const result = await pool.query(normalizeSql(sql), params);
  return result.rows[0] || null;
}

async function dbAll(sql, params = []) {
  const result = await pool.query(normalizeSql(sql), params);
  return result.rows;
}

async function dbRun(sql, params = []) {
  return pool.query(normalizeSql(sql), params);
}

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tx = {
      query: (sql, params = []) => client.query(normalizeSql(sql), params)
    };
    const result = await fn(tx);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

const uploadsDir = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(__dirname, "public", "uploads");
if (!useSupabaseStorage && !fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith("image/")) {
      return cb(null, true);
    }
    cb(new Error("Only image files are allowed."));
  }
});

const spreadsheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".xlsx", ".xls", ".csv"].includes(ext)) {
      return cb(null, true);
    }
    cb(new Error("Only .xlsx, .xls, or .csv files are allowed."));
  }
});

const statusLabels = {
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
  issued: "Issued",
  returned: "Returned"
};

const statusClasses = {
  pending: "badge--pending",
  approved: "badge--approved",
  rejected: "badge--rejected",
  issued: "badge--issued",
  returned: "badge--returned"
};

const actionLabels = {
  request_create: "Request created",
  approve: "Approved",
  reject: "Rejected",
  issue: "Issued",
  return: "Returned"
};

const captchaTtlMs = 5 * 60 * 1000;
const telegramTimeoutMs = 6000;


app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));
if (!useSupabaseStorage) {
  app.use("/uploads", express.static(uploadsDir));
}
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
  res.locals.formatMoney = formatMoney;
  res.locals.cartCount = getCartCount(req);
  if (req.session.flash) {
    delete req.session.flash;
  }
  next();
});

app.use((req, res, next) => {
  const requestId = req.headers["x-request-id"] || crypto.randomUUID();
  req.requestId = requestId;
  res.set("x-request-id", requestId);

  const start = process.hrtime.bigint();
  const endTimer = httpRequestDuration.startTimer({ method: req.method });

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    const routeLabel = req.route?.path || req.path;
    endTimer({ route: routeLabel, status_code: res.statusCode });
    logEvent("info", "http_request", {
      request_id: requestId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      duration_ms: Number(durationMs.toFixed(1)),
      user_agent: req.get("user-agent") || "",
      user_id: req.session.user?.id || null,
      user_role: req.session.user?.role || null
    });
  });

  next();
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", uptime: process.uptime(), app: appName });
});

app.get("/metrics", asyncHandler(async (req, res) => {
  res.set("Content-Type", client.register.contentType);
  res.end(await client.register.metrics());
}));

app.get("/", (req, res) => {
  if (req.session.user?.role === "student") {
    return res.redirect("/catalog");
  }
  if (req.session.user?.role === "admin") {
    return res.redirect("/admin/requests");
  }
  res.render("home");
});

app.get("/policy", (req, res) => {
  res.render("policy");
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
    return res.status(400).json({ ok: false, message: "Enter the code from the image." });
  }
  const captchaSession = req.session.captcha;
  if (!captchaSession) {
    return res.status(400).json({ ok: false, message: "Captcha code expired. Refresh the image." });
  }
  if (Date.now() - captchaSession.createdAt > captchaTtlMs) {
    return res.status(400).json({ ok: false, message: "Captcha code expired. Refresh the image." });
  }
  if (captchaSession.code !== captchaValue) {
    return res.status(400).json({ ok: false, message: "Incorrect code from the image." });
  }
  req.session.captchaVerified = true;
  return res.json({ ok: true, message: "Captcha verified." });
});

app.post("/register", uploadPhoto, asyncHandler(async (req, res) => {
  const {
    fullName,
    studentId,
    faculty,
    course,
    group,
    phone,
    password,
    passwordConfirm,
    policyAccepted
  } = req.body;

  const errors = [];
  const studentIdValue = studentId?.trim();
  const courseValue = course?.trim();
  const groupValue = group?.trim();
  const phoneValue = phone?.trim();

  if (!fullName?.trim()) errors.push("Enter full name.");
  if (!studentIdValue) errors.push("Enter student ID.");
  if (!faculty?.trim()) errors.push("Enter faculty.");
  if (!courseValue) errors.push("Enter course.");
  if (!groupValue) errors.push("Enter group.");
  if (studentIdValue && !isDigits(studentIdValue))
    errors.push("Student ID must contain digits only.");
  if (courseValue && !isDigits(courseValue))
    errors.push("Course must contain digits only.");
  if (groupValue && !isGroupFormat(groupValue))
    errors.push("Group must be in format 22-301.");
  if (!phoneValue) errors.push("Enter phone number.");
  if (phoneValue && !isPhoneFormat(phoneValue))
    errors.push("Phone must be in format +998-00-000-00-00.");
  if (!req.session.captchaVerified) {
    errors.push("Please verify the captcha.");
  }

  if (!password || password.length < 6)
    errors.push("Password must be at least 6 characters.");
  if (password !== passwordConfirm)
    errors.push("Passwords do not match.");
  if (policyAccepted !== "1") {
    errors.push("Confirm that you have read the responsibility policy.");
  }

  if (errors.length) {
    setFlash(req, "error", errors.join(" "));
    return res.redirect("/register");
  }

  const existing = await dbGet(
    "SELECT id FROM students WHERE student_id = ?",
    [studentIdValue]
  );
  if (existing) {
    setFlash(req, "error", "Student ID is already registered.");
    return res.redirect("/register");
  }

  let photoPath = null;
  if (req.file) {
    try {
      photoPath = await savePhoto(req.file);
    } catch (err) {
      console.error("Photo upload error", err);
      setFlash(req, "error", "Failed to upload photo.");
      return res.redirect("/register");
    }
  }

  const passwordHash = bcrypt.hashSync(password, 10);
  await dbRun(
    `INSERT INTO students
      (full_name, student_id, faculty, course, group_name, phone, photo_url, password_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fullName.trim(),
      studentIdValue,
      faculty.trim(),
      courseValue,
      groupValue,
      phoneValue || null,
      photoPath,
      passwordHash,
      nowISO()
    ]
  );
  req.session.captcha = null;
  req.session.captchaVerified = false;

  setFlash(req, "success", "Registration complete. Please sign in.");
  res.redirect("/login");
}));

app.get("/login", (req, res) => {
  res.render("login");
});

app.post("/login", asyncHandler(async (req, res) => {
  const { studentId, password } = req.body;
  const studentIdValue = studentId?.trim();
  if (!studentIdValue || !password) {
    setFlash(req, "error", "Enter student ID and password.");
    return res.redirect("/login");
  }
  if (!isDigits(studentIdValue)) {
    setFlash(req, "error", "Student ID must contain digits only.");
    return res.redirect("/login");
  }

  const student = await dbGet(
    "SELECT * FROM students WHERE student_id = ?",
    [studentIdValue]
  );
  if (!student) {
    setFlash(req, "error", "Invalid ID or password.");
    return res.redirect("/login");
  }

  const isValid = bcrypt.compareSync(password, student.password_hash);
  if (!isValid) {
    setFlash(req, "error", "Invalid ID or password.");
    return res.redirect("/login");
  }

  req.session.user = {
    id: student.id,
    role: "student",
    name: student.full_name
  };
  res.redirect("/catalog");
}));

app.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.redirect("/");
  });
});

app.get("/catalog", requireAuth("student"), asyncHandler(async (req, res) => {
  catalogViews.inc();
  const search = req.query.q?.trim();
  const inStock = req.query.inStock === "1";
  const category = req.query.category?.trim();
  const minPriceRaw = req.query.minPrice?.trim();
  const maxPriceRaw = req.query.maxPrice?.trim();
  const sort = req.query.sort?.trim();

  const minPrice = minPriceRaw ? Number(minPriceRaw.replace(",", ".")) : null;
  const maxPrice = maxPriceRaw ? Number(maxPriceRaw.replace(",", ".")) : null;

  let query = "SELECT * FROM modules WHERE is_active = true";
  const params = [];

  if (search) {
    query += " AND (name ILIKE ? OR description ILIKE ?)";
    params.push(`%${search}%`, `%${search}%`);
  }
  if (inStock) {
    query += " AND available_qty > 0";
  }
  if (category && category !== "all") {
    query += " AND category = ?";
    params.push(category);
  }
  if (Number.isFinite(minPrice)) {
    query += " AND price >= ?";
    params.push(minPrice);
  }
  if (Number.isFinite(maxPrice)) {
    query += " AND price <= ?";
    params.push(maxPrice);
  }

  const sortMap = {
    name: "name",
    priceAsc: "price ASC",
    priceDesc: "price DESC",
    stockDesc: "available_qty DESC"
  };
  const sortKey = sortMap[sort] ? sort : "name";
  query += ` ORDER BY ${sortMap[sortKey]}`;

  const modules = await dbAll(query, params);
  const categories = (await dbAll(
    "SELECT DISTINCT category FROM modules WHERE category IS NOT NULL AND category <> '' ORDER BY category"
  )).map((row) => row.category);
  res.render("catalog", {
    modules,
    cart: getCart(req),
    categories,
    filters: {
      q: search || "",
      inStock,
      category: category || "all",
      minPrice: minPriceRaw || "",
      maxPrice: maxPriceRaw || "",
      sort: sortKey
    }
  });
}));

app.get("/catalog/university", requireAnyAuth(["student", "admin"]), asyncHandler(async (req, res) => {
  catalogViews.inc();
  const modules = await dbAll(
    "SELECT * FROM modules WHERE is_active = true AND owner_type = 'university' ORDER BY name"
  );
  res.render("ownership-university", {
    modules,
    cart: getCart(req),
    canAdd: req.session.user?.role === "student"
  });
}));

app.get("/catalog/club", requireAnyAuth(["student", "admin"]), asyncHandler(async (req, res) => {
  catalogViews.inc();
  const modules = await dbAll(
    "SELECT * FROM modules WHERE is_active = true AND owner_type <> 'university' ORDER BY name"
  );
  res.render("ownership-club", {
    modules,
    cart: getCart(req),
    canAdd: req.session.user?.role === "student"
  });
}));

app.post("/cart/add", requireAuth("student"), asyncHandler(async (req, res) => {
  const moduleId = Number(req.body.moduleId);
  const qty = Number(req.body.qty || 1);
  const wantsJson = req.xhr || (req.get("accept") || "").includes("application/json");
  const moduleItem = await dbGet(
    "SELECT * FROM modules WHERE id = ? AND is_active = true",
    [moduleId]
  );

  if (!moduleItem) {
    if (wantsJson) {
      return res.status(400).json({ ok: false, message: "Module is unavailable." });
    }
    setFlash(req, "error", "Module is unavailable.");
    return res.redirect("/catalog");
  }

  if (!Number.isInteger(qty) || qty <= 0) {
    if (wantsJson) {
      return res.status(400).json({ ok: false, message: "Invalid quantity." });
    }
    setFlash(req, "error", "Invalid quantity.");
    return res.redirect("/catalog");
  }

  const cart = getCart(req);
  const currentQty = cart[moduleId] || 0;
  const newQty = currentQty + qty;

  if (newQty > moduleItem.available_qty) {
    if (wantsJson) {
      return res.status(400).json({
        ok: false,
        message: "Cannot select a quantity greater than available."
      });
    }
    setFlash(
      req,
      "error",
      "Cannot select a quantity greater than available."
    );
    return res.redirect("/catalog");
  }

  cart[moduleId] = newQty;
  addToCartCounter.inc({ module_id: String(moduleId) }, qty);
  if (wantsJson) {
    return res.json({
      ok: true,
      message: "Module added to cart.",
      cartCount: getCartCount(req),
      item: {
        id: moduleId,
        qty: newQty
      }
    });
  }
  setFlash(req, "success", "Module added to cart.");
  res.redirect("/catalog");
}));

app.get("/cart", requireAuth("student"), asyncHandler(async (req, res) => {
  const cartItems = await buildCartItems(req);
  res.render("cart", { cartItems });
}));

app.post("/cart/update", requireAuth("student"), asyncHandler(async (req, res) => {
  const moduleId = Number(req.body.moduleId);
  const qty = Number(req.body.qty || 0);
  const wantsJson = req.xhr || (req.get("accept") || "").includes("application/json");
  const moduleItem = await dbGet(
    "SELECT * FROM modules WHERE id = ? AND is_active = true",
    [moduleId]
  );

  if (!moduleItem) {
    if (wantsJson) {
      return res.status(400).json({ ok: false, message: "Module is unavailable." });
    }
    setFlash(req, "error", "Module is unavailable.");
    return res.redirect("/cart");
  }

  if (!Number.isInteger(qty) || qty < 0) {
    if (wantsJson) {
      return res.status(400).json({ ok: false, message: "Invalid quantity." });
    }
    setFlash(req, "error", "Invalid quantity.");
    return res.redirect("/cart");
  }

  const cart = getCart(req);

  if (qty === 0) {
    delete cart[moduleId];
  } else if (qty > moduleItem.available_qty) {
    if (wantsJson) {
      return res.status(400).json({
        ok: false,
        message: "Cannot select a quantity greater than available."
      });
    }
    setFlash(
      req,
      "error",
      "Cannot select a quantity greater than available."
    );
    return res.redirect("/cart");
  } else {
    cart[moduleId] = qty;
  }

  if (wantsJson) {
    const cartItems = await buildCartItems(req);
    const totalCost = cartItems.reduce(
      (sum, item) => sum + Number(item.price || 0) * item.qty,
      0
    );
    const item = cartItems.find((entry) => entry.id === moduleId);
    return res.json({
      ok: true,
      message: "Cart updated.",
      cartCount: getCartCount(req),
      itemsCount: cartItems.length,
      totalCostFormatted: formatMoney(totalCost),
      removedId: qty === 0 ? moduleId : null,
      item: item
        ? {
            id: item.id,
            qty: item.qty,
            totalFormatted: formatMoney((item.price || 0) * item.qty)
          }
        : null
    });
  }

  setFlash(req, "success", "Cart updated.");
  res.redirect("/cart");
}));

app.post("/cart/remove", requireAuth("student"), asyncHandler(async (req, res) => {
  const moduleId = Number(req.body.moduleId);
  const wantsJson = req.xhr || (req.get("accept") || "").includes("application/json");
  const cart = getCart(req);
  delete cart[moduleId];
  if (wantsJson) {
    const cartItems = await buildCartItems(req);
    const totalCost = cartItems.reduce(
      (sum, item) => sum + Number(item.price || 0) * item.qty,
      0
    );
    return res.json({
      ok: true,
      message: "Module removed from cart.",
      cartCount: getCartCount(req),
      itemsCount: cartItems.length,
      totalCostFormatted: formatMoney(totalCost),
      removedId: moduleId
    });
  }

  setFlash(req, "success", "Module removed from cart.");
  res.redirect("/cart");
}));

app.post("/requests", requireAuth("student"), asyncHandler(async (req, res) => {
  const reason = req.body.reason?.trim();
  if (req.body.policyAccepted !== "1") {
    setFlash(req, "error", "Confirm that you have read the responsibility policy.");
    return res.redirect("/cart");
  }
  const syncResult = await syncCartFromRequest(req);
  if (!syncResult.ok) {
    setFlash(req, "error", syncResult.message);
    return res.redirect("/cart");
  }
  const cartItems = await buildCartItems(req);

  if (!cartItems.length) {
    setFlash(req, "error", "Cart is empty.");
    return res.redirect("/cart");
  }

  if (!reason) {
    setFlash(req, "error", "Provide a reason for use.");
    return res.redirect("/cart");
  }

  const unavailable = cartItems.find(
    (item) => item.qty > item.available_qty || !item.is_active
  );
  if (unavailable) {
    setFlash(req, "error", "Some modules are no longer available.");
    return res.redirect("/cart");
  }

  const requestNumber = await generateRequestNumber();
  const requestId = await withTransaction(async (tx) => {
    const result = await tx.query(
      `INSERT INTO requests
        (request_number, student_id, status, reason_text, created_at)
       VALUES (?, ?, ?, ?, ?)
       RETURNING id`,
      [requestNumber, req.session.user.id, "pending", reason, nowISO()]
    );
    const createdId = result.rows[0].id;
    for (const item of cartItems) {
      await tx.query(
        "INSERT INTO request_items (request_id, module_id, qty) VALUES (?, ?, ?)",
        [createdId, item.id, item.qty]
      );
    }
    return createdId;
  });
  const totalValue = cartItems.reduce(
    (sum, item) => sum + Number(item.price || 0) * item.qty,
    0
  );
  const totalItems = cartItems.reduce((sum, item) => sum + item.qty, 0);
  requestEvents.inc({ status: "created" });
  requestValue.observe(totalValue);
  lastRequestItems.set(totalItems);
  req.session.cart = {};
  const student = await dbGet(
    `SELECT full_name, student_id, faculty, course, group_name, phone
     FROM students
     WHERE id = ?`,
    [req.session.user.id]
  );

  if (student) {
    const actorName = `${student.full_name} (${student.student_id})`;
    const itemsSummary = cartItems
      .map((item) => `${item.name} x${item.qty}`)
      .join(", ");
    try {
      await logActivity(
        "student",
        actorName,
        "request_create",
        requestId,
        `Reason: ${reason}. Modules: ${itemsSummary}`
      );
    } catch (err) {
      console.error("Activity log error", err);
    }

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

  setFlash(req, "success", "Request submitted for review.");
  res.redirect("/requests");
}));

app.get("/requests", requireAuth("student"), asyncHandler(async (req, res) => {
  const requests = await dbAll(
    `SELECT r.*, s.full_name
     FROM requests r
     JOIN students s ON s.id = r.student_id
     WHERE r.student_id = ?
     ORDER BY r.created_at DESC`,
    [req.session.user.id]
  );
  res.render("requests", { requests });
}));

app.get("/requests/:id", requireAuth("student"), asyncHandler(async (req, res) => {
  const requestId = Number(req.params.id);
  const request = await getRequestWithItems(requestId);
  if (!request || request.student_id !== req.session.user.id) {
    return res.status(404).render("not-found");
  }
  res.render("request-details", { request, isAdmin: false });
}));

app.get("/admin/login", (req, res) => {
  res.render("admin/login");
});

app.post("/admin/login", asyncHandler(async (req, res) => {
  const { username, password } = req.body;
  if (!username?.trim() || !password) {
    setFlash(req, "error", "Enter username and password.");
    return res.redirect("/admin/login");
  }

  const admin = await dbGet(
    "SELECT * FROM admins WHERE username = ?",
    [username.trim()]
  );
  if (!admin) {
    setFlash(req, "error", "Invalid username or password.");
    return res.redirect("/admin/login");
  }

  const isValid = bcrypt.compareSync(password, admin.password_hash);
  if (!isValid) {
    setFlash(req, "error", "Invalid username or password.");
    return res.redirect("/admin/login");
  }

  req.session.user = {
    id: admin.id,
    role: "admin",
    name: admin.full_name
  };
  res.redirect("/admin/requests");
}));

app.get("/admin", requireAuth("admin"), (req, res) => {
  res.redirect("/admin/requests");
});

app.get("/admin/requests", requireAuth("admin"), asyncHandler(async (req, res) => {
  const statusFilter = statusLabels[req.query.status] ? req.query.status : "";
  const search = req.query.q?.trim();
  const dateFrom = req.query.from?.trim();
  const dateTo = req.query.to?.trim();

  const baseQuery =
    "SELECT r.*, s.full_name, s.student_id FROM requests r JOIN students s ON s.id = r.student_id";
  const baseFilters = [];
  const baseParams = [];

  if (search) {
    baseFilters.push(
      "(r.request_number ILIKE ? OR s.full_name ILIKE ? OR s.student_id ILIKE ?)"
    );
    baseParams.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  if (dateFrom) {
    baseFilters.push("r.created_at::date >= ?");
    baseParams.push(dateFrom);
  }
  if (dateTo) {
    baseFilters.push("r.created_at::date <= ?");
    baseParams.push(dateTo);
  }

  const baseWhere = baseFilters.length ? " WHERE " + baseFilters.join(" AND ") : "";
  const statusWhere = statusFilter
    ? (baseWhere ? " AND r.status = ?" : " WHERE r.status = ?")
    : "";
  const requestParams = statusFilter ? [...baseParams, statusFilter] : baseParams;

  const requests = await dbAll(
    `${baseQuery}${baseWhere}${statusWhere} ORDER BY r.created_at DESC`,
    requestParams
  );

  const counters = (await dbAll(
    `SELECT r.status, COUNT(*) as count
     FROM requests r
     JOIN students s ON s.id = r.student_id${baseWhere}
     GROUP BY r.status`,
    baseParams
  )).map((item) => ({ ...item, count: Number(item.count) }));
  const totalRow = await dbGet(
    `SELECT COUNT(*) as count FROM requests r JOIN students s ON s.id = r.student_id${baseWhere}`,
    baseParams
  );
  const totalCount = totalRow ? Number(totalRow.count) : 0;

  const queryParams = new URLSearchParams();
  if (search) queryParams.set("q", search);
  if (dateFrom) queryParams.set("from", dateFrom);
  if (dateTo) queryParams.set("to", dateTo);

  res.render("admin/requests", {
    requests,
    statusFilter,
    counters,
    totalCount,
    filters: {
      q: search || "",
      from: dateFrom || "",
      to: dateTo || "",
      queryString: queryParams.toString()
    }
  });
}));

app.get("/admin/telegram/test", requireAuth("admin"), asyncHandler(async (req, res) => {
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
}));

app.get("/admin/logs", requireAuth("admin"), asyncHandler(async (req, res) => {
  const logs = await dbAll(
    `SELECT l.*, r.request_number
     FROM activity_logs l
     LEFT JOIN requests r ON r.id = l.request_id
     ORDER BY l.created_at DESC
     LIMIT 200`
  );
  res.render("admin/logs", { logs });
}));

app.get("/admin/admins", requireAuth("admin"), asyncHandler(async (req, res) => {
  const admins = await dbAll(
    `SELECT id, username, full_name, public_id, created_at
     FROM admins
     ORDER BY id`
  );
  res.render("admin/admins", { admins });
}));

app.post("/admin/admins/:id/update", requireAuth("admin"), asyncHandler(async (req, res) => {
  const adminId = Number(req.params.id);
  if (adminId !== req.session.user.id) {
    setFlash(req, "error", "You can only update your own name.");
    return res.redirect("/admin/admins");
  }
  const fullName = req.body.fullName?.trim();
  if (!fullName) {
    setFlash(req, "error", "Enter full name.");
    return res.redirect("/admin/admins");
  }

  await dbRun("UPDATE admins SET full_name = ? WHERE id = ?", [fullName, adminId]);
  setFlash(req, "success", "Admin name updated.");
  res.redirect("/admin/admins");
}));

app.get("/admin/requests/:id", requireAuth("admin"), asyncHandler(async (req, res) => {
  const requestId = Number(req.params.id);
  const request = await getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  res.render("admin/request-details", { request });
}));

app.post("/admin/requests/:id/approve", requireAuth("admin"), asyncHandler(async (req, res) => {
  const requestId = Number(req.params.id);
  const request = await getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "pending") {
    setFlash(req, "error", "Request has already been processed.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  const insufficient = request.items.find(
    (item) => item.qty > item.available_qty
  );
  if (insufficient) {
    setFlash(
      req,
      "error",
      "Not enough modules in stock to approve."
    );
    return res.redirect(`/admin/requests/${requestId}`);
  }

  await withTransaction(async (tx) => {
    for (const item of request.items) {
      await tx.query(
        "UPDATE modules SET available_qty = available_qty - ? WHERE id = ?",
        [item.qty, item.module_id]
      );
    }

    await tx.query(
      `UPDATE requests
       SET status = ?, decided_at = ?, decided_by_admin_id = ?
       WHERE id = ?`,
      ["approved", nowISO(), req.session.user.id, requestId]
    );
  });

  await logAdminAction(req.session.user.id, "approve", requestId, "Request approved");
  requestEvents.inc({ status: "approved" });
  setFlash(req, "success", "Request approved.");
  res.redirect(`/admin/requests/${requestId}`);
}));

app.post("/admin/requests/:id/reject", requireAuth("admin"), asyncHandler(async (req, res) => {
  const requestId = Number(req.params.id);
  const rejectReason = req.body.rejectReason?.trim();
  const request = await getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "pending") {
    setFlash(req, "error", "Request has already been processed.");
    return res.redirect(`/admin/requests/${requestId}`);
  }
  if (!rejectReason) {
    setFlash(req, "error", "Provide a rejection reason.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  await dbRun(
    `UPDATE requests
     SET status = ?, decided_at = ?, decided_by_admin_id = ?, reject_reason = ?
     WHERE id = ?`,
    ["rejected", nowISO(), req.session.user.id, rejectReason, requestId]
  );

  await logAdminAction(req.session.user.id, "reject", requestId, rejectReason);
  requestEvents.inc({ status: "rejected" });
  setFlash(req, "success", "Request rejected.");
  res.redirect(`/admin/requests/${requestId}`);
}));

app.post("/admin/requests/:id/issue", requireAuth("admin"), asyncHandler(async (req, res) => {
  const requestId = Number(req.params.id);
  const request = await getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "approved") {
    setFlash(req, "error", "Only an approved request can be issued.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  let issuedByName = req.session.user?.name || null;
  if (!issuedByName) {
    const admin = await dbGet("SELECT full_name FROM admins WHERE id = ?", [req.session.user.id]);
    issuedByName = admin?.full_name || null;
  }
  const adminRow = await dbGet("SELECT public_id FROM admins WHERE id = ?", [req.session.user.id]);
  if (!adminRow?.public_id) {
    await dbRun(
      "UPDATE admins SET public_id = ? WHERE id = ?",
      [generateAdminPublicId(), req.session.user.id]
    );
  }

  await dbRun(
    `UPDATE requests
     SET status = ?, issued_at = ?, issued_by_admin_id = ?, issued_by_name = ?
     WHERE id = ?`,
    ["issued", nowISO(), req.session.user.id, issuedByName, requestId]
  );

  await logAdminAction(req.session.user.id, "issue", requestId, "Modules issued");
  requestEvents.inc({ status: "issued" });
  setFlash(req, "success", "Status updated to Issued.");
  res.redirect(`/admin/requests/${requestId}`);
}));

app.post("/admin/requests/:id/return", requireAuth("admin"), asyncHandler(async (req, res) => {
  const requestId = Number(req.params.id);
  const request = await getRequestWithItems(requestId);
  if (!request) {
    return res.status(404).render("not-found");
  }
  if (request.status !== "issued") {
    setFlash(req, "error", "Return is only possible after issue.");
    return res.redirect(`/admin/requests/${requestId}`);
  }

  await withTransaction(async (tx) => {
    for (const item of request.items) {
      await tx.query(
        "UPDATE modules SET available_qty = available_qty + ? WHERE id = ?",
        [item.qty, item.module_id]
      );
    }

    await tx.query(
      `UPDATE requests
       SET status = ?, returned_at = ?
       WHERE id = ?`,
      ["returned", nowISO(), requestId]
    );
  });

  await logAdminAction(req.session.user.id, "return", requestId, "Modules returned");
  requestEvents.inc({ status: "returned" });
  setFlash(req, "success", "Status updated to Returned.");
  res.redirect(`/admin/requests/${requestId}`);
}));
app.get("/admin/modules", requireAuth("admin"), asyncHandler(async (req, res) => {
  const search = req.query.q?.trim();
  const inStock = req.query.inStock === "1";
  const active = req.query.active || "all";
  const category = req.query.category?.trim();
  const minPriceRaw = req.query.minPrice?.trim();
  const maxPriceRaw = req.query.maxPrice?.trim();
  const sort = req.query.sort?.trim();

  const minPrice = minPriceRaw ? Number(minPriceRaw.replace(",", ".")) : null;
  const maxPrice = maxPriceRaw ? Number(maxPriceRaw.replace(",", ".")) : null;

  let query = "SELECT * FROM modules WHERE 1=1";
  const params = [];

  if (search) {
    query += " AND (name ILIKE ? OR description ILIKE ?)";
    params.push(`%${search}%`, `%${search}%`);
  }
  if (active === "active") {
    query += " AND is_active = true";
  } else if (active === "inactive") {
    query += " AND is_active = false";
  }
  if (category && category !== "all") {
    query += " AND category = ?";
    params.push(category);
  }
  if (inStock) {
    query += " AND available_qty > 0";
  }
  if (Number.isFinite(minPrice)) {
    query += " AND price >= ?";
    params.push(minPrice);
  }
  if (Number.isFinite(maxPrice)) {
    query += " AND price <= ?";
    params.push(maxPrice);
  }

  const sortMap = {
    name: "name",
    priceAsc: "price ASC",
    priceDesc: "price DESC",
    stockDesc: "available_qty DESC"
  };
  const sortKey = sortMap[sort] ? sort : "name";
  query += ` ORDER BY ${sortMap[sortKey]}`;

  const modules = await dbAll(query, params);
  const categories = (await dbAll(
    "SELECT DISTINCT category FROM modules WHERE category IS NOT NULL AND category <> '' ORDER BY category"
  )).map((row) => row.category);
  res.render("admin/modules", {
    modules,
    categories,
    filters: {
      q: search || "",
      inStock,
      active,
      category: category || "all",
      minPrice: minPriceRaw || "",
      maxPrice: maxPriceRaw || "",
      sort: sortKey
    }
  });
}));

app.post("/admin/modules/import", requireAuth("admin"), uploadSpreadsheet, asyncHandler(async (req, res) => {
  if (!req.file) {
    setFlash(req, "error", "Select a .xlsx, .xls, or .csv file to import.");
    return res.redirect("/admin/modules");
  }

  let workbook;
  try {
    workbook = xlsx.read(req.file.buffer, { type: "buffer" });
  } catch (err) {
    console.error("Spreadsheet parse error", err);
    setFlash(req, "error", "Failed to read the spreadsheet. Make sure the file is valid.");
    return res.redirect("/admin/modules");
  }

  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    setFlash(req, "error", "Spreadsheet has no sheets.");
    return res.redirect("/admin/modules");
  }

  const sheet = workbook.Sheets[sheetName];
  const rows = xlsx.utils.sheet_to_json(sheet, { defval: "" });
  if (!rows.length) {
    setFlash(req, "error", "Spreadsheet is empty.");
    return res.redirect("/admin/modules");
  }

  const { items, errors, skippedEmpty } = parseModuleImportRows(rows);
  if (!items.length) {
    const errorPreview = errors.slice(0, 3).join(" ");
    setFlash(
      req,
      "error",
      errorPreview ? `No valid rows. ${errorPreview}` : "No valid rows to import."
    );
    return res.redirect("/admin/modules");
  }

  await withTransaction(async (tx) => {
    for (const item of items) {
      await tx.query(
        `INSERT INTO modules (name, category, description, available_qty, is_active, price, owner_type)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [item.name, item.category, item.description, item.qty, item.isActive, item.price, item.ownerType]
      );
    }
  });

  let message = `Imported ${items.length} module(s).`;
  const skipped = errors.length + skippedEmpty;
  if (skipped > 0) {
    message += ` Skipped ${skipped} row(s).`;
  }
  if (errors.length) {
    message += ` First issues: ${errors.slice(0, 3).join(" ")}`;
  }

  setFlash(req, "success", message);
  res.redirect("/admin/modules");
}));


app.post("/admin/modules/create", requireAuth("admin"), asyncHandler(async (req, res) => {
  const { name, category, description, availableQty, isActive, price, ownerType } = req.body;
  if (!name?.trim()) {
    setFlash(req, "error", "Enter module name.");
    return res.redirect("/admin/modules");
  }

  const qty = Number(availableQty || 0);
  if (!Number.isInteger(qty) || qty < 0) {
    setFlash(req, "error", "Invalid quantity.");
    return res.redirect("/admin/modules");
  }

  const priceValue = parsePrice(price);
  if (priceValue === null || priceValue < 0) {
    setFlash(req, "error", "Invalid module cost.");
    return res.redirect("/admin/modules");
  }
  const owner = ownerType === "university" ? "university" : "club";

  await dbRun(
    `INSERT INTO modules (name, category, description, available_qty, is_active, price, owner_type)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      name.trim(),
      category?.trim() || null,
      description?.trim() || "",
      qty,
      Boolean(isActive),
      priceValue,
      owner
    ]
  );

  setFlash(req, "success", "Module added.");
  res.redirect("/admin/modules");
}));

app.post("/admin/modules/:id/update", requireAuth("admin"), asyncHandler(async (req, res) => {
  const moduleId = Number(req.params.id);
  const { name, category, description, availableQty, isActive, price, ownerType } = req.body;
  const qty = Number(availableQty || 0);
  if (!name?.trim()) {
    setFlash(req, "error", "Name cannot be empty.");
    return res.redirect("/admin/modules");
  }
  if (!Number.isInteger(qty) || qty < 0) {
    setFlash(req, "error", "Invalid quantity.");
    return res.redirect("/admin/modules");
  }

  const priceValue = parsePrice(price);
  if (priceValue === null || priceValue < 0) {
    setFlash(req, "error", "Invalid module cost.");
    return res.redirect("/admin/modules");
  }
  const owner = ownerType === "university" ? "university" : "club";

  await dbRun(
    `UPDATE modules
     SET name = ?, category = ?, description = ?, available_qty = ?, is_active = ?, price = ?, owner_type = ?
     WHERE id = ?`,
    [
      name.trim(),
      category?.trim() || null,
      description?.trim() || "",
      qty,
      Boolean(isActive),
      priceValue,
      owner,
      moduleId
    ]
  );

  setFlash(req, "success", "Module updated.");
  res.redirect("/admin/modules");
}));

app.use((req, res) => {
  res.status(404).render("not-found");
});


async function initDb() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS students (
      id SERIAL PRIMARY KEY,
      full_name TEXT NOT NULL,
      student_id TEXT NOT NULL UNIQUE,
      faculty TEXT NOT NULL,
      course TEXT NOT NULL,
      group_name TEXT NOT NULL,
      phone TEXT,
      photo_url TEXT,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      public_id TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS modules (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT,
      description TEXT,
      available_qty INTEGER NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      price NUMERIC(12,2) NOT NULL DEFAULT 0,
      owner_type TEXT NOT NULL DEFAULT 'club',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS requests (
      id SERIAL PRIMARY KEY,
      request_number TEXT NOT NULL UNIQUE,
      student_id INTEGER NOT NULL REFERENCES students(id),
      status TEXT NOT NULL,
      reason_text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ,
      decided_by_admin_id INTEGER REFERENCES admins(id),
      reject_reason TEXT,
      issued_at TIMESTAMPTZ,
      issued_by_admin_id INTEGER REFERENCES admins(id),
      issued_by_name TEXT,
      returned_at TIMESTAMPTZ
    )`,
    `CREATE TABLE IF NOT EXISTS request_items (
      id SERIAL PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES requests(id),
      module_id INTEGER NOT NULL REFERENCES modules(id),
      qty INTEGER NOT NULL
    )`,
    `ALTER TABLE admins ADD COLUMN IF NOT EXISTS public_id TEXT UNIQUE`,
    `ALTER TABLE modules ADD COLUMN IF NOT EXISTS category TEXT`,
    `ALTER TABLE modules ADD COLUMN IF NOT EXISTS price NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE modules ADD COLUMN IF NOT EXISTS owner_type TEXT NOT NULL DEFAULT 'club'`,
    `ALTER TABLE modules ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
    `ALTER TABLE requests ADD COLUMN IF NOT EXISTS issued_by_admin_id INTEGER REFERENCES admins(id)`,
    `ALTER TABLE requests ADD COLUMN IF NOT EXISTS issued_by_name TEXT`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY,
      admin_id INTEGER NOT NULL REFERENCES admins(id),
      action TEXT NOT NULL,
      request_id INTEGER NOT NULL REFERENCES requests(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      details TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS activity_logs (
      id SERIAL PRIMARY KEY,
      actor_role TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      request_id INTEGER REFERENCES requests(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      details TEXT
    )`
  ];

  for (const statement of statements) {
    await dbRun(statement);
  }
}

async function seedDb() {
  const adminRow = await dbGet("SELECT COUNT(*) as count FROM admins");
  const adminCount = adminRow ? Number(adminRow.count) : 0;
  if (adminCount === 0) {
    const username = process.env.ADMIN_USER || "admin";
    const password = process.env.ADMIN_PASS || "admin123";
    const passwordHash = bcrypt.hashSync(password, 10);
    const publicId = generateAdminPublicId();
    await dbRun(
      "INSERT INTO admins (username, full_name, password_hash, public_id, created_at) VALUES (?, ?, ?, ?, ?)",
      [username, "Administrator", passwordHash, publicId, nowISO()]
    );
    console.log(
      `Created default admin: ${username} / ${password}. Change via ADMIN_USER/ADMIN_PASS env vars.`
    );
  }

  const testerUsername = process.env.ADMIN_TEST_USER || "admin2";
  const testerPassword = process.env.ADMIN_TEST_PASS || "admin123";
  const existingTester = await dbGet("SELECT id FROM admins WHERE username = ?", [testerUsername]);
  if (!existingTester) {
    const testerHash = bcrypt.hashSync(testerPassword, 10);
    const testerPublicId = generateAdminPublicId();
    await dbRun(
      "INSERT INTO admins (username, full_name, password_hash, public_id, created_at) VALUES (?, ?, ?, ?, ?)",
      [testerUsername, "Second Administrator", testerHash, testerPublicId, nowISO()]
    );
    console.log(`Created secondary admin: ${testerUsername} / ${testerPassword}.`);
  }

  const adminsToUpdate = await dbAll(
    "SELECT id FROM admins WHERE public_id IS NULL OR public_id = '' OR char_length(public_id) > 12 OR public_id NOT LIKE 'ADM-%'"
  );
  if (adminsToUpdate.length) {
    for (const admin of adminsToUpdate) {
      await dbRun("UPDATE admins SET public_id = ? WHERE id = ?", [generateAdminPublicId(), admin.id]);
    }
  }

  await dbRun("UPDATE modules SET owner_type = 'club' WHERE owner_type IS NULL OR owner_type = ''");

  const modules = [
    ["Arduino Uno", "Controllers", "Microcontroller base board", 12, true, 120000, "club"],
    ["Arduino Nano", "Controllers", "Compact microcontroller board", 20, true, 90000, "club"],
    ["ESP32 DevKit", "Controllers", "WiFi/Bluetooth MCU board", 15, true, 110000, "club"],
    ["HC-SR04", "Sensors", "Ultrasonic distance sensor", 25, true, 35000, "club"],
    ["L298N", "Drivers", "Motor driver", 10, true, 60000, "club"],
    ["MG996R", "Servo drives", "Servo motor", 10, true, 80000, "club"],
    ["Arduino Mega 2560", "Controllers", "Extended microcontroller board", 8, true, 170000, "university"],
    ["Raspberry Pi 4", "Single-board computers", "Single-board computer", 4, true, 950000, "university"],
    ["STM32 Blue Pill", "Controllers", "STM32F103 board", 12, true, 65000, "university"],
    ["BME280", "Sensors", "Pressure and humidity sensor", 12, true, 70000, "university"],
    ["DRV8825", "Drivers", "Stepper motor driver", 12, true, 65000, "university"],
    ["OLED 0.96\" I2C", "Displays", "OLED display", 12, true, 80000, "university"],
    ["ESP8266 NodeMCU", "Controllers", "WiFi MCU board", 10, true, 85000, "university"],
    ["Raspberry Pi Pico", "Controllers", "RP2040 microcontroller board", 10, true, 75000, "university"],
    ["RFID RC522", "Sensors", "RFID reader module", 12, true, 55000, "university"],
    ["MPU-6050", "Sensors", "6-axis gyro/accel sensor", 12, true, 45000, "university"],
    ["GPS NEO-6M", "Sensors", "GPS receiver module", 8, true, 120000, "university"],
    ["TFT 1.8\" SPI", "Displays", "TFT color display", 8, true, 90000, "university"],
    ["Relay Module 4CH", "Drivers", "4-channel relay module", 10, true, 70000, "university"],
    ["A4988", "Drivers", "Stepper motor driver", 10, true, 50000, "university"],
    ["NEMA17 Stepper Motor", "Motors", "Stepper motor", 6, true, 180000, "university"],
    ["12V 5A Power Supply", "Power", "DC power adapter", 6, true, 120000, "university"]
  ];

  for (const moduleItem of modules) {
      await dbRun(
        `INSERT INTO modules (name, category, description, available_qty, is_active, price, owner_type)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM modules WHERE name = ?)`,
        [...moduleItem, moduleItem[0]]
      );
  }
}

function uploadPhoto(req, res, next) {
  upload.single("photo")(req, res, (err) => {
    if (err) {
      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? "Photo must be 3MB or less."
          : err.message || "Photo upload error.";
      setFlash(req, "error", message);
      return res.redirect("/register");
    }
    next();
  });
}

function uploadSpreadsheet(req, res, next) {
  spreadsheetUpload.single("file")(req, res, (err) => {
    if (err) {
      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? "Spreadsheet must be 5MB or less."
          : err.message || "Spreadsheet upload error.";
      setFlash(req, "error", message);
      return res.redirect("/admin/modules");
    }
    next();
  });
}

async function savePhoto(file) {
  if (!file) return null;

  const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
  const safeName = `student-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`;

  if (useSupabaseStorage && supabase) {
    const objectPath = `students/${safeName}`;
    const { error } = await supabase.storage
      .from(storageBucket)
      .upload(objectPath, file.buffer, {
        contentType: file.mimetype,
        upsert: false
      });

    if (error) {
      throw error;
    }

    const { data } = supabase.storage.from(storageBucket).getPublicUrl(objectPath);
    return data.publicUrl;
  }

  const fullPath = path.join(uploadsDir, safeName);
  await fs.promises.writeFile(fullPath, file.buffer);
  return `/uploads/${safeName}`;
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

function parsePrice(value) {
  if (value === undefined || value === null || value === "") return 0;
  const normalized = String(value).replace(",", ".").trim();
  const amount = Number(normalized);
  if (!Number.isFinite(amount)) return null;
  return amount;
}

function generateAdminPublicId() {
  return `ADM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

const moduleImportHeaders = {
  name: ["name", "module", "module name", "modulename", "item", "название", "наименование"],
  category: ["category", "type", "group", "категория"],
  description: ["description", "desc", "details", "описание"],
  owner: ["owner", "ownership", "belonging", "source", "принадлежность", "владелец"],
  qty: [
    "available_qty",
    "available qty",
    "availableqty",
    "qty",
    "quantity",
    "stock",
    "остаток",
    "количество"
  ],
  price: [
    "price",
    "cost",
    "compensation",
    "damage",
    "damage compensation",
    "damage_compensation",
    "damagecompensation",
    "стоимость",
    "цена",
    "компенсация"
  ],
  active: ["is_active", "isactive", "active", "status", "enabled", "активен", "доступен"]
};

function normalizeHeader(value) {
  return String(value || "").trim().toLowerCase();
}

function getRowValue(normalizedRow, aliases) {
  for (const alias of aliases) {
    const key = normalizeHeader(alias);
    if (Object.prototype.hasOwnProperty.call(normalizedRow, key)) {
      return normalizedRow[key];
    }
  }
  return undefined;
}

function parseBooleanValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean") return raw;
  const value = String(raw).trim().toLowerCase();
  if (!value) return null;
  if (["1", "true", "yes", "y", "active", "enabled", "да", "активен", "on"].includes(value)) {
    return true;
  }
  if (["0", "false", "no", "n", "inactive", "disabled", "нет", "неактивен", "off"].includes(value)) {
    return false;
  }
  return null;
}

function parseIntegerValue(raw, defaultValue) {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const normalized = String(raw).replace(",", ".").trim();
  const numberValue = Number(normalized);
  if (!Number.isFinite(numberValue) || !Number.isInteger(numberValue)) return null;
  return numberValue;
}

function parseOwnerValue(raw) {
  if (raw === undefined || raw === null || raw === "") return "club";
  const value = String(raw).trim().toLowerCase();
  if (["university", "uni", "univ", "университет", "вуз", "university property"].includes(value)) {
    return "university";
  }
  if (["club", "roboclub", "клуб", "robo club"].includes(value)) {
    return "club";
  }
  return null;
}

function parseModuleImportRows(rows) {
  const items = [];
  const errors = [];
  let skippedEmpty = 0;

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const normalizedRow = {};
    Object.keys(row || {}).forEach((key) => {
      normalizedRow[normalizeHeader(key)] = row[key];
    });

    const hasValues = Object.values(normalizedRow).some((value) => String(value).trim() !== "");
    if (!hasValues) {
      skippedEmpty += 1;
      return;
    }

    const nameRaw = getRowValue(normalizedRow, moduleImportHeaders.name);
    const name = String(nameRaw || "").trim();
    if (!name) {
      errors.push(`Row ${rowNumber}: missing module name.`);
      return;
    }

    const categoryRaw = getRowValue(normalizedRow, moduleImportHeaders.category);
    const descriptionRaw = getRowValue(normalizedRow, moduleImportHeaders.description);
    const ownerRaw = getRowValue(normalizedRow, moduleImportHeaders.owner);
    const ownerType = parseOwnerValue(ownerRaw);
    if (ownerType === null) {
      errors.push(`Row ${rowNumber}: invalid owner type.`);
      return;
    }

    const qtyRaw = getRowValue(normalizedRow, moduleImportHeaders.qty);
    const qty = parseIntegerValue(qtyRaw, 0);
    if (qty === null || qty < 0) {
      errors.push(`Row ${rowNumber}: invalid quantity.`);
      return;
    }

    const priceRaw = getRowValue(normalizedRow, moduleImportHeaders.price);
    const priceValue = parsePrice(priceRaw);
    if (priceValue === null || priceValue < 0) {
      errors.push(`Row ${rowNumber}: invalid price.`);
      return;
    }

    const activeRaw = getRowValue(normalizedRow, moduleImportHeaders.active);
    let isActive = true;
    if (activeRaw !== undefined && activeRaw !== null && String(activeRaw).trim() !== "") {
      const parsed = parseBooleanValue(activeRaw);
      if (parsed === null) {
        errors.push(`Row ${rowNumber}: invalid is_active value.`);
        return;
      }
      isActive = parsed;
    }

    items.push({
      name,
      category: categoryRaw ? String(categoryRaw).trim() : null,
      description: descriptionRaw ? String(descriptionRaw).trim() : "",
      qty,
      price: priceValue,
      isActive,
      ownerType
    });
  });

  return { items, errors, skippedEmpty };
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

  console.warn("SMS service is not configured.");
  return {
    ok: false,
    message: "SMS service is not configured. Set ESKIZ_EMAIL/ESKIZ_PASSWORD or SMS_RU_API_ID."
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
      message: data.status_text || "Failed to send SMS."
    };
  } catch (err) {
    console.error("SMS send error", err);
    return { ok: false, message: "SMS service connection error." };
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
    throw new Error("Failed to obtain Eskiz token.");
  }

  eskizToken = token;
  eskizTokenExpiresAt = Date.now() + 50 * 60 * 1000;
  return eskizToken;
}

async function sendSmsEskiz(phone, message) {
  const from = process.env.ESKIZ_FROM;
  if (!from) {
    return { ok: false, message: "Set ESKIZ_FROM (alpha name or short code)." };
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
    return { ok: false, message: "Failed to send SMS." };
  } catch (err) {
    console.error("Eskiz SMS error", err);
    return { ok: false, message: "SMS service connection error." };
  }
}

function buildTelegramRequestMessage({ student, requestNumber, reason, items }) {
  const lines = [
    "New module request",
    "Request: " + requestNumber,
    "Student: " + student.full_name + " (" + student.student_id + ")",
    "Faculty: " + student.faculty,
    "Course: " + student.course,
    "Group: " + student.group_name,
    "Phone: " + (student.phone || "N/A"),
    "Reason: " + reason,
    "Modules:"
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

function requireAnyAuth(roles = []) {
  return (req, res, next) => {
    if (!req.session.user) {
      return res.redirect("/login");
    }
    if (roles.length && !roles.includes(req.session.user.role)) {
      return res.redirect("/");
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

async function syncCartFromRequest(req) {
  const entries = Object.entries(req.body || {}).filter(([key]) => key.startsWith("qty_"));
  if (!entries.length) return { ok: true };

  const ids = entries
    .map(([key]) => Number(key.replace("qty_", "")))
    .filter((id) => Number.isInteger(id));
  if (!ids.length) return { ok: true };

  const placeholders = ids.map(() => "?").join(",");
  const modules = await dbAll(
    `SELECT id, available_qty, is_active FROM modules WHERE id IN (${placeholders})`,
    ids
  );
  const moduleMap = new Map(modules.map((item) => [item.id, item]));
  const cart = getCart(req);

  for (const [key, rawValue] of entries) {
    const id = Number(key.replace("qty_", ""));
    if (!Number.isInteger(id)) continue;
    const qty = Number(rawValue || 0);
    if (!Number.isInteger(qty) || qty < 0) {
      return { ok: false, message: "Invalid quantity." };
    }

    const moduleItem = moduleMap.get(id);
    if (!moduleItem || !moduleItem.is_active) {
      return { ok: false, message: "Module is unavailable." };
    }
    if (qty > moduleItem.available_qty) {
      return { ok: false, message: "Cannot select a quantity greater than available." };
    }

    if (qty === 0) {
      delete cart[id];
    } else {
      cart[id] = qty;
    }
  }

  return { ok: true };
}

async function buildCartItems(req) {
  const cart = getCart(req);
  const moduleIds = Object.keys(cart).map((id) => Number(id));
  if (!moduleIds.length) return [];

  const placeholders = moduleIds.map(() => "?").join(",");
  const modules = await dbAll(
    `SELECT * FROM modules WHERE id IN (${placeholders})`,
    moduleIds
  );

  return modules.map((moduleItem) => ({
    ...moduleItem,
    qty: cart[moduleItem.id] || 0
  }));
}

async function generateRequestNumber() {
  const date = new Date();
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  let number = "";
  do {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    number = `RC-${y}${m}${d}-${suffix}`;
  } while (await dbGet("SELECT 1 FROM requests WHERE request_number = ?", [number]));
  return number;
}

async function getRequestWithItems(requestId) {
  const request = await dbGet(
    `SELECT r.*,
        s.full_name,
        s.student_id AS student_code,
        s.faculty,
        s.course,
        s.group_name,
        s.phone,
        s.photo_url,
        da.full_name AS decided_by_name,
        ia.full_name AS issued_by_admin_name,
        ia.public_id AS issued_by_admin_public_id
     FROM requests r
     JOIN students s ON s.id = r.student_id
     LEFT JOIN admins da ON da.id = r.decided_by_admin_id
     LEFT JOIN admins ia ON ia.id = r.issued_by_admin_id
     WHERE r.id = ?`,
    [requestId]
  );

  if (!request) return null;

  const items = await dbAll(
    `SELECT ri.*, m.name, m.description, m.available_qty, m.is_active, m.price
     FROM request_items ri
     JOIN modules m ON m.id = ri.module_id
     WHERE ri.request_id = ?`,
    [requestId]
  );

  return { ...request, items };
}

async function logActivity(actorRole, actorName, action, requestId, details) {
  await dbRun(
    "INSERT INTO activity_logs (actor_role, actor_name, action, request_id, created_at, details) VALUES (?, ?, ?, ?, ?, ?)",
    [actorRole, actorName, action, requestId || null, nowISO(), details || null]
  );
}

async function logAdminAction(adminId, action, requestId, details) {
  await dbRun(
    "INSERT INTO audit_logs (admin_id, action, request_id, created_at, details) VALUES (?, ?, ?, ?, ?)",
    [adminId, action, requestId, nowISO(), details || null]
  );

  const admin = await dbGet("SELECT full_name FROM admins WHERE id = ?", [adminId]);
  const actorName = admin && admin.full_name ? admin.full_name : "Admin #" + adminId;
  await logActivity("admin", actorName, action, requestId, details);
}

function nowISO() {
  return new Date().toISOString();
}

function formatDate(value) {
  if (!value) return "N/A";
  const date = new Date(value);
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

function formatMoney(value) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return "0 UZS";
  return `${new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  }).format(amount)} UZS`;
}

async function migrateRussianModuleText() {
  const ruAdmin = "\u0410\u0434\u043c\u0438\u043d\u0438\u0441\u0442\u0440\u0430\u0442\u043e\u0440";
  const ruControllers = "\u041a\u043e\u043d\u0442\u0440\u043e\u043b\u043b\u0435\u0440\u044b";
  const ruMicrocontroller = "\u041c\u0438\u043a\u0440\u043e\u043a\u043e\u043d\u0442\u0440\u043e\u043b\u043b\u0435\u0440";
  const ruMicrocontrollers = "\u041c\u0438\u043a\u0440\u043e\u043a\u043e\u043d\u0442\u0440\u043e\u043b\u043b\u0435\u0440\u044b";
  const ruSbc = "\u041e\u0434\u043d\u043e\u043f\u043b\u0430\u0442\u043d\u044b\u0435 \u041f\u041a";
  const ruSensors = "\u0414\u0430\u0442\u0447\u0438\u043a\u0438";
  const ruServo = "\u0421\u0435\u0440\u0432\u043e \u043f\u0440\u0438\u0432\u043e\u0434\u044b";
  const ruDrivers = "\u0414\u0440\u0430\u0439\u0432\u0435\u0440\u044b";
  const ruBaseBoard = "\u0411\u0430\u0437\u043e\u0432\u0430\u044f \u043f\u043b\u0430\u0442\u0430 \u043c\u0438\u043a\u0440\u043e\u043a\u043e\u043d\u0442\u0440\u043e\u043b\u043b\u0435\u0440\u0430";
  const ruSbcDesc = "\u041e\u0434\u043d\u043e\u043f\u043b\u0430\u0442\u043d\u044b\u0439 \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440";
  const ruUltrasonic = "\u0423\u043b\u044c\u0442\u0440\u0430\u0437\u0432\u0443\u043a\u043e\u0432\u043e\u0439 \u0434\u0430\u0442\u0447\u0438\u043a \u0440\u0430\u0441\u0441\u0442\u043e\u044f\u043d\u0438\u044f";
  const ruServoDesc = "\u0421\u0435\u0440\u0432\u043e\u043f\u0440\u0438\u0432\u043e\u0434";
  const ruDriverDesc = "\u0414\u0440\u0430\u0439\u0432\u0435\u0440 \u043c\u043e\u0442\u043e\u0440\u043e\u0432";
  const ruReason = "\u041f\u0440\u0438\u0447\u0438\u043d\u0430:";
  const ruModules = "\u041c\u043e\u0434\u0443\u043b\u0438:";

  await dbRun(
    `UPDATE admins
     SET full_name = 'Administrator'
     WHERE full_name = '${ruAdmin}'`
  );

  await dbRun(
    `UPDATE activity_logs
     SET actor_name = REPLACE(actor_name, '${ruAdmin}', 'Administrator')
     WHERE actor_name LIKE '%' || '${ruAdmin}' || '%'`
  );

  await dbRun(
    `UPDATE activity_logs
     SET details = REPLACE(REPLACE(details, '${ruReason}', 'Reason:'), '${ruModules}', 'Modules:')
     WHERE details LIKE '%' || '${ruReason}' || '%' OR details LIKE '%' || '${ruModules}' || '%'`
  );

  await dbRun(
    `UPDATE audit_logs
     SET details = CASE action
       WHEN 'approve' THEN 'Request approved'
       WHEN 'reject' THEN 'Request rejected'
       WHEN 'issue' THEN 'Modules issued'
       WHEN 'return' THEN 'Modules returned'
       ELSE details
     END
     WHERE action IN ('approve','reject','issue','return')`
  );

  await dbRun(
    `UPDATE modules
     SET category = CASE category
       WHEN '${ruControllers}' THEN 'Controllers'
       WHEN '${ruMicrocontroller}' THEN 'Microcontrollers'
       WHEN '${ruMicrocontrollers}' THEN 'Microcontrollers'
       WHEN '${ruSbc}' THEN 'Single-board computers'
       WHEN '${ruSensors}' THEN 'Sensors'
       WHEN '${ruServo}' THEN 'Servo drives'
       WHEN '${ruDrivers}' THEN 'Drivers'
       ELSE category
     END
     WHERE category IN ('${ruControllers}','${ruMicrocontroller}','${ruMicrocontrollers}','${ruSbc}','${ruSensors}','${ruServo}','${ruDrivers}')`
  );

  await dbRun(
    `UPDATE modules
     SET description = CASE
       WHEN name = 'Arduino Uno' AND description = '${ruBaseBoard}' THEN 'Microcontroller base board'
       WHEN name = 'Raspberry Pi 4' AND description = '${ruSbcDesc}' THEN 'Single-board computer'
       WHEN name = 'HC-SR04' AND description = '${ruUltrasonic}' THEN 'Ultrasonic distance sensor'
       WHEN name = 'MG996R' AND description = '${ruServoDesc}' THEN 'Servo motor'
       WHEN name = 'L298N' AND description = '${ruDriverDesc}' THEN 'Motor driver'
       ELSE description
     END
     WHERE name IN ('Arduino Uno','Raspberry Pi 4','HC-SR04','MG996R','L298N')`
  );
}

app.use((err, req, res, next) => {
  logEvent("error", "unhandled_error", {
    request_id: req.requestId || null,
    path: req.originalUrl,
    error: err.message,
    stack: err.stack
  });
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).send("Something went wrong. Please try again later.");
});

async function startServer() {
  await initDb();
  await migrateRussianModuleText();
  await seedDb();
  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    logEvent("info", "server_started", { port });
  });
}

startServer().catch((err) => {
  logEvent("error", "startup_failed", { error: err.message, stack: err.stack });
  process.exit(1);
});
