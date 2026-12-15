"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const test = require("node:test");

const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") {
    return {
      l10n: { t: (message) => message },
      window: {},
      workspace: {
        textDocuments: [],
        async applyEdit() {
          return true;
        },
      },
      Uri: { file(value) { return { fsPath: value }; } },
      Range: function Range(start, end) {
        this.start = start;
        this.end = end;
      },
      WorkspaceEdit: function WorkspaceEdit() {
        this.ops = [];
        this.replace = (uri, range, text) => {
          this.ops.push({ uri, range, text });
        };
      },
    };
  }
  return originalRequire.apply(this, arguments);
};

const { writeProjectFile, updateSqlProjText } = require("./projectApply");

test("writeProjectFile updates an existing file on disk", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsc-apply-"));
  const file = path.join(dir, "dbo", "Stored Procedures", "sp_Test.sql");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "CREATE PROCEDURE dbo.sp_Test AS SELECT 1;\n", "utf8");

  await writeProjectFile(file, "CREATE OR ALTER PROCEDURE dbo.sp_Test AS SELECT 2;\n");
  const onDisk = fs.readFileSync(file, "utf8");
  assert.equal(onDisk, "CREATE OR ALTER PROCEDURE dbo.sp_Test AS SELECT 2;\n");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("writeProjectFile creates a new file on disk", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsc-apply-"));
  const file = path.join(dir, "dbo", "Stored Procedures", "sp_New.sql");

  await writeProjectFile(file, "CREATE PROCEDURE dbo.sp_New AS SELECT 1;\n");
  assert.ok(fs.existsSync(file));
  assert.match(fs.readFileSync(file, "utf8"), /sp_New/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("updateSqlProjText adds build includes", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<Project>
</Project>
`;
  const next = updateSqlProjText(xml, ["dbo\\Stored Procedures\\sp_A.sql"], []);
  assert.match(next, /Build Include="dbo\\Stored Procedures\\sp_A.sql"/);
});