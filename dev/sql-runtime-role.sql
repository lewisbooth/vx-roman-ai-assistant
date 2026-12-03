-- Apply with a database administrator on Roman's dedicated application database
-- after the first migration. Assign the hosted runtime user to this role.
SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF OBJECT_ID(N'dbo._prisma_migrations', N'U') IS NULL
    THROW 51000, 'Apply Roman migrations on the target database first.', 1;

IF DATABASE_PRINCIPAL_ID(N'roman_runtime') IS NULL
    EXEC(N'CREATE ROLE [roman_runtime] AUTHORIZATION [dbo]');

GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::[dbo] TO [roman_runtime];
DENY INSERT, UPDATE, DELETE ON OBJECT::[dbo].[_prisma_migrations] TO [roman_runtime];

COMMIT TRANSACTION;
