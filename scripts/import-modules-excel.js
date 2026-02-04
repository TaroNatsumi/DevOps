const fs = require("fs");
const path = require("path");
const xlsx = require("xlsx");
const { Pool } = require("pg");
require("dotenv").config();

const [,, roboFileArg, uniFileArg] = process.argv;
const roboFile = roboFileArg || process.env.ROBOCLUB_FILE;
const uniFile = uniFileArg || process.env.UNIVERSITY_FILE;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}

const headerAliases = {
  name: ["name", "module", "module name", "название", "наименование", "nomi"],
  category: ["category", "type", "group", "категория", "kategoriyasi", "kategoriya"],
  qty: ["available_qty", "qty", "quantity", "stock", "остаток", "количество", "soni"],
  price: ["price", "cost", "compensation", "стоимость", "цена", "компенсация"],
  description: ["description", "desc", "details", "описание"]
};

function normalizeHeader(value) {
  return String(value || "").trim().toLowerCase();
}

function getValue(normalizedRow, aliases) {
  for (const alias of aliases) {
    const key = normalizeHeader(alias);
    if (Object.prototype.hasOwnProperty.call(normalizedRow, key)) {
      return normalizedRow[key];
    }
  }
  return undefined;
}

function parseIntegerValue(raw, defaultValue = 0) {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const normalized = String(raw).replace(",", ".").trim();
  const numberValue = Number(normalized);
  if (!Number.isFinite(numberValue) || !Number.isInteger(numberValue)) return null;
  return numberValue;
}

function parsePrice(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const normalized = String(raw).replace(",", ".").trim();
  const amount = Number(normalized);
  if (!Number.isFinite(amount)) return null;
  return amount;
}

function loadItems(filePath, ownerType) {
  if (!filePath) return [];
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const workbook = xlsx.readFile(filePath);
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  const rows = xlsx.utils.sheet_to_json(sheet, { defval: "" });
  const items = [];

  rows.forEach((row) => {
    const normalizedRow = {};
    Object.keys(row || {}).forEach((key) => {
      normalizedRow[normalizeHeader(key)] = row[key];
    });

    const nameRaw = getValue(normalizedRow, headerAliases.name);
    const name = String(nameRaw || "").trim();
    if (!name) return;

    const categoryRaw = getValue(normalizedRow, headerAliases.category);
    const descriptionRaw = getValue(normalizedRow, headerAliases.description);
    const qtyRaw = getValue(normalizedRow, headerAliases.qty);
    const priceRaw = getValue(normalizedRow, headerAliases.price);

    const qty = parseIntegerValue(qtyRaw, 0);
    if (qty === null || qty < 0) return;

    const price = parsePrice(priceRaw);
    if (price === null || price < 0) return;

    items.push({
      name,
      category: categoryRaw ? String(categoryRaw).trim() : null,
      description: descriptionRaw ? String(descriptionRaw).trim() : "",
      qty,
      price,
      ownerType
    });
  });

  return items;
}

async function main() {
  if (!roboFile && !uniFile) {
    console.error("Usage: node scripts/import-modules-excel.js <roboclub.xlsx> <university.xlsx>");
    console.error("Or set ROBOCLUB_FILE and UNIVERSITY_FILE env vars.");
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false }
  });

  const resetRequests = process.env.RESET_REQUESTS === "1";
  try {
    if (resetRequests) {
      await pool.query(
        "TRUNCATE request_items, requests, audit_logs, activity_logs, modules RESTART IDENTITY"
      );
    } else {
      await pool.query("DELETE FROM modules");
    }
  } catch (err) {
    console.error("Failed to clear modules.", err.message);
    if (!resetRequests) {
      console.error("Tip: set RESET_REQUESTS=1 to truncate related request tables too.");
    }
    await pool.end();
    process.exit(1);
  }

  const items = [
    ...loadItems(roboFile, "club"),
    ...loadItems(uniFile, "university")
  ];

  const dedup = new Map();
  for (const item of items) {
    const key = `${item.ownerType}::${item.name.toLowerCase()}`;
    if (!dedup.has(key)) {
      dedup.set(key, item);
    }
  }

  let inserted = 0;
  for (const item of dedup.values()) {
    await pool.query(
      `INSERT INTO modules (name, category, description, available_qty, is_active, price, owner_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [item.name, item.category, item.description, item.qty, true, item.price, item.ownerType]
    );
    inserted += 1;
  }

  await pool.end();
  console.log(`Imported ${inserted} modules.`);
}

main().catch((err) => {
  console.error("Import failed", err);
  process.exit(1);
});
