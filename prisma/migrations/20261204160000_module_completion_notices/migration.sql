-- One claim row per learner per mapped Coursera module. Claimed before the
-- module-completed email so a replay cannot send it twice.
CREATE TABLE "module_completion_notices" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "program_slug" TEXT NOT NULL,
    "course_slug" TEXT NOT NULL,
    "coursera_course_id" TEXT NOT NULL,
    "module_key" TEXT NOT NULL,
    "content_version" TEXT NOT NULL,
    "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),
    "email_status" TEXT,
    "notice_created_at" TIMESTAMP(3),
    "notice_claimed_at" TIMESTAMP(3),

    CONSTRAINT "module_completion_notices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "module_completion_notices_user_id_program_slug_course_slug_module_key_key" ON "module_completion_notices"("user_id", "program_slug", "course_slug", "module_key");

CREATE INDEX "module_completion_notices_user_id_coursera_course_id_idx" ON "module_completion_notices"("user_id", "coursera_course_id");

ALTER TABLE "module_completion_notices" ADD CONSTRAINT "module_completion_notices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
