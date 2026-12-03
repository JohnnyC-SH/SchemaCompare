"use strict";

const assert = require("assert");
const Module = require("module");
const test = require("node:test");

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") {
    return {
      l10n: { t: (message, ...args) => String(message).replace(/\{(\d+)\}/g, (_, index) => args[index]) },
      window: {},
      workspace: {},
      env: { language: "en" },
      Uri: { file() { return {}; } },
      Range: function () {},
      WorkspaceEdit: function () {},
    };
  }
  return originalRequire.apply(this, arguments);
};

const { alterTablePlan } = require("./tableAlter");
const { orderDatabaseRows } = require("./projectApply");
const { sqlFailureText } = require("./compareEngine");

test("a column type change alters the column and keeps the table", () => {
  const plan = alterTablePlan(
    [
      "CREATE TABLE [SNCOM].[Operaciones_17_Salidas_Sucursales] (",
      "    [nCantidad] INT NULL,",
      "    [dPrecio] DECIMAL (18, 4) NULL",
      ");",
    ].join("\n"),
    {
      schema: "SNCOM",
      name: "Operaciones_17_Salidas_Sucursales",
      columns: [
        { name: "nCantidad", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: true, identity: false, defaultDef: "" },
        { name: "dPrecio", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: true, identity: false, defaultDef: "((0))" },
      ],
      pk: [],
    }
  );

  const sql = plan.statements.join("\n");
  assert.match(sql, /ALTER TABLE \[SNCOM\]\.\[Operaciones_17_Salidas_Sucursales\] ALTER COLUMN \[dPrecio\] DECIMAL \(18, 4\) NULL/);
  assert.match(sql, /sys\.default_constraints/);
  assert.doesNotMatch(sql, /DROP TABLE/i);
  assert.equal(plan.statements.some((statement) => /ALTER COLUMN \[nCantidad\]/.test(statement)), false);
});

test("a new column is added to the existing table", () => {
  const plan = alterTablePlan(
    "CREATE TABLE [SNCOM].[T] (\n    [nId] INT NOT NULL,\n    [dNuevo] DECIMAL (12, 2) NULL\n);",
    {
      schema: "SNCOM",
      name: "T",
      columns: [
        { name: "nId", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: false, identity: false, defaultDef: "" },
      ],
      pk: ["nId"],
    }
  );
  assert.match(plan.statements.join("\n"), /ALTER TABLE \[SNCOM\]\.\[T\] ADD \[dNuevo\] DECIMAL \(12, 2\) NULL/);
  assert.doesNotMatch(plan.statements.join("\n"), /DROP TABLE/i);
});

test("tables are applied before functions and procedures", () => {
  const ordered = orderDatabaseRows([
    { type: "Procedure", action: "change", name: "SP_Uno" },
    { type: "Function", action: "change", name: "FN_Uno" },
    { type: "Table", action: "change", name: "Operaciones_17" },
    { type: "Table", action: "add", name: "Operaciones_39" },
  ]);
  assert.deepEqual(ordered.map((row) => row.name), ["Operaciones_39", "Operaciones_17", "FN_Uno", "SP_Uno"]);
});

test("the engine message stays readable", () => {
  const text = sqlFailureText({
    stdout: "",
    stderr: [
      "Msg 5074, Level 16, State 1, Server x, Line 2",
      "The object 'DF_precio' is dependent on column 'dPrecio'.",
      "Msg 4922, Level 16, State 9, Server x, Line 2",
      "ALTER TABLE ALTER COLUMN dPrecio failed because one or more objects access this column.",
    ].join("\n"),
  });
  assert.match(text, /Msg 5074/);
  assert.match(text, /dependent on column 'dPrecio'/);
  assert.match(text, /Msg 4922/);
  assert.match(text, /ALTER TABLE ALTER COLUMN dPrecio failed/);
});
