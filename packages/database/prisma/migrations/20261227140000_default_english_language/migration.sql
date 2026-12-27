-- Default new user profiles to English language instead of auto-detect
ALTER TABLE "user_profiles" ALTER COLUMN "preferred_language" SET DEFAULT 'english';
