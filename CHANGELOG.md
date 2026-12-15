# Changelog

## 0.0.6

- Publish runs the SSDT post-deployment script after the schema deploy (`PostDeploy` in the `.sqlproj`, or `Script.PostDeployment.sql` next to the project).
- Apply from the database to the project writes existing files straight to disk, including stored procedures.
- Apply tooltips and the database-to-project prompt spell out base versus project.
- Al publicar se ejecuta el script de post-despliegue SSDT después del despliegue del esquema (`PostDeploy` en el `.sqlproj`, o `Script.PostDeployment.sql` junto al proyecto).
- Aplicar de la base al proyecto escribe en disco los archivos que ya existen, incluidos los procedimientos.
- Las ayudas de Aplicar y el aviso base→proyecto dejan claro el sentido.

## 0.0.5

- Applying a table change alters columns in place, including a data type change, and keeps the rows.
- Failures are listed in full in the Johnny Schema Compare output, and the grid keeps only the objects that failed.
- Tables are applied before functions and procedures. Procedures that fail are tried once more after the tables.
- A table written to the project puts `GO` before each `CREATE INDEX`, so the SQL project build accepts the file.
- A successful publish closes the dialog and shows the result in the center.
- Un cambio de tabla ahora altera la columna, también si cambia el tipo, y conserva los datos.
- Los rechazos quedan completos en la salida de Johnny Schema Compare, y la lista deja solo los que fallaron.
- Las tablas se aplican antes que las funciones y los procedimientos. Lo que falle se intenta una vez más.
- Una tabla escrita en el proyecto lleva `GO` antes de cada `CREATE INDEX`, para que el build del proyecto la acepte.
- Si la publicación sale bien, el cuadro se cierra y el resultado aparece al centro.

## 0.0.4

- Apply from the database to the project now writes tables, including defaults, keys, indexes and checks.
- Aplicar de la base al proyecto ahora escribe las tablas, con valores default, llaves, índices y checks.

## 0.0.3

- Added user-defined table types (`CREATE TYPE … AS TABLE`) to compare and apply.
- Se agregaron los tipos de tabla (`CREATE TYPE … AS TABLE`) a la comparación y al aplicar.

## 0.0.2

- Marketplace page includes the icon, this overview in English and Spanish, and screenshots.

## 0.0.1

- Compare a classic `.sqlproj` with a local SQL Server database, object by object.
- Clean, build, and publish the project. Publish skips users, permissions, and role membership, and stops if data would be lost.
- Apply only the objects you check.
- The UI follows the Visual Studio Code display language: Spanish when that language is Spanish, English otherwise.
