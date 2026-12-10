param([switch]$Browser,[string]$BrowserFilter='configures a new branch|transitions a B4-style')
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'WaiterScheduleTest/Backups'
$archive=Get-ChildItem $root -Recurse -Filter 'test.pgcustom.dpapi' -File |
  Where-Object { $_.Length -gt 10000 -and $_.Directory.Name.StartsWith('bobmsfmxwpaccobbtwvw-') -and
    (Test-Path (Join-Path $_.DirectoryName 'SHA256.txt')) } |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (!$archive) { throw 'No verified local TEST archive' }
if ((Get-Content (Join-Path $archive.DirectoryName 'SHA256.txt') -Raw).Trim() -ne (Get-FileHash $archive.FullName).Hash) {
  throw 'Archive hash mismatch'
}
Write-Output ('Archive: '+$archive.Directory.Name+'; '+$archive.Length+' bytes')
$container='waiter-restore-zones-'+[Guid]::NewGuid().ToString('N').Substring(0,10)
$image='public.ecr.aws/supabase/postgres:17.12.0.006'
$start='bindir=$(pg_config --bindir); "$bindir/initdb" -D /tmp/waiter-pg -A trust >/tmp/init.log && exec "$bindir/postgres" -D /tmp/waiter-pg -k /tmp -c listen_addresses= -c wal_level=logical -c shared_preload_libraries=pg_stat_statements,pg_cron'
docker.exe run --rm -d --pull=never --network=none --log-driver=none --tmpfs /tmp:exec,size=512m --name $container --user postgres --entrypoint sh $image -c $start | Out-Null
if ($LASTEXITCODE) { throw 'Restore container could not start' }
try {
  $ready=$false
  foreach ($attempt in 1..25) {
    docker.exe exec $container pg_isready -h /tmp -U postgres -q
    if (!$LASTEXITCODE) { $ready=$true; break }
    Start-Sleep -Milliseconds 400
  }
  if (!$ready) { throw 'Restore database did not start' }
  $roles='anon','authenticated','authenticator','service_role','supabase_admin','supabase_auth_admin','supabase_storage_admin','supabase_read_only_user','supabase_replication_admin','dashboard_user','pgbouncer','supabase_realtime_admin','supabase_functions_admin','supabase_etl_admin','pgsodium_keyholder','pgsodium_keymaker','pgsodium_keyiduser'
  $commands=($roles | ForEach-Object { 'create role '+$_+';' }) -join ' '
  docker.exe exec $container psql -h /tmp -U postgres -Xq -v ON_ERROR_STOP=1 -c $commands
  if ($LASTEXITCODE) { throw 'Restore role setup failed' }
  $processInfo=[Diagnostics.ProcessStartInfo]::new((Get-Command docker.exe).Source)
  foreach ($arg in @('exec','-i',$container,'pg_restore','-h','/tmp','-U','postgres','-d','postgres','--no-owner','--exit-on-error')) {
    $processInfo.ArgumentList.Add($arg)
  }
  $processInfo.UseShellExecute=$false
  $processInfo.RedirectStandardInput=$true
  $processInfo.RedirectStandardError=$true
  $process=[Diagnostics.Process]::Start($processInfo)
  $diagnostic=$process.StandardError.ReadToEndAsync()
  $reader=[IO.BinaryReader]::new([IO.File]::OpenRead($archive.FullName))
  try {
    while ($reader.BaseStream.Position -lt $reader.BaseStream.Length) {
      $length=$reader.ReadInt32()
      if ($length -lt 32 -or $length -gt 70000) { throw 'Invalid encrypted archive frame' }
      $bytes=[Security.Cryptography.ProtectedData]::Unprotect($reader.ReadBytes($length),$null,'CurrentUser')
      try { $process.StandardInput.BaseStream.Write($bytes,0,$bytes.Length) }
      finally { [Array]::Clear($bytes) }
    }
  } catch [System.IO.IOException] {
  } finally {
    $reader.Dispose()
    try { $process.StandardInput.Close() } catch [System.IO.IOException] {}
  }
  $process.WaitForExit()
  if ($process.ExitCode) {
    $errorLine=$diagnostic.Result -split "\r?\n" | Where-Object { $_ -match '^pg_restore: error:' } | Select-Object -First 1
    throw ('Isolated pg_restore failed: '+$errorLine)
  }
  $query="select 'B4 zone definitions',count(*) from public.zone_definitions where branch_id='b4000000-0000-4000-8000-000000000004'; select 'restored B4 zone assignments',count(*) from public.zone_assignments where branch_id='b4000000-0000-4000-8000-000000000004';"
  docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c $query
  if ($LASTEXITCODE) { throw 'Could not verify local restored catalog' }
  $fingerprint=@'
select 'zones',count(*),md5(coalesce(string_agg(j::text,E'\n' order by j::text collate "C"),''))
  from (select to_jsonb(z)-array['logical_id','department_id'] j from public.zone_definitions z) rows
union all select 'assignments',count(*),md5(coalesce(string_agg(j::text,E'\n' order by j::text collate "C"),''))
  from (select to_jsonb(z)-array['manual_override','source_recorded','assignment_source'] j from public.zone_assignments z) rows
union all select 'tasks',count(*),md5(coalesce(string_agg(j::text,E'\n' order by j::text collate "C"),''))
  from (select to_jsonb(t)-array['description','policy_rule','slot','assignment_mode','assignment_issue','manual_group_id','completed_at'] j from public.task_items t) rows
union all select 'accounts',count(*),md5(coalesce(string_agg(id::text,E'\n' order by id),'')) from auth.users
union all select r.kind,count(*),md5(coalesce(string_agg(r.j::text,E'\n' order by r.j::text collate "C"),'')) from (
  select 'memberships' kind,to_jsonb(m)-array['department_id','job_title'] j from public.branch_members m
  union all select 'profiles',to_jsonb(p) from public.profiles p
  union all select 'periods',to_jsonb(p)-'department_id' from public.periods p
  union all select 'versions',to_jsonb(v)-array['period_settings_revision','venue_closed'] from public.schedule_versions v
  union all select 'preferences',to_jsonb(a) from public.availability a
  union all select 'shifts',to_jsonb(a) from public.assignments a
  union all select 'branch_settings',to_jsonb(s) from public.branch_settings_versions s
) r group by r.kind order by 1;
'@
  $stage11Applied=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c "select to_regprocedure('public.manager_task_assignments(bigint,date)') is not null"
  if ($LASTEXITCODE) { throw 'Could not identify restored stage 11 baseline' }

    $foundationFingerprint=$fingerprint.Replace("-array['logical_id','department_id']", "-'department_id'").
      Replace("-array['manual_override','source_recorded','assignment_source']", "").
      Replace("-array['description','policy_rule','slot','assignment_mode','assignment_issue','manual_group_id','completed_at']", "-'completed_at'").
      Replace("union all select 'profiles',", "union all select 'task_assignment_history',to_jsonb(h) from public.task_assignment_history h union all select 'zone_assignment_history',to_jsonb(h) from public.zone_assignment_history h union all select 'profiles',")

  $before=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c $fingerprint
  if ($LASTEXITCODE) { throw 'Could not fingerprint restored historical records' }
  $sentinels=@{
    '20261209000000'="to_regprocedure('public.get_branch_staffing()') is not null"
    '20261209010000'="to_regprocedure('public.branch_operations()') is not null"
    '20261209020000'="to_regprocedure('public.assign_service_zone(bigint,date,text,uuid,text,text,uuid)') is not null"
    '20261209030000'="to_regprocedure('public.validate_configured_schedule()') is not null"
  }
  foreach ($migration in (Get-ChildItem supabase/migrations -Filter '*.sql' | Where-Object { $_.Name -match '^202612(09|10)' } | Sort-Object Name)) {
    $ver=$migration.Name.Substring(0,14)
    if ($stage11Applied -eq 't' -and $ver.StartsWith('20261209')) { continue }
    if ($ver -eq '20261210000000') {
      $foundationBefore=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c $foundationFingerprint
      if ($LASTEXITCODE) { throw 'Could not fingerprint stage 11 provenance and history' }
    }
    if ($sentinels.ContainsKey($ver)) {
      $exists=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c ('select '+$sentinels[$ver])
      if ($LASTEXITCODE) { throw 'Could not check restored migration markers' }
      if ($exists -eq 't') { continue }
    }
    Get-Content -Raw -Encoding UTF8 -LiteralPath $migration.FullName |
      docker.exe exec -i $container psql -h /tmp -U postgres -Xq -v ON_ERROR_STOP=1 -f -
    if ($LASTEXITCODE) { throw ('Migration failed: '+$migration.Name) }
    Write-Output ('Applied in isolated restore: '+$migration.Name)
  }
  $after=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c $fingerprint
  if ($LASTEXITCODE -or ($before -join '|') -ne ($after -join '|')) { throw 'Historical data changed' }
  $foundationAfter=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c $foundationFingerprint
  if ($LASTEXITCODE -or ($foundationBefore -join '|') -ne ($foundationAfter -join '|')) {
    throw 'Stage 11 provenance or historical values changed'
  }
  Write-Output ('Unchanged stage 11 fingerprints: '+($foundationAfter -join '; '))
  $departmentCheck=@'
select case when exists(select from public.departments where branch_id='b4000000-0000-4000-8000-000000000004'
 and legacy_default and name='Зал')
 and not exists(select from public.periods p join public.departments d on d.id=p.department_id
 where p.branch_id='b4000000-0000-4000-8000-000000000004' and not d.legacy_default)
 then 'verified' else 'invalid' end;
'@
  $binding=docker.exe exec $container psql -h /tmp -U postgres -XqAt -v ON_ERROR_STOP=1 -c $departmentCheck
  if ($LASTEXITCODE -or $binding -ne 'verified') { throw 'Could not verify B4 hall binding' }
  Write-Output 'Verified B4 historical period binding to hall'
  Write-Output ('Unchanged history fingerprints: '+($after -join '; '))
  Get-Content -Raw -Encoding UTF8 -LiteralPath 'tests/zone-identity-transition.sql' |
    docker.exe exec -i $container psql -h /tmp -U postgres -Xq -v ON_ERROR_STOP=1 -f -
  if ($LASTEXITCODE) { throw 'Restored-data test failed' }
  if ($Browser) {
    $env:WAITER_OPERATIONS_DB_CONTAINER=$container
    if (!$env:PLAYWRIGHT_CHANNEL) { $env:PLAYWRIGHT_CHANNEL='msedge' }
    $env:PLAYWRIGHT_PORT='4196'
    $output=Join-Path ([IO.Path]::GetTempPath()) "$container-browser"
    & node.exe node_modules/@playwright/test/cli.js test --grep $BrowserFilter --workers 1 --output $output
    if ($LASTEXITCODE) { throw 'Restored-data browser regression failed' }
  }
} finally { docker.exe stop $container | Out-Null }
