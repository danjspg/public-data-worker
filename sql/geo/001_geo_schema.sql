-- National geographic enrichment staging schema.
-- Isolated in the `geo` schema inside the existing worker database. No
-- production-serving table is referenced or modified by these objects.

create schema if not exists geo;

create extension if not exists postgis;

create table if not exists geo.datasets (
  dataset_id text primary key,
  title text not null,
  publisher text not null,
  licence text not null,
  licence_url text,
  licence_status text not null default 'approved',
  attribution text not null,
  homepage_url text,
  priority text not null default 'P1',
  category_group text not null default 'other',
  coverage text not null default 'national',
  coverage_notes text,
  scope_note text,
  caveat text,
  source_type text not null,
  source_url text,
  source_crs integer not null default 2157,
  geometry_kind text not null default 'polygon',
  enabled boolean not null default true,
  status text not null default 'active',
  refresh_cadence_days integer not null default 180,
  refresh_policy text not null default 'cadence',
  refresh_priority integer not null default 100,
  simplify_tolerance_m double precision,
  retention_snapshots integer not null default 1,
  acceptance_reason text,
  current_snapshot_id uuid,
  last_checked_at timestamptz,
  last_check_status text,
  last_changed_at timestamptz,
  last_success_at timestamptz,
  last_source_fingerprint text,
  next_check_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists geo.snapshots (
  snapshot_id uuid primary key,
  dataset_id text not null references geo.datasets(dataset_id) on delete cascade,
  status text not null default 'staging',
  source_version text,
  source_fingerprint text,
  content_hash text,
  source_feature_count integer not null default 0,
  accepted_count integer not null default 0,
  rejected_count integer not null default 0,
  repaired_count integer not null default 0,
  duplicate_count integer not null default 0,
  storage_bytes bigint,
  bbox geometry(Polygon, 2157),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  runtime_ms integer,
  error text,
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists geo_snapshots_dataset_idx on geo.snapshots (dataset_id, started_at desc);

create table if not exists geo.features (
  snapshot_id uuid not null references geo.snapshots(snapshot_id) on delete cascade,
  dataset_id text not null,
  feature_key text not null,
  name text,
  category text,
  attributes jsonb not null default '{}'::jsonb,
  geom geometry(Geometry, 2157) not null,
  geom_simple geometry(Geometry, 2157),
  geom_hash text not null,
  feature_hash text not null,
  source_crs integer not null default 2157,
  repaired boolean not null default false,
  ingested_at timestamptz not null default now(),
  primary key (snapshot_id, feature_key)
);

create index if not exists geo_features_geom_idx on geo.features using gist (geom);
create index if not exists geo_features_dataset_idx on geo.features (dataset_id, snapshot_id);
create index if not exists geo_features_category_idx on geo.features (dataset_id, snapshot_id, category);
create index if not exists geo_features_hash_idx on geo.features (snapshot_id, feature_hash);

create table if not exists geo.quarantine (
  id bigserial primary key,
  snapshot_id uuid not null references geo.snapshots(snapshot_id) on delete cascade,
  dataset_id text not null,
  feature_key text,
  reason text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists geo_quarantine_snapshot_idx on geo.quarantine (snapshot_id);

create table if not exists geo.runs (
  run_id bigserial primary key,
  dataset_id text,
  run_type text not null,
  status text not null default 'running',
  snapshot_id uuid,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  runtime_ms integer,
  summary jsonb not null default '{}'::jsonb,
  error text
);

create index if not exists geo_runs_dataset_idx on geo.runs (dataset_id, started_at desc);

-- Isolated worker-side precompute store for compact enrichment results. Rows
-- here are candidates for a later, separately approved compact publication to
-- OpenList; no production table is referenced.
create table if not exists geo.enrichment_results (
  target_type text not null,
  target_id text not null,
  method text not null default 'point',
  results jsonb not null,
  datasets jsonb not null default '[]'::jsonb,
  computed_at timestamptz not null default now(),
  primary key (target_type, target_id)
);

-- Insert one bounded page of normalised records into an isolated staging
-- snapshot. Geometry is transformed to ITM (EPSG:2157), validated, repaired
-- with ST_MakeValid where necessary and rejected/quarantined when unusable.
-- The source geometry is always retained in `geom`; a simplified display copy
-- is stored separately in `geom_simple` when a tolerance is configured.
create or replace function geo.ingest_page(
  p_snapshot_id uuid,
  p_dataset_id text,
  p_source_crs integer,
  p_geometry_kind text,
  p_simplify_tolerance double precision,
  p_records jsonb
) returns jsonb
language plpgsql
security invoker
as $$
declare
  v_result jsonb;
  v_db_bytes bigint;
  v_storage_limit_mb bigint;
  v_admission_ceiling bigint;
  v_max_vertices bigint;
begin
  v_max_vertices := greatest(1000, coalesce(nullif(current_setting('geo.max_vertices', true), '')::bigint, 50000));
  -- Hard storage admission control for protected worker Neon infrastructure.
  -- The verified Neon project limit is 1024 MB; keep a 128 MB operational
  -- reserve. The throwaway ephemeral PostGIS workflow raises
  -- `geo.storage_limit_mb` at the database level for its disposable
  -- container only. The default remains 1024 MB so a stray Neon session stays
  -- protected. Mirrored by src/worker-storage-admission.mjs for app callers.
  v_storage_limit_mb := greatest(1, coalesce(nullif(current_setting('geo.storage_limit_mb', true), '')::bigint, 1024));
  v_admission_ceiling := v_storage_limit_mb * 1024 * 1024 - 128::bigint * 1024 * 1024;
  v_db_bytes := pg_database_size(current_database());
  if v_db_bytes > v_admission_ceiling then
    raise exception 'worker_storage_admission_exceeded: geo.ingest_page blocked at % bytes (limit % MB, ceiling % bytes)', v_db_bytes, v_storage_limit_mb, v_admission_ceiling
      using errcode = '53400';
  end if;
  with raw as (
    select *
    from jsonb_to_recordset(coalesce(p_records, '[]'::jsonb)) as x(
      feature_key text,
      name text,
      category text,
      attributes jsonb,
      geom_json text,
      geom_hash text,
      feature_hash text,
      reason_hint text
    )
  ), parsed as (
    select r.*,
      case
        when r.geom_json is null or r.geom_json = '' then null
        else st_transform(st_setsrid(st_geomfromgeojson(r.geom_json), p_source_crs), 2157)
      end as g0
    from raw r
  ), repaired_stage as (
    select p.*,
      (p.g0 is not null and not st_isempty(p.g0)) as has_geom,
      (p.g0 is not null and st_npoints(p.g0) > v_max_vertices) as too_large,
      case
        when p.g0 is null or st_isempty(p.g0) or st_npoints(p.g0) > v_max_vertices then false
        else st_isvalid(p.g0)
      end as was_valid,
      case
        when p.g0 is null or st_isempty(p.g0) or st_npoints(p.g0) > v_max_vertices then null
        when st_isvalid(p.g0) then p.g0
        else st_makevalid(p.g0)
      end as g1
    from parsed p
  ), shaped as (
    select rs.*,
      case
        when rs.g1 is null then null
        when p_geometry_kind = 'point' then
          case when geometrytype(rs.g1) = 'POINT' then rs.g1 else null end
        when p_geometry_kind = 'polygon' then
          case
            when geometrytype(rs.g1) in ('POLYGON', 'MULTIPOLYGON') then rs.g1
            else st_collectionextract(rs.g1, 3)
          end
        when p_geometry_kind = 'line' then
          case
            when geometrytype(rs.g1) in ('LINESTRING', 'MULTILINESTRING') then rs.g1
            else st_collectionextract(rs.g1, 2)
          end
        else rs.g1
      end as g2
    from repaired_stage rs
  ), final as (
    select s.*,
      (
        s.g2 is not null
        and not st_isempty(s.g2)
        and (p_geometry_kind <> 'point' or geometrytype(s.g2) = 'POINT')
        and (p_geometry_kind <> 'polygon' or geometrytype(s.g2) in ('POLYGON', 'MULTIPOLYGON'))
        and (p_geometry_kind <> 'line' or geometrytype(s.g2) in ('LINESTRING', 'MULTILINESTRING'))
      ) as accepted,
      (s.has_geom and not s.was_valid) as was_repaired,
      case
        when s.reason_hint is not null then left(s.reason_hint, 200)
        when s.too_large then 'geometry_exceeds_worker_validation_limit'
        when not s.has_geom then 'empty_or_missing_geometry'
        when p_geometry_kind = 'point' then 'invalid_point_geometry'
        when p_geometry_kind = 'polygon' then 'invalid_or_non_polygon_geometry'
        when p_geometry_kind = 'line' then 'invalid_or_non_line_geometry'
        else 'invalid_geometry'
      end as reject_reason
    from shaped s
  ), inserted as (
    insert into geo.features (
      snapshot_id, dataset_id, feature_key, name, category, attributes,
      geom, geom_simple, geom_hash, feature_hash, source_crs, repaired
    )
    select
      p_snapshot_id, p_dataset_id, f.feature_key, f.name, f.category, coalesce(f.attributes, '{}'::jsonb),
      f.g2,
      case
        when p_simplify_tolerance is not null and p_simplify_tolerance > 0
             and p_geometry_kind = 'polygon' and st_isvalid(f.g2)
        then st_simplifypreservetopology(f.g2, p_simplify_tolerance)
        else null
      end,
      f.geom_hash, f.feature_hash, p_source_crs, f.was_repaired
    from final f
    where f.accepted
    on conflict (snapshot_id, feature_key) do nothing
    returning repaired
  ), quarantined as (
    insert into geo.quarantine (snapshot_id, dataset_id, feature_key, reason, details)
    select
      p_snapshot_id, p_dataset_id, f.feature_key, coalesce(f.reject_reason, 'rejected'),
      jsonb_strip_nulls(jsonb_build_object('geom_hash', f.geom_hash, 'feature_hash', f.feature_hash))
    from final f
    where not f.accepted
    returning id
  )
  select jsonb_build_object(
    'valid', (select count(*) from final where accepted),
    'accepted', (select count(*) from inserted),
    'repaired', (select count(*) from inserted where repaired),
    'rejected', (select count(*) from final where not accepted),
    'duplicates', greatest(0, (select count(*) from final where accepted) - (select count(*) from inserted))
  ) into v_result;

  v_db_bytes := pg_database_size(current_database());
  if v_db_bytes > v_admission_ceiling then
    raise exception 'worker_storage_admission_exceeded: geo.ingest_page rolled back at % bytes (limit % MB, ceiling % bytes)', v_db_bytes, v_storage_limit_mb, v_admission_ceiling
      using errcode = '53400';
  end if;

  return v_result;
end;
$$;

-- Read-only aggregate inventory for operators and workflow summaries.
create or replace view geo.dataset_status as
select
  d.dataset_id,
  d.title,
  d.publisher,
  d.priority,
  d.category_group,
  d.licence,
  d.licence_status,
  d.coverage,
  d.coverage_notes,
  d.enabled,
  d.status,
  d.refresh_cadence_days,
  d.refresh_policy,
  d.last_checked_at,
  d.last_check_status,
  d.last_changed_at,
  d.last_success_at,
  d.next_check_at,
  s.snapshot_id,
  s.source_version,
  s.completed_at as snapshot_completed_at,
  s.accepted_count,
  s.rejected_count,
  s.repaired_count,
  s.duplicate_count,
  s.storage_bytes,
  case when s.completed_at is null then null else floor(extract(epoch from (now() - s.completed_at)) / 86400)::int end as freshness_days
from geo.datasets d
left join geo.snapshots s on s.snapshot_id = d.current_snapshot_id;
