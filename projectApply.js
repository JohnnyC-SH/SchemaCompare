"use strict";

const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const { t } = require("./l10n");
const { executeLocalSql, readObjectScript, getCatalogTable } = require("./compareEngine");
const { alterTablePlan } = require("./tableAlter");

const TYPE_DIR = {
  Procedure: "Stored Procedures",
  Function: "Functions",
  View: "Views",
  Trigger: "Triggers",
  TableType: "User Defined Types",
  Table: "Tables",
};

function splitProjectRows(rows) {
  const selected = Array.isArray(rows) ? rows : [];
  return selected.filter((row) => TYPE_DIR[row.type]);
}

function typeName(type) {
  return t({
    Table: "Table",
    TableType: "Table type",
    Procedure: "Procedure",
    Function: "Function",
    View: "View",
    Trigger: "Trigger",
  }[type] || type);
}

function actionName(action) {
  return t({ add: "Add", change: "Change", delete: "Delete" }[action] || action);
}

async function applySelectionToProject(source, target, rows) {
  if (!source || source.kind !== "database" || !target || target.kind !== "project") {
    throw new Error(t("Apply only writes to the project when the source is the database"));
  }
  const projectFile = target.value;
  const root = path.dirname(projectFile);
  if (!fs.existsSync(projectFile)) {
    throw new Error(t("Could not find the project"));
  }
  const workable = splitProjectRows(rows);
  if (!workable.length) {
    return {
      written: 0,
      removed: 0,
      skippedTables: 0,
      empty: true,
    };
  }
  const choice = await vscode.window.showWarningMessage(
    t("Write {0} checked objects from the database into the project.", workable.length),
    { modal: true },
    t("Apply")
  );
  if (choice !== t("Apply")) {
    return { cancelled: true, written: 0, removed: 0, skippedTables: 0 };
  }

  const added = [];
  const removed = [];
  let written = 0;
  for (const row of workable) {
    if (!safePart(row.schema) || !safePart(row.name)) {
      continue;
    }
    if (row.action === "delete") {
      const file = row.targetFile;
      if (!file || !isInside(root, file)) {
        continue;
      }
      await deleteProjectFile(file);
      removed.push(includePath(root, file));
      continue;
    }
    const script = await readObjectScript(row, source.value);
    const text = String(script.sourceText || "").replace(/\s+$/, "") + "\n";
    if (!script.sourceText || !script.sourceText.trim()) {
      continue;
    }
    const file = row.action === "add" ? newFilePath(root, row) : row.targetFile;
    if (!file || !isInside(root, file)) {
      continue;
    }
    await writeProjectFile(file, text);
    if (row.action === "add") {
      added.push(includePath(root, file));
    }
    written += 1;
  }
  if (added.length || removed.length) {
    const current = fs.readFileSync(projectFile, "utf8");
    await writeProjectFile(projectFile, updateSqlProjText(current, added, removed));
  }
  return { written, removed: removed.length, skippedTables: 0, cancelled: false };
}

async function applySelectionToDatabase(source, target, rows, onProgress) {
  if (!source || source.kind !== "project" || !target || target.kind !== "database") {
    throw new Error(t("To change the database, the source must be the project and the target the database"));
  }
  const database = target.value;
  const selected = Array.isArray(rows) ? rows : [];
  const workable = selected.filter((row) => (TYPE_DIR[row.type] || row.type === "Table") && safePart(row.schema) && safePart(row.name));
  if (!workable.length) {
    return { applied: 0, skippedTables: 0, empty: true, failures: [] };
  }
  const shown = workable.slice(0, 8).map((row) => `${typeName(row.type)} ${row.sourceName || row.targetName} (${actionName(row.action)})`);
  const more = workable.length > shown.length ? "\n" + t("… and {0} more.", workable.length - shown.length) : "";
  const destructive = workable.filter((row) => row.type === "Table" && row.action === "delete");
  const alters = workable.filter((row) => row.type === "Table" && row.action === "change");
  const typeChanges = workable.filter((row) => row.type === "TableType" && (row.action === "delete" || row.action === "change"));
  const dataNote = destructive.length
    ? "\n" + t("{0} tables are dropped. Their data is lost.", destructive.length)
    : "";
  const alterNote = alters.length
    ? "\n" + t("{0} tables are altered in place. A column type change keeps the data.", alters.length)
    : "";
  const typeNote = typeChanges.length
    ? "\n" + t("{0} table types are dropped or recreated.", typeChanges.length)
    : "";
  const choice = await vscode.window.showWarningMessage(
    t("Apply {0} objects to database {1}. Only the checked ones. The database will change.", workable.length, database) + dataNote + alterNote + typeNote + "\n" + shown.join("\n") + more,
    { modal: true },
    t("Apply")
  );
  if (choice !== t("Apply")) {
    return { cancelled: true, applied: 0, skippedTables: 0, failures: [] };
  }
  const ordered = orderDatabaseRows(workable);
  let pending = ordered;
  const failures = [];
  let applied = 0;
  for (let pass = 0; pass < 2 && pending.length; pass += 1) {
    const again = [];
    for (let index = 0; index < pending.length; index += 1) {
      const row = pending[index];
      const name = row.sourceName || row.targetName;
      if (onProgress) onProgress(index + 1, pending.length, name);
      try {
        await applyDatabaseRow(row, database);
        applied += 1;
      } catch (error) {
        again.push({ row, id: row.id, name, reason: error.message || t("The engine rejected the script.") });
      }
    }
    if (pass === 0) {
      failures.push(...again.filter((item) => item.row.type === "Table" || item.row.type === "TableType"));
      pending = again.filter((item) => item.row.type !== "Table" && item.row.type !== "TableType").map((item) => item.row);
      continue;
    }
    failures.push(...again);
  }
  return { applied, skippedTables: 0, failures, cancelled: false, empty: false };
}

function orderDatabaseRows(rows) {
  return rows.slice().sort((a, b) => databaseRank(a) - databaseRank(b) || String(a.name || "").localeCompare(String(b.name || "")));
}

function databaseRank(row) {
  if (row.action === "delete" && row.type !== "Table" && row.type !== "TableType") return 0;
  if (row.action === "delete" && row.type === "TableType") return 1;
  if (row.action === "delete" && row.type === "Table") return 2;
  if (row.type === "TableType") return 3;
  if (row.type === "Table" && row.action === "add") return 4;
  if (row.type === "Table") return 5;
  if (row.type === "Function") return 6;
  if (row.type === "View") return 7;
  if (row.type === "Procedure") return 8;
  return 9;
}

async function applyDatabaseRow(row, database) {
  if (row.type === "Table" && row.action === "change") {
    await applyTableChange(row, database);
    return;
  }
  await executeLocalSql(database, await statementFor(row, database));
}

async function applyTableChange(row, database) {
  const file = await projectScript(row, database);
  const catalog = getCatalogTable(row.schema, row.name);
  if (!catalog) {
    throw new Error(t("Compare again before altering {0}.", row.sourceName || row.name));
  }
  const plan = alterTablePlan(file, catalog);
  const problems = [];
  for (const statement of plan.statements) {
    try {
      await executeLocalSql(database, statement);
    } catch (error) {
      problems.push(error.message || t("The engine rejected the script."));
    }
  }
  if (plan.notes.length) problems.push(...plan.notes.map((note) => t(note.key, ...note.args)));
  if (!plan.statements.length && !problems.length) {
    throw new Error(t("Could not build an alter for {0}.", row.sourceName || row.name));
  }
  if (problems.length) throw new Error(problems.join("\n\n"));
}

async function statementFor(row, database) {
  if (row.type !== "Table" && row.type !== "TableType") {
    return row.action === "delete" ? dropStatement(row) : toCreateOrAlter(await projectScript(row, database));
  }
  if (row.action === "delete") {
    return dropStatement(row);
  }
  const script = await projectScript(row, database);
  if (row.action !== "change") {
    return script;
  }
  throw new Error(t("Could not build an alter for {0}.", row.sourceName || row.name));
}

async function projectScript(row, database) {
  const script = await readObjectScript(row, database);
  const text = String(script.sourceText || "").trim();
  if (!text) {
    throw new Error("el proyecto no tiene script");
  }
  return text;
}

function toCreateOrAlter(sql) {
  return String(sql).replace(
    /\bcreate\s+(?:or\s+alter\s+)?(proc|procedure|function|view|trigger)\b/i,
    "CREATE OR ALTER $1"
  );
}

function dropStatement(row) {
  if (row.type === "TableType") {
    return `DROP TYPE IF EXISTS ${quoteIdent(row.schema)}.${quoteIdent(row.name)};`;
  }
  const kind = { Procedure: "PROCEDURE", Function: "FUNCTION", View: "VIEW", Trigger: "TRIGGER", Table: "TABLE" }[row.type];
  return `DROP ${kind} IF EXISTS ${quoteIdent(row.schema)}.${quoteIdent(row.name)};`;
}

function quoteIdent(name) {
  if (!/^[\w@#$]+$/.test(name)) {
    throw new Error(t("Invalid object name"));
  }
  return `[${name.replace(/]/g, "]]")}]`;
}

function updateSqlProjText(text, addIncludes, removeIncludes) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  let next = String(text || "");
  for (const include of removeIncludes) {
    const pattern = new RegExp(
      `^[ \\t]*<Build Include="${escapeRegExp(include)}"\\s*/>[ \\t]*\\r?\\n`,
      "gim"
    );
    next = next.replace(pattern, "");
  }
  const missing = addIncludes.filter((include) => !includesBuild(next, include));
  if (!missing.length) {
    return next;
  }
  const block = [
    "  <ItemGroup>",
    ...missing.map((include) => `    <Build Include="${include}" />`),
    "  </ItemGroup>",
  ].join(newline);
  if (/<\/Project>\s*$/i.test(next)) {
    return next.replace(/<\/Project>\s*$/i, `${block}${newline}</Project>${newline}`);
  }
  return `${next}${newline}${block}${newline}`;
}

function includesBuild(text, include) {
  return text.toLowerCase().includes(`include="${include.toLowerCase()}"`);
}

function newFilePath(root, row) {
  return path.join(root, row.schema, TYPE_DIR[row.type], `${row.name}.sql`);
}

function includePath(root, file) {
  return path.relative(root, file).split(path.sep).join("\\");
}

function isInside(root, file) {
  const base = path.resolve(root) + path.sep;
  const target = path.resolve(file);
  return target.startsWith(base);
}

function safePart(value) {
  return typeof value === "string" && value.length > 0 && !/[\\/]/.test(value) && value !== "." && value !== "..";
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function writeProjectFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = String(text);
  const uri = vscode.Uri.file(file);
  if (fs.existsSync(file)) {
    const onDisk = fs.readFileSync(file, "utf8");
    if (onDisk.replace(/\r\n/g, "\n") === normalized.replace(/\r\n/g, "\n")) {
      return;
    }
    fs.writeFileSync(file, normalized, "utf8");
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file);
    if (open) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        uri,
        new vscode.Range(open.positionAt(0), open.positionAt(open.getText().length)),
        normalized
      );
      await vscode.workspace.applyEdit(edit);
    }
    return;
  }
  fs.writeFileSync(file, normalized, "utf8");
}

async function deleteProjectFile(file) {
  const uri = vscode.Uri.file(file);
  const edit = new vscode.WorkspaceEdit();
  edit.deleteFile(uri, { ignoreIfNotExists: true });
  await vscode.workspace.applyEdit(edit);
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
}

module.exports = {
  applySelectionToProject,
  applySelectionToDatabase,
  updateSqlProjText,
  toCreateOrAlter,
  splitProjectRows,
  orderDatabaseRows,
  writeProjectFile,
};
