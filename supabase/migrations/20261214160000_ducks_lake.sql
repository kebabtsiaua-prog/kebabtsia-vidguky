-- New location «Львів, Стрийська 200а (Ducks Lake)» (user 2026-12-14: «нова локація дакслейд», admin Настя).
-- Found as the only new OPEN profile on the Google Business account; the closed extra profiles stay out.
insert into locations (name, city, aliases, google_place_id, google_address, gbp_name)
select 'Львів, Стрийська 200а (Ducks Lake)', 'Львів', '{"Дакслейк","Дакслейд","Ducks Lake","Стрийська"}',
       'ChIJh_q0QzbnOkcRVi6og1CUTS0', 'вулиця Стрийська, 200а, Львів',
       'accounts/113224071207706444213/locations/7036270914563203799'
where not exists (select 1 from locations where google_place_id = 'ChIJh_q0QzbnOkcRVi6og1CUTS0');

insert into user_locations (tg_id, location_id)
select 965058499, id from locations where google_place_id = 'ChIJh_q0QzbnOkcRVi6og1CUTS0'
on conflict do nothing;
