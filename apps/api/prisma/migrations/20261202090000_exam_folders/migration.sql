-- Exam folders (e.g. "Semester 1", "Semester 2").
ALTER TABLE "quizzes" ADD COLUMN "folder" TEXT;
CREATE INDEX "quizzes_organizationId_folder_idx" ON "quizzes"("organizationId", "folder");

-- Every exam written before folders existed belongs to Semester 1.
UPDATE "quizzes" SET "folder" = 'Semester 1' WHERE "courseId" IS NULL;
