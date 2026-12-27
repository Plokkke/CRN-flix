-- Whether the user is told a title they asked for became available. Off for the admin, who
-- launches the downloads by hand; edited on /admin/users.
ALTER TABLE users ADD COLUMN availability_notices BOOLEAN NOT NULL DEFAULT TRUE;
UPDATE users SET availability_notices = FALSE WHERE admin_discord_id IS NOT NULL;
