-- Some complaints come in without a location (2026-12-17, operators: «звернення, де не вказано локації»).
-- They are stored with no location, shown as «Без точки», and the location can be set later in the app.
alter table complaints alter column location_id drop not null;
