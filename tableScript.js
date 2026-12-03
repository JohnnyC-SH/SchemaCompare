"use strict";

function tableKey(schema, name) {
  return `${String(schema).toLowerCase()}|${String(name).toLowerCase()}`;
}

function blankTable(schema, name) {
  return {
    schema,
    name,
    columns: [],
    pk: [],
    pkClustered: true,
    pkDescending: [],
    fks: [],
    indexes: [],
    checks: [],
  };
}

function ensureTable(tables, schema, name) {
  const key = tableKey(schema, name);
  if (!tables.has(key)) {
    tables.set(key, blankTable(schema, name));
  }
  return tables.get(key);
}

function addColumn(table, column) {
  table.columns.push({
    name: column.name,
    type: column.type,
    maxLength: column.maxLength,
    precision: column.precision,
    scale: column.scale,
    nullable: column.nullable,
    identity: column.identity,
    seed: column.seed,
    increment: column.increment,
    defaultDef: column.defaultDef || "",
    computed: column.computed || "",
    persisted: Boolean(column.persisted),
  });
}

function columnNamed(table, name) {
  return table && table.columns.find((column) => column.name.toLowerCase() === String(name).toLowerCase());
}

function takeDefaultLine(tables, line) {
  const parts = splitTilde(line);
  if (parts.length < 4) {
    return;
  }
  const column = columnNamed(ensureTable(tables, parts[0], parts[1]), parts[2]);
  if (column) {
    column.defaultDef = parts.slice(3).join("~|~").trim();
  }
}

function takeComputedLine(tables, line) {
  const parts = splitTilde(line);
  if (parts.length < 5) {
    return;
  }
  const column = columnNamed(ensureTable(tables, parts[0], parts[1]), parts[2]);
  if (!column) {
    return;
  }
  column.persisted = parts[3] === "1";
  column.computed = parts.slice(4).join("~|~").trim();
}

function takePrimaryKeyLine(tables, line) {
  const parts = String(line || "").trim().split("|");
  if (parts.length < 4) {
    return;
  }
  const table = ensureTable(tables, parts[0], parts[1]);
  table.pk.push(parts[3]);
  table.pkDescending.push(parts[4] === "1");
  if (parts[5]) {
    table.pkClustered = parts[5] === "1";
  }
}

function takeForeignKeyLine(tables, line) {
  const parts = String(line || "").trim().split("|");
  if (parts.length < 8) {
    return;
  }
  const table = ensureTable(tables, parts[0], parts[1]);
  let fk = table.fks.find((item) => item.name === parts[2]);
  if (!fk) {
    fk = { name: parts[2], columns: [], refSchema: parts[5], refTable: parts[6], refColumns: [] };
    table.fks.push(fk);
  }
  fk.columns.push(parts[4]);
  fk.refColumns.push(parts[7]);
}

function takeIndexLine(tables, line) {
  const parts = splitTilde(line);
  if (parts.length < 11) {
    return;
  }
  const table = ensureTable(tables, parts[0], parts[1]);
  let index = table.indexes.find((item) => item.name === parts[2]);
  if (!index) {
    index = {
      name: parts[2],
      unique: parts[3] === "1",
      uniqueConstraint: parts[4] === "1",
      clustered: parts[5] === "1",
      filter: parts[6] || "",
      columns: [],
      included: [],
    };
    table.indexes.push(index);
  }
  if (parts[8] === "1") {
    index.included.push(parts[10]);
    return;
  }
  index.columns.push({ name: parts[10], descending: parts[9] === "1" });
}

function takeCheckLine(tables, line) {
  const parts = splitTilde(line);
  if (parts.length < 3) {
    return;
  }
  ensureTable(tables, parts[0], parts[1]).checks.push(parts.slice(2).join("~|~").trim());
}

function scriptTableDefinition(table) {
  if (!table || !table.columns.length) {
    return "";
  }
  const lines = table.columns.map(columnLine);
  if (table.pk.length) {
    lines.push(`    PRIMARY KEY ${table.pkClustered === false ? "NONCLUSTERED" : "CLUSTERED"} (${keyList(table.pk, table.pkDescending)})`);
  }
  for (const index of table.indexes || []) {
    if (index.uniqueConstraint) {
      lines.push(`    UNIQUE ${index.clustered ? "CLUSTERED" : "NONCLUSTERED"} (${keyList(index.columns.map((column) => column.name), index.columns.map((column) => column.descending))})`);
    }
  }
  for (const fk of table.fks || []) {
    lines.push(`    FOREIGN KEY (${quoteList(fk.columns)}) REFERENCES ${quoteName(fk.refSchema)}.${quoteName(fk.refTable)} (${quoteList(fk.refColumns)})`);
  }
  for (const check of table.checks || []) {
    lines.push(`    CHECK ${check}`);
  }
  let sql = `CREATE TABLE ${quoteName(table.schema)}.${quoteName(table.name)} (\n${lines.join(",\n")}\n);`;
  for (const index of table.indexes || []) {
    if (index.uniqueConstraint || !index.columns.length) {
      continue;
    }
    const kind = `${index.unique ? "UNIQUE " : ""}${index.clustered ? "CLUSTERED" : "NONCLUSTERED"}`;
    let statement = `CREATE ${kind} INDEX ${quoteName(index.name)} ON ${quoteName(table.schema)}.${quoteName(table.name)} (${keyList(index.columns.map((column) => column.name), index.columns.map((column) => column.descending))})`;
    if (index.included.length) {
      statement += ` INCLUDE (${quoteList(index.included)})`;
    }
    if (index.filter) {
      statement += ` WHERE ${index.filter}`;
    }
    sql += `\nGO\n${statement};`;
  }
  return sql;
}

function scriptTableTypeDefinition(table) {
  if (!table || !table.columns.length) {
    return "";
  }
  const lines = table.columns.map(columnLine);
  if (table.pk.length) {
    lines.push(`    PRIMARY KEY ${table.pkClustered === false ? "NONCLUSTERED" : "CLUSTERED"} (${keyList(table.pk, table.pkDescending)})`);
  }
  for (const index of table.indexes || []) {
    if (index.uniqueConstraint) {
      lines.push(`    UNIQUE ${index.clustered ? "CLUSTERED" : "NONCLUSTERED"} (${keyList(index.columns.map((column) => column.name), index.columns.map((column) => column.descending))})`);
    }
  }
  for (const check of table.checks || []) {
    lines.push(`    CHECK ${check}`);
  }
  return `CREATE TYPE ${quoteName(table.schema)}.${quoteName(table.name)} AS TABLE (\n${lines.join(",\n")}\n);`;
}

function columnLine(column) {
  if (column.computed) {
    return `    ${quoteName(column.name)} AS ${column.computed}${column.persisted ? " PERSISTED" : ""}`;
  }
  const type = formatType(column);
  let line = `    ${quoteName(column.name)} ${type}`;
  if (column.identity) {
    line += ` IDENTITY (${identityNumber(column.seed)}, ${identityNumber(column.increment)})`;
  }
  if (column.defaultDef) {
    line += ` DEFAULT ${column.defaultDef}`;
  }
  line += column.nullable ? " NULL" : " NOT NULL";
  return line;
}

function formatType(column) {
  const type = String(column.type || "").toLowerCase();
  const args = normalizeTypeArgs(type, typeArg(column));
  const name = type.toUpperCase();
  if (!args) {
    return name;
  }
  return `${name} (${args.split(",").join(", ")})`;
}

function normalizeTypeArgs(type, args) {
  if (["datetime2", "datetimeoffset", "time"].includes(type) && (args === "" || args === "7")) {
    return "";
  }
  if (type === "float" && (args === "" || args === "53")) {
    return "";
  }
  return args;
}

function typeArg(column) {
  const type = String(column.type || "").toLowerCase();
  const length = Number(column.maxLength);
  if (["varchar", "char", "varbinary", "binary"].includes(type)) {
    return length < 0 ? "MAX" : String(length);
  }
  if (["nvarchar", "nchar"].includes(type)) {
    return length < 0 ? "MAX" : String(Math.floor(length / 2));
  }
  if (["decimal", "numeric"].includes(type)) {
    return `${Number(column.precision)},${Number(column.scale)}`;
  }
  if (["datetime2", "datetimeoffset", "time"].includes(type)) {
    return String(Number(column.scale));
  }
  return "";
}

function identityNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : String(value);
}

function keyList(names, descending) {
  return names.map((name, index) => `${quoteName(name)} ${descending && descending[index] ? "DESC" : "ASC"}`).join(", ");
}

function quoteList(names) {
  return names.map(quoteName).join(", ");
}

function quoteName(name) {
  return `[${String(name).replace(/]/g, "]]")}]`;
}

function splitTilde(line) {
  return String(line || "").trim().split("~|~");
}

module.exports = {
  tableKey,
  blankTable,
  ensureTable,
  addColumn,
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
};
