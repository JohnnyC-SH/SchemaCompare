"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const { t } = require("./l10n");
const {
  tableKey,
  blankTable,
  takeDefaultLine,
  takeComputedLine,
  takePrimaryKeyLine,
  takeForeignKeyLine,
  takeIndexLine,
  takeCheckLine,
  scriptTableDefinition,
  scriptTableTypeDefinition,
  normalizeTypeArgs,
  typeArg,
} = require("./tableScript");

const SKIP_DIRECTORIES = new Set(["bin", "obj", "Properties", "node_modules", ".git", ".vs", "Security"]);
const TYPE_FOLDERS = {
  tables: "Table",
  "stored procedures": "Procedure",
  functions: "Function",
  views: "View",
  triggers: "Trigger",
  "user defined types": "TableType",
  "user-defined types": "TableType",
  "user defined table types": "TableType",
  "user-defined table types": "TableType",
  "table types": "TableType",
};
const TYPE_LABEL = {
  Table: "Table",
  TableType: "Table type",
  Procedure: "Procedure",
  Function: "Function",
  View: "View",
  Trigger: "Trigger",
};
const SQL_TYPES = new Set([
  "bigint", "binary", "bit", "char", "date", "datetime", "datetime2", "datetimeoffset",
  "decimal", "float", "geography", "geometry", "hierarchyid", "image", "int", "money",
  "nchar", "ntext", "numeric", "nvarchar", "real", "rowversion", "smalldatetime",
  "smallint", "smallmoney", "sql_variant", "text", "time", "timestamp", "tinyint",
  "uniqueidentifier", "varbinary", "varchar", "xml",
]);
const ACTION_LABEL = {
  add: "Add",
  change: "Change",
  delete: "Delete",
};
const catalogCache = {
  modules: new Map(),
  tables: new Map(),
};

async function buildNameDiff(source, target) {
  const sourceObjects = await loadEndpoint(source);
  const targetObjects = await loadEndpoint(target);
  const database = source.kind === "database" ? source.value : target.kind === "database" ? target.value : "";
  catalogCache.modules = database ? await queryModuleDefinitions(database) : new Map();
  catalogCache.tables = database ? await queryTableCatalog(database) : new Map();
  const targetKeys = new Map(targetObjects.map((item) => [objectKey(item), item]));
  const sourceKeys = new Map(sourceObjects.map((item) => [objectKey(item), item]));
  const rows = [];

  for (const item of sourceObjects) {
    const other = targetKeys.get(objectKey(item));
    if (!other) {
      rows.push(makeRow(item, null, "add", rows.length));
    } else if (!sameObject(item, other, source, target)) {
      rows.push(makeRow(item, other, "change", rows.length));
    }
  }
  for (const item of targetObjects) {
    if (!sourceKeys.has(objectKey(item))) {
      rows.push(makeRow(null, item, "delete", rows.length));
    }
  }

  rows.sort((a, b) =>
    a.schema.localeCompare(b.schema, "es", { sensitivity: "base" })
    || a.typeLabel.localeCompare(b.typeLabel, vscode.env.language, { sensitivity: "base" })
    || (a.sourceName || a.targetName).localeCompare(b.sourceName || b.targetName, "es", { sensitivity: "base" })
  );
  rows.forEach((row, index) => {
    row.id = String(index);
  });
  return rows;
}

async function readObjectScript(row, database) {
  const sourceText = await sideScript(row.file, row.sourceName, row, database);
  const targetText = await sideScript(row.targetFile, row.targetName, row, database);
  return { sourceText, targetText };
}

async function sideScript(file, name, row, database) {
  if (file && fs.existsSync(file)) {
    return fs.readFileSync(file, "utf8");
  }
  if (!name || !database || !row.schema || !row.name) {
    return "";
  }
  if (row.type === "Table" || row.type === "TableType") {
    const script = row.type === "Table"
      ? scriptTable(row.schema, row.name)
      : scriptTableType(row.schema, row.name);
    if (script) {
      return script;
    }
  } else {
    const cached = catalogCache.modules.get(objectKey(row));
    if (cached) {
      return cached;
    }
  }
  return readTargetScript(database, row.schema, row.name, row.type);
}

async function loadEndpoint(endpoint) {
  if (!endpoint) {
    throw new Error(t("Missing source or target"));
  }
  if (endpoint.kind === "project") {
    return collectProjectObjects(endpoint.value);
  }
  if (endpoint.kind === "database") {
    return queryDatabaseObjects(endpoint.value);
  }
  throw new Error(t("That type cannot be compared yet"));
}

function collectProjectObjects(projectFile) {
  const root = path.dirname(projectFile);
  const objects = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return objects;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRECTORIES.has(entry.name)) {
      continue;
    }
    const schemaDir = path.join(root, entry.name);
    let children = [];
    try {
      children = fs.readdirSync(schemaDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory()) {
        continue;
      }
      const type = TYPE_FOLDERS[child.name.toLowerCase()];
      if (!type) {
        continue;
      }
      const folder = path.join(schemaDir, child.name);
      let files = [];
      try {
        files = fs.readdirSync(folder);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.toLowerCase().endsWith(".sql")) {
          continue;
        }
        const fullPath = path.join(folder, file);
        if (type === "TableType" && !isTableTypeScript(fs.readFileSync(fullPath, "utf8"))) {
          continue;
        }
        const name = file.replace(/\.sql$/i, "");
        objects.push({
          schema: entry.name,
          name,
          type,
          fullName: `${entry.name}.${name}`,
          file: fullPath,
        });
      }
    }
  }
  return objects;
}

async function queryDatabaseObjects(database) {
  if (!/^[A-Za-z0-9_]+$/.test(database || "")) {
    throw new Error(t("Invalid database name"));
  }
  const sql = [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'|' + o.name + N'|' + CASE o.type",
    "WHEN 'U' THEN 'Table' WHEN 'P' THEN 'Procedure' WHEN 'PC' THEN 'Procedure'",
    "WHEN 'V' THEN 'View' WHEN 'FN' THEN 'Function' WHEN 'TF' THEN 'Function'",
    "WHEN 'IF' THEN 'Function' WHEN 'TR' THEN 'Trigger' ELSE 'Other' END",
    "FROM sys.objects o",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE o.is_ms_shipped = 0 AND o.type IN ('U','P','PC','V','FN','TF','IF','TR')",
    "UNION ALL",
    "SELECT s.name + N'|' + tt.name + N'|TableType'",
    "FROM sys.table_types tt",
    "INNER JOIN sys.schemas s ON s.schema_id = tt.schema_id",
    "WHERE tt.is_user_defined = 1;",
  ].join(" ");
  const stdout = await runLocalSql(database, sql, false);
  const objects = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("Msg") || /rows affected/i.test(trimmed)) {
      continue;
    }
    const parts = trimmed.split("|");
    if (parts.length < 3 || parts[2] === "Other") {
      continue;
    }
    objects.push({
      schema: parts[0],
      name: parts[1],
      type: parts[2],
      fullName: `${parts[0]}.${parts[1]}`,
      file: "",
    });
  }
  return objects;
}

async function readTargetScript(database, schema, name, type) {
  const objectId = `OBJECT_ID(N'${quoteIdent(schema)}.${quoteIdent(name)}')`;
  const sql = type === "Table"
    ? [
        "SET NOCOUNT ON;",
        "SELECT c.name + N' ' + TYPE_NAME(c.user_type_id) + CASE WHEN c.is_nullable = 1 THEN N' NULL' ELSE N' NOT NULL' END",
        "FROM sys.columns c",
        "INNER JOIN sys.objects o ON o.object_id = c.object_id",
        "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
        `WHERE s.name = N'${escapeLiteral(schema)}' AND o.name = N'${escapeLiteral(name)}'`,
        "ORDER BY c.column_id;",
      ].join(" ")
    : `SET NOCOUNT ON; SELECT OBJECT_DEFINITION(${objectId});`;
  const stdout = await runLocalSql(database, sql, true);
  return stdout.replace(/\n\(\d+ rows affected\)\s*$/i, "").trim();
}

function makeRow(source, target, action, index) {
  const item = source || target;
  return {
    id: String(index),
    schema: item.schema,
    name: item.name,
    type: item.type,
    typeLabel: t(TYPE_LABEL[item.type] || item.type),
    action,
    actionLabel: t(ACTION_LABEL[action]),
    sourceName: source ? source.fullName : "",
    targetName: target ? target.fullName : "",
    file: source && source.file ? source.file : "",
    targetFile: target && target.file ? target.file : "",
  };
}

function sameObject(sourceItem, targetItem, source, target) {
  const project = source.kind === "project" ? sourceItem : target.kind === "project" ? targetItem : null;
  if (!project || !project.file || !fs.existsSync(project.file)) {
    return true;
  }
  if (project.type === "Table" || project.type === "TableType") {
    return tableMatches(project);
  }
  const dbText = catalogCache.modules.get(objectKey(project));
  if (dbText == null) {
    return true;
  }
  return normalizeSql(fs.readFileSync(project.file, "utf8")) === normalizeSql(dbText);
}

function tableMatches(project) {
  const fileSig = signatureFromFile(fs.readFileSync(project.file, "utf8"));
  const dbSig = signatureFromCatalog(project.schema, project.name);
  if (!fileSig || !dbSig) {
    return true;
  }
  return fileSig === dbSig;
}

function normalizeSql(text) {
  return String(text || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\bgo\b/gi, " ")
    .replace(/\bset\s+(ansi_nulls|quoted_identifier|ansi_padding|ansi_warnings|concat_null_yields_null)\s+(on|off)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isTableTypeScript(text) {
  return /\bcreate\s+type\b[\s\S]*?\bas\s+table\b/i.test(String(text || ""));
}

function parseColumnLine(line) {
  const bracketed = line.match(/^\s*\[([^\]]+)\]\s+([A-Za-z][A-Za-z0-9_]*)\s*(?:\(\s*([^)]*?)\s*\))?/);
  if (bracketed) {
    const type = bracketed[2].toLowerCase();
    if (["constraint", "primary", "unique", "foreign", "index", "key", "on", "with"].includes(type)) {
      return null;
    }
    return { name: bracketed[1], type, args: bracketed[3] || "" };
  }
  const plain = line.match(/^\s*([A-Za-z_][\w]*)\s+([A-Za-z][A-Za-z0-9_]*)\s*(?:\(\s*([^)]*?)\s*\))?/);
  if (!plain || !SQL_TYPES.has(plain[2].toLowerCase())) {
    return null;
  }
  return { name: plain[1], type: plain[2].toLowerCase(), args: plain[3] || "" };
}

function signatureFromFile(text) {
  const columns = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const column = parseColumnLine(line);
    if (!column) {
      continue;
    }
    const type = column.type;
    const args = normalizeTypeArgs(type, column.args.replace(/\s+/g, "").toLowerCase());
    const nullable = /\bnot\s+null\b/i.test(line) ? "0" : /\bnull\b/i.test(line) ? "1" : "0";
    const identity = line.match(/\bidentity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/i);
    columns.push([column.name.toLowerCase(), type, args, nullable, identity ? "1" : "0", identity ? String(Number(identity[1])) : "", identity ? String(Number(identity[2])) : ""].join("|"));
  }
  if (!columns.length) {
    return "";
  }
  const pk = primaryKeyFromFile(text);
  return columns.join("\n") + (pk ? `\npk|${pk}` : "");
}

function primaryKeyFromFile(text) {
  const match = String(text || "").match(/\bprimary\s+key\b[^(\n]*\(([^)]*)\)/i);
  if (!match) {
    return "";
  }
  const names = [];
  for (const part of match[1].split(",")) {
    const name = part.match(/\[([^\]]+)\]/);
    if (name) {
      names.push(name[1].toLowerCase());
    }
  }
  return names.join(",");
}

function signatureFromCatalog(schema, name) {
  const table = catalogCache.tables.get(tableKey(schema, name));
  if (!table || !table.columns.length) {
    return "";
  }
  const columns = table.columns.map((column) => [
    column.name.toLowerCase(),
    column.type.toLowerCase(),
    normalizeTypeArgs(column.type.toLowerCase(), typeArg(column)),
    column.nullable ? "1" : "0",
    column.identity ? "1" : "0",
    column.identity ? String(Number(column.seed)) : "",
    column.identity ? String(Number(column.increment)) : "",
  ].join("|"));
  const pk = table.pk.map((item) => item.toLowerCase()).join(",");
  return columns.join("\n") + (pk ? `\npk|${pk}` : "");
}

function scriptTable(schema, name) {
  return scriptTableDefinition(catalogCache.tables.get(tableKey(schema, name)));
}

function scriptTableType(schema, name) {
  return scriptTableTypeDefinition(catalogCache.tables.get(tableKey(schema, name)));
}

async function queryModuleDefinitions(database) {
  const sql = [
    "SET NOCOUNT ON;",
    "WITH defs AS (",
    "SELECT s.name AS sch, o.name AS nm,",
    "CASE o.type WHEN 'P' THEN 'Procedure' WHEN 'PC' THEN 'Procedure' WHEN 'V' THEN 'View'",
    "WHEN 'FN' THEN 'Function' WHEN 'TF' THEN 'Function' WHEN 'IF' THEN 'Function' ELSE 'Trigger' END AS typ,",
    "REPLACE(REPLACE(REPLACE(ISNULL(OBJECT_DEFINITION(o.object_id), N''), N'|', NCHAR(2)), CHAR(13), N''), CHAR(10), NCHAR(1)) AS def",
    "FROM sys.objects o INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE o.is_ms_shipped = 0 AND o.type IN ('P','PC','V','FN','TF','IF','TR')",
    "), nums AS (",
    "SELECT TOP (12) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS n FROM sys.all_objects",
    ")",
    "SELECT N'~' + d.sch + N'|' + d.nm + N'|' + d.typ + N'|' + CAST(n.n AS nvarchar(10)) + N'|'",
    "+ CAST(LEN(SUBSTRING(d.def, n.n * 20000 + 1, 20000)) AS nvarchar(10)) + N'|'",
    "+ SUBSTRING(d.def, n.n * 20000 + 1, 20000)",
    "FROM defs d INNER JOIN nums n ON n.n * 20000 < CASE WHEN LEN(d.def) = 0 THEN 1 ELSE LEN(d.def) END;",
  ].join(" ");
  const stdout = await runLocalSql(database, sql, true);
  const groups = new Map();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("~")) {
      continue;
    }
    const parts = line.slice(1).split("|");
    if (parts.length < 6) {
      continue;
    }
    const key = `${parts[2]}|${parts[0].toLowerCase()}|${parts[1].toLowerCase()}`;
    const index = Number(parts[3]);
    const length = Number(parts[4]);
    let payload = parts.slice(5).join("|");
    if (Number.isFinite(length) && length >= 0 && payload.length > length) {
      payload = payload.slice(0, length);
    }
    payload = payload.replace(/\u0001/g, "\n").replace(/\u0002/g, "|");
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key)[index] = payload;
  }
  const modules = new Map();
  for (const [key, chunks] of groups) {
    modules.set(key, chunks.join(""));
  }
  return modules;
}

async function queryTableCatalog(database) {
  const columnsSql = [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'|' + o.name + N'|' + CAST(c.column_id AS nvarchar(10)) + N'|' + c.name + N'|'",
    "+ TYPE_NAME(c.user_type_id) + N'|' + CAST(c.max_length AS nvarchar(10)) + N'|'",
    "+ CAST(c.precision AS nvarchar(10)) + N'|' + CAST(c.scale AS nvarchar(10)) + N'|'",
    "+ CAST(c.is_nullable AS nvarchar(1)) + N'|' + CAST(c.is_identity AS nvarchar(1)) + N'|'",
    "+ ISNULL(CAST(ic.seed_value AS nvarchar(40)), N'') + N'|' + ISNULL(CAST(ic.increment_value AS nvarchar(40)), N'')",
    "FROM sys.columns c",
    "INNER JOIN sys.objects o ON o.object_id = c.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id",
    "WHERE o.is_ms_shipped = 0 AND o.type = 'U'",
    "ORDER BY s.name, o.name, c.column_id;",
  ].join(" ");
  const typeColumnsSql = [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'|' + tt.name + N'|' + CAST(c.column_id AS nvarchar(10)) + N'|' + c.name + N'|'",
    "+ TYPE_NAME(c.user_type_id) + N'|' + CAST(c.max_length AS nvarchar(10)) + N'|'",
    "+ CAST(c.precision AS nvarchar(10)) + N'|' + CAST(c.scale AS nvarchar(10)) + N'|'",
    "+ CAST(c.is_nullable AS nvarchar(1)) + N'|' + CAST(c.is_identity AS nvarchar(1)) + N'|'",
    "+ ISNULL(CAST(ic.seed_value AS nvarchar(40)), N'') + N'|' + ISNULL(CAST(ic.increment_value AS nvarchar(40)), N'')",
    "FROM sys.columns c",
    "INNER JOIN sys.table_types tt ON tt.type_table_object_id = c.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = tt.schema_id",
    "LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id",
    "WHERE tt.is_user_defined = 1",
    "ORDER BY s.name, tt.name, c.column_id;",
  ].join(" ");
  const pkSql = [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'|' + o.name + N'|' + CAST(ic.key_ordinal AS nvarchar(10)) + N'|' + c.name + N'|' + CAST(ic.is_descending_key AS nvarchar(1)) + N'|' + CAST(i.type AS nvarchar(3))",
    "FROM sys.indexes i",
    "INNER JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id",
    "INNER JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id",
    "INNER JOIN sys.objects o ON o.object_id = i.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE i.is_primary_key = 1 AND o.type = 'U' AND ic.is_included_column = 0",
    "ORDER BY s.name, o.name, ic.key_ordinal;",
  ].join(" ");
  const typePkSql = [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'|' + tt.name + N'|' + CAST(ic.key_ordinal AS nvarchar(10)) + N'|' + c.name + N'|' + CAST(ic.is_descending_key AS nvarchar(1)) + N'|' + CAST(i.type AS nvarchar(3))",
    "FROM sys.indexes i",
    "INNER JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id",
    "INNER JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id",
    "INNER JOIN sys.table_types tt ON tt.type_table_object_id = i.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = tt.schema_id",
    "WHERE i.is_primary_key = 1 AND tt.is_user_defined = 1 AND ic.is_included_column = 0",
    "ORDER BY s.name, tt.name, ic.key_ordinal;",
  ].join(" ");
  const tables = new Map();
  const ensure = (schema, name) => {
    const key = tableKey(schema, name);
    if (!tables.has(key)) {
      tables.set(key, blankTable(schema, name));
    }
    return tables.get(key);
  };
  const columnLines = [
    ...(await runLocalSql(database, columnsSql, false)).split(/\r?\n/),
    ...(await runLocalSql(database, typeColumnsSql, false)).split(/\r?\n/),
  ];
  for (const line of columnLines) {
    const parts = line.trim().split("|");
    if (parts.length < 12 || /rows affected/i.test(line)) {
      continue;
    }
    const table = ensure(parts[0], parts[1]);
    table.columns.push({
      name: parts[3],
      type: parts[4],
      maxLength: Number(parts[5]),
      precision: Number(parts[6]),
      scale: Number(parts[7]),
      nullable: parts[8] === "1",
      identity: parts[9] === "1",
      seed: parts[10],
      increment: parts[11],
    });
  }
  const pkLines = [
    ...(await runLocalSql(database, pkSql, false)).split(/\r?\n/),
    ...(await runLocalSql(database, typePkSql, false)).split(/\r?\n/),
  ];
  for (const line of pkLines) {
    if (!line.trim() || /rows affected/i.test(line)) {
      continue;
    }
    takePrimaryKeyLine(tables, line);
  }
  for (const line of await catalogLines(database, defaultSql())) takeDefaultLine(tables, line);
  for (const line of await catalogLines(database, computedSql())) takeComputedLine(tables, line);
  for (const line of await catalogLines(database, foreignKeySql())) takeForeignKeyLine(tables, line);
  for (const line of await catalogLines(database, indexSql())) takeIndexLine(tables, line);
  for (const line of await catalogLines(database, checkSql())) takeCheckLine(tables, line);
  return tables;
}

function defaultSql() {
  return [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'~|~' + o.name + N'~|~' + c.name + N'~|~' +",
    "REPLACE(REPLACE(REPLACE(dc.definition, CHAR(13), N' '), CHAR(10), N' '), N'~|~', N' ')",
    "FROM sys.default_constraints dc",
    "INNER JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id",
    "INNER JOIN sys.objects o ON o.object_id = dc.parent_object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE o.is_ms_shipped = 0 AND o.type IN ('U','TT');",
  ].join(" ");
}

function computedSql() {
  return [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'~|~' + o.name + N'~|~' + c.name + N'~|~' + CAST(cc.is_persisted AS nvarchar(1)) + N'~|~' +",
    "REPLACE(REPLACE(REPLACE(cc.definition, CHAR(13), N' '), CHAR(10), N' '), N'~|~', N' ')",
    "FROM sys.computed_columns cc",
    "INNER JOIN sys.columns c ON c.object_id = cc.object_id AND c.column_id = cc.column_id",
    "INNER JOIN sys.objects o ON o.object_id = cc.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE o.is_ms_shipped = 0 AND o.type IN ('U','TT');",
  ].join(" ");
}

function foreignKeySql() {
  return [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'|' + o.name + N'|' + fk.name + N'|' + CAST(fkc.constraint_column_id AS nvarchar(10)) + N'|' + pc.name + N'|' + rs.name + N'|' + ro.name + N'|' + rc.name",
    "FROM sys.foreign_keys fk",
    "INNER JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id",
    "INNER JOIN sys.objects o ON o.object_id = fk.parent_object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "INNER JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id",
    "INNER JOIN sys.objects ro ON ro.object_id = fk.referenced_object_id",
    "INNER JOIN sys.schemas rs ON rs.schema_id = ro.schema_id",
    "INNER JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id",
    "WHERE o.type = 'U'",
    "ORDER BY s.name, o.name, fk.name, fkc.constraint_column_id;",
  ].join(" ");
}

function indexSql() {
  return [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'~|~' + o.name + N'~|~' + i.name + N'~|~'",
    "+ CAST(i.is_unique AS nvarchar(1)) + N'~|~' + CAST(i.is_unique_constraint AS nvarchar(1)) + N'~|~'",
    "+ CAST(i.type AS nvarchar(3)) + N'~|~'",
    "+ REPLACE(REPLACE(REPLACE(ISNULL(i.filter_definition, N''), CHAR(13), N' '), CHAR(10), N' '), N'~|~', N' ') + N'~|~'",
    "+ CAST(CASE WHEN ic.is_included_column = 1 THEN 0 ELSE ic.key_ordinal END AS nvarchar(10)) + N'~|~'",
    "+ CAST(ic.is_included_column AS nvarchar(1)) + N'~|~' + CAST(ic.is_descending_key AS nvarchar(1)) + N'~|~' + c.name",
    "FROM sys.indexes i",
    "INNER JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id",
    "INNER JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id",
    "INNER JOIN sys.objects o ON o.object_id = i.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE i.is_primary_key = 0 AND i.is_hypothetical = 0 AND i.type IN (1, 2)",
    "AND o.is_ms_shipped = 0 AND o.type IN ('U','TT')",
    "ORDER BY s.name, o.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id;",
  ].join(" ");
}

function checkSql() {
  return [
    "SET NOCOUNT ON;",
    "SELECT s.name + N'~|~' + o.name + N'~|~' +",
    "REPLACE(REPLACE(REPLACE(cc.definition, CHAR(13), N' '), CHAR(10), N' '), N'~|~', N' ')",
    "FROM sys.check_constraints cc",
    "INNER JOIN sys.objects o ON o.object_id = cc.parent_object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "WHERE o.is_ms_shipped = 0 AND o.type IN ('U','TT');",
  ].join(" ");
}

async function catalogLines(database, sql) {
  const text = await runLocalSql(database, sql, false);
  return String(text || "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/rows affected/i.test(line));
}

function objectKey(item) {
  return `${item.type}|${item.schema.toLowerCase()}|${item.name.toLowerCase()}`;
}

function quoteIdent(name) {
  if (!/^[\w@#$]+$/.test(name)) {
    throw new Error(t("Invalid object name"));
  }
  return `[${name.replace(/]/g, "]]")}]`;
}

function escapeLiteral(name) {
  return String(name).replace(/'/g, "''");
}

function runLocalSql(database, sql, wide, abortOnError) {
  const bins = ["docker", "/usr/local/bin/docker"];
  const containers = ["sqlserver", "localhost"];
  const argsFor = (bin, container) => [
    "exec",
    "-e",
    `MSSQL_QUERY=${sql}`,
    container,
    "bash",
    "-lc",
    [
      "SQLCMD=/opt/mssql-tools18/bin/sqlcmd",
      "if [ ! -x \"$SQLCMD\" ]; then SQLCMD=/opt/mssql-tools/bin/sqlcmd; fi",
      "if [ -z \"$MSSQL_SA_PASSWORD\" ] || [ ! -x \"$SQLCMD\" ]; then exit 2; fi",
      `"$SQLCMD" -C ${abortOnError ? "-b " : ""}-S localhost -U sa -P "$MSSQL_SA_PASSWORD" -d ${database} ${wide ? "-y 0 -w 65535" : "-h -1 -W"} -Q "$MSSQL_QUERY"`,
    ].join("; "),
  ];

  const attempt = (binIndex, containerIndex, lastDetail) => {
    if (binIndex >= bins.length) {
      return Promise.reject(lastDetail || t("Could not read the local database"));
    }
    if (containerIndex >= containers.length) {
      return attempt(binIndex + 1, 0, lastDetail);
    }
    return execFileText(bins[binIndex], argsFor(bins[binIndex], containers[containerIndex])).catch((error) =>
      attempt(binIndex, containerIndex + 1, error)
    );
  };
  return attempt(0, 0, null).catch((error) => {
    throw new Error(sqlFailureText(error));
  });
}

function sqlFailureText(error) {
  const stdout = String((error && error.stdout) || "");
  const stderr = String((error && error.stderr) || "");
  const lines = `${stderr}\n${stdout}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^Msg\s+\d+/i.test(lines[index]) && !/^Mensaje\s+\d+/i.test(lines[index])) continue;
    const parts = [lines[index]];
    for (let next = index + 1; next < lines.length; next += 1) {
      if (/^Msg\s+\d+/i.test(lines[next]) || /^Mensaje\s+\d+/i.test(lines[next])) break;
      if (!/rows affected/i.test(lines[next])) parts.push(lines[next]);
    }
    blocks.push(parts.join("\n"));
  }
  if (blocks.length) return blocks.join("\n\n").slice(0, 4000);
  const useful = lines.filter((line) => !/rows affected/i.test(line)).slice(0, 12);
  if (useful.length) return useful.join("\n").slice(0, 4000);
  return t("The engine rejected the script.");
}

function getCatalogTable(schema, name) {
  return catalogCache.tables.get(tableKey(schema, name)) || null;
}

function execFileText(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

function executeLocalSql(database, sql) {
  if (!/^[A-Za-z0-9_]+$/.test(database || "")) {
    return Promise.reject(new Error(t("Invalid database name")));
  }
  return runLocalSql(database, sql, true, true);
}

module.exports = { buildNameDiff, readObjectScript, executeLocalSql, getCatalogTable, sqlFailureText };
