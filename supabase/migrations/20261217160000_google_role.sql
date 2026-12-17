-- Role «google» (owner 2026-12-17, for Валентин): only the Google cabinet — statistics, points, posts, photos, hours.
alter table users drop constraint if exists users_role_check;
alter table users add constraint users_role_check check (role in ('admin', 'comms', 'loc_admin', 'operator', 'google'));
alter table invites drop constraint if exists invites_role_check;
alter table invites add constraint invites_role_check check (role in ('admin', 'comms', 'loc_admin', 'operator', 'google'));
