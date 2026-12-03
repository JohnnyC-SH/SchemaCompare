"use strict";

const { normalizeTypeArgs, typeArg } = require("./tableScript");

const SQL_TYPES = new Set([
  "bigint", "binary", "bit", "char", "date", "datetime", "datetime2", "datetimeoffset",
  "decimal", "float", "geography", "geometry", "hierarchyid", "image", "int", "money",
  "nchar", "ntext", "numeric", "nvarchar", "real", "rowversion", "smalldatetime",
  "smallint", "smallmoney", "sql_variant", "text", "time", "timestamp", "tinyint",
  "uniqueidentifier", "varbinary", "varchar", "xml",
]);

function alterTablePlan(fileText, table) {
  const wanted = columnsFromScript(fileText);
  const currentByName = new Map((table.columns || []).map((column) => [column.name.toLowerCase(), column]));
  const statements = [];
  const notes = [];
  for (const column of wanted) {
    const current = currentByName.get(column.name.toLowerCase());
    if (!current) {
      statements.push(addColumnSql(table, column));
      continue;
    }
    if (Boolean(column.identity) !== Boolean(current.identity)) {
      notes.push({ key: "IDENTITY of [{0}] cannot be changed without recreating the table.", args: [column.name] });
      continue;
    }
    if (!sameShape(column, current)) {
      statements.push(alterColumnSql(table, column, current));
    }
  }
  const wantedNames = new Set(wanted.map((column) => column.name.toLowerCase()));
  for (const column of table.columns || []) {
    if (!wantedNames.has(column.name.toLowerCase())) {
      notes.push({ key: "[{0}] is still in the database and is not in the project. It was not dropped.", args: [column.name] });
    }
  }
  const fileKey = primaryKeyNames(fileText);
  const dbKey = (table.pk || []).map((name) => name.toLowerCase()).join(",");
  if (fileKey != null && fileKey !== dbKey) {
    notes.push({ key: "The primary key does not match. The table was not recreated.", args: [] });
  }
  return { statements, notes };
}

function columnsFromScript(text) {
  const columns = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const parsed = parseColumn(line);
    if (!parsed) continue;
    const identity = line.match(/\bidentity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/i);
    const fallback = line.match(/\bdefault\b\s*(\((?:[^()]|\([^()]*\))*\))/i);
    columns.push({
      name: parsed.name,
      type: parsed.type,
      args: parsed.args,
      nullable: /\bnot\s+null\b/i.test(line) ? false : /\bnull\b/i.test(line) ? true : false,
      identity: Boolean(identity),
      seed: identity ? identity[1] : "",
      increment: identity ? identity[2] : "",
      defaultDef: fallback ? fallback[1] : "",
    });
  }
  return columns;
}

function parseColumn(line) {
  const bracketed = line.match(/^\s*\[([^\]]+)\]\s+([A-Za-z][A-Za-z0-9_]*)\s*(?:\(\s*([^)]*?)\s*\))?/);
  if (bracketed) {
    const type = bracketed[2].toLowerCase();
    if (["constraint", "primary", "unique", "foreign", "index", "key", "on", "with"].includes(type)) return null;
    return { name: bracketed[1], type, args: bracketed[3] || "" };
  }
  const plain = line.match(/^\s*([A-Za-z_][\w]*)\s+([A-Za-z][A-Za-z0-9_]*)\s*(?:\(\s*([^)]*?)\s*\))?/);
  if (!plain || !SQL_TYPES.has(plain[2].toLowerCase())) return null;
  return { name: plain[1], type: plain[2].toLowerCase(), args: plain[3] || "" };
}

function sameShape(fileColumn, dbColumn) {
  return typeSql(fileColumn.type, fileColumn.args) === dbTypeSql(dbColumn) && fileColumn.nullable === Boolean(dbColumn.nullable);
}

function addColumnSql(table, column) {
  let line = `ALTER TABLE ${qualified(table)} ADD ${quoteName(column.name)} ${typeSql(column.type, column.args)}`;
  if (column.identity) line += ` IDENTITY (${Number(column.seed)}, ${Number(column.increment)})`;
  if (column.defaultDef) line += ` DEFAULT ${column.defaultDef}`;
  line += column.nullable ? " NULL;" : " NOT NULL;";
  return line;
}

function alterColumnSql(table, column, current) {
  const parts = [];
  if (current && current.defaultDef) {
    parts.push(dropDefaultSql(table, column.name));
  }
  parts.push(`ALTER TABLE ${qualified(table)} ALTER COLUMN ${quoteName(column.name)} ${typeSql(column.type, column.args)}${column.nullable ? " NULL" : " NOT NULL"};`);
  if (column.defaultDef) {
    parts.push(`ALTER TABLE ${qualified(table)} ADD DEFAULT ${column.defaultDef} FOR ${quoteName(column.name)};`);
  }
  return parts.join("\n");
}

function dropDefaultSql(table, columnName) {
  return [
    "DECLARE @constraint sysname;",
    "SELECT @constraint = dc.name",
    "FROM sys.default_constraints dc",
    "INNER JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id",
    "INNER JOIN sys.objects o ON o.object_id = c.object_id",
    "INNER JOIN sys.schemas s ON s.schema_id = o.schema_id",
    `WHERE s.name = ${sqlString(table.schema)} AND o.name = ${sqlString(table.name)} AND c.name = ${sqlString(columnName)};`,
    "IF @constraint IS NOT NULL",
    `  EXEC(N'ALTER TABLE ${qualified(table)} DROP CONSTRAINT [' + REPLACE(@constraint, N']', N']]') + N']');`,
  ].join("\n");
}

function typeSql(type, args) {
  const clean = normalizeTypeArgs(String(type || "").toLowerCase(), String(args || "").replace(/\s+/g, "").toLowerCase());
  const name = String(type || "").toUpperCase();
  if (!clean) return name;
  return `${name} (${clean.split(",").join(", ")})`;
}

function dbTypeSql(column) {
  const type = String(column.type || "").toLowerCase();
  const args = normalizeTypeArgs(type, typeArg(column));
  if (!args) return type.toUpperCase();
  return `${type.toUpperCase()} (${args.split(",").join(", ")})`;
}

function primaryKeyNames(text) {
  const match = String(text || "").match(/\bprimary\s+key\b[^(\n]*\(([^)]*)\)/i);
  if (!match) return null;
  const names = [];
  for (const part of match[1].split(",")) {
    const name = part.match(/\[([^\]]+)\]/) || part.match(/([A-Za-z_][\w]*)/);
    if (name) names.push(name[1].toLowerCase());
  }
  return names.join(",");
}

function qualified(table) {
  return `${quoteName(table.schema)}.${quoteName(table.name)}`;
}

function quoteName(name) {
  return `[${String(name).replace(/]/g, "]]")}]`;
}

function sqlString(value) {
  return `N'${String(value).replace(/'/g, "''")}'`;
}

module.exports = { alterTablePlan };
