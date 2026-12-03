"use strict";

const assert = require("assert");
const Module = require("module");
const test = require("node:test");
const { scriptTableDefinition, ensureTable, addColumn, takeDefaultLine, takePrimaryKeyLine, takeForeignKeyLine, takeIndexLine, takeCheckLine, takeComputedLine } = require("./tableScript");

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") {
    return {
      l10n: { t: (message, ...args) => String(message).replace(/\{(\d+)\}/g, (_, index) => args[index]) },
      window: {},
      workspace: {},
      Uri: { file() { return {}; } },
      Range: function () {},
      WorkspaceEdit: function () {},
    };
  }
  return originalRequire.apply(this, arguments);
};

test("table script keeps defaults, primary key, foreign keys and indexes", () => {
  const sql = scriptTableDefinition({
    schema: "SNINVENTARIOS",
    name: "Operaciones_39_Inventario_Anual_Conteos_Detalle_Materia_Prima",
    columns: [
      { name: "nId", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: false, identity: true, seed: "1", increment: "1", defaultDef: "" },
      { name: "nIdEstatus01", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: true, identity: false, seed: "", increment: "", defaultDef: "((1))" },
      { name: "dFechaAlta", type: "datetime", maxLength: 8, precision: 23, scale: 3, nullable: true, identity: false, seed: "", increment: "", defaultDef: "(getdate())" },
      { name: "sNiu", type: "varchar", maxLength: 100, precision: 0, scale: 0, nullable: false, identity: false, seed: "", increment: "", defaultDef: "" },
      { name: "nExistencia", type: "decimal", maxLength: 9, precision: 18, scale: 4, nullable: true, identity: false, seed: "", increment: "", defaultDef: "" },
    ],
    pk: ["nId"],
    pkClustered: true,
    pkDescending: [false],
    fks: [
      { columns: ["nIdEstatus01"], refSchema: "ANCLO", refTable: "Catalogo_01_Estatus", refColumns: ["nIdEstatus01"] },
    ],
    indexes: [
      { name: "IX_Niu", unique: false, clustered: false, columns: [{ name: "sNiu", descending: false }], included: ["nExistencia"], filter: "" },
    ],
    checks: [],
  });

  assert.match(sql, /\[nId\] INT IDENTITY \(1, 1\) NOT NULL/);
  assert.match(sql, /\[nIdEstatus01\] INT DEFAULT \(\(1\)\) NULL/);
  assert.match(sql, /\[dFechaAlta\] DATETIME DEFAULT \(getdate\(\)\) NULL/);
  assert.match(sql, /\[sNiu\] VARCHAR \(100\) NOT NULL/);
  assert.match(sql, /\[nExistencia\] DECIMAL \(18, 4\) NULL/);
  assert.match(sql, /PRIMARY KEY CLUSTERED \(\[nId\] ASC\)/);
  assert.match(sql, /FOREIGN KEY \(\[nIdEstatus01\]\) REFERENCES \[ANCLO\]\.\[Catalogo_01_Estatus\] \(\[nIdEstatus01\]\)/);
  assert.match(sql, /\);\nGO\nCREATE NONCLUSTERED INDEX \[IX_Niu\] ON \[SNINVENTARIOS\]\.\[Operaciones_39_Inventario_Anual_Conteos_Detalle_Materia_Prima\] \(\[sNiu\] ASC\)\s+INCLUDE \(\[nExistencia\]\);/);
});

test("catalog lines become a table script with checks, computed columns and unique keys", () => {
  const tables = new Map();
  const table = ensureTable(tables, "SNINVENTARIOS", "Operaciones_26");
  addColumn(table, { name: "nId", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: false, identity: true, seed: "1", increment: "1" });
  addColumn(table, { name: "nTotal", type: "int", maxLength: 4, precision: 10, scale: 0, nullable: true, identity: false, seed: "", increment: "" });
  addColumn(table, { name: "sClave", type: "varchar", maxLength: 20, precision: 0, scale: 0, nullable: false, identity: false, seed: "", increment: "" });
  takeComputedLine(tables, "SNINVENTARIOS~|~Operaciones_26~|~nTotal~|~1~|~([nId])");
  takeDefaultLine(tables, "SNINVENTARIOS~|~Operaciones_26~|~sClave~|~('')");
  takePrimaryKeyLine(tables, "SNINVENTARIOS|Operaciones_26|1|nId|1|2");
  takeForeignKeyLine(tables, "SNINVENTARIOS|Operaciones_26|FK_Clave|1|sClave|SNPROD|Operaciones_01|sClave");
  takeIndexLine(tables, "SNINVENTARIOS~|~Operaciones_26~|~UQ_Clave~|~1~|~1~|~2~|~~|~1~|~0~|~0~|~sClave");
  takeIndexLine(tables, "SNINVENTARIOS~|~Operaciones_26~|~IX_Filtro~|~0~|~0~|~2~|~([nId]>(0))~|~1~|~0~|~0~|~nId");
  takeCheckLine(tables, "SNINVENTARIOS~|~Operaciones_26~|~([nId]>(0))");

  const sql = scriptTableDefinition(table);
  assert.match(sql, /\[nTotal\] AS \(\[nId\]\) PERSISTED/);
  assert.match(sql, /\[sClave\] VARCHAR \(20\) DEFAULT \(''\) NOT NULL/);
  assert.match(sql, /PRIMARY KEY NONCLUSTERED \(\[nId\] DESC\)/);
  assert.match(sql, /UNIQUE NONCLUSTERED \(\[sClave\] ASC\)/);
  assert.match(sql, /FOREIGN KEY \(\[sClave\]\) REFERENCES \[SNPROD\]\.\[Operaciones_01\] \(\[sClave\]\)/);
  assert.match(sql, /CHECK \(\[nId\]>\(0\)\)/);
  assert.match(sql, /\);\nGO\nCREATE NONCLUSTERED INDEX \[IX_Filtro\] ON \[SNINVENTARIOS\]\.\[Operaciones_26\] \(\[nId\] ASC\)\s+WHERE \(\[nId\]>\(0\)\);/);
  assert.doesNotMatch(sql, /CREATE UNIQUE/);
});

test("apply to the project writes tables", () => {
  const { splitProjectRows } = require("./projectApply");
  const rows = splitProjectRows([
    { type: "Procedure", name: "SP_Uno" },
    { type: "Table", name: "Operaciones_39" },
  ]);
  assert.deepEqual(rows.map((row) => row.type), ["Procedure", "Table"]);
});
