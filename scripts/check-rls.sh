#!/bin/bash
# Verify that every table created in the migrations
#   1. has ENABLE ROW LEVEL SECURITY, and
#   2. is named in a GRANT to service_role.
# Run in CI. Without (1) a table is open to anyone the grants let in; without
# (2) the API cannot use it on a new Supabase project, where nothing is granted
# by default. "GRANT ... ON ALL TABLES" does not count: it covers only the
# tables that exist at that moment.
#
# Usage: check-rls.sh [migrations directory]
set -euo pipefail

MIGRATIONS_DIR="${1:-supabase/migrations}"

cat "$MIGRATIONS_DIR"/*.sql | perl -0777 -e '
  my $sql = <STDIN>;
  $sql =~ s{/\*.*?\*/}{ }gs;
  $sql =~ s/--[^\n]*//g;

  my $name = qr/(?:"?public"?\s*\.\s*)?"?([a-z_][a-z0-9_]*)"?/i;
  my (%tables, %rls, %granted);

  $tables{lc $1} = 1 while $sql =~ /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?$name\s*\(/gi;
  $rls{lc $1} = 1
    while $sql =~ /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?$name\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi;

  while ($sql =~ /\bGRANT\s+([^;]*?)\s+ON\s+(?:TABLE\s+)?([^;]*?)\s+TO\s+([^;]*);/gi) {
    my ($objects, $roles) = ($2, $3);
    next if $objects =~ /^(?:ALL|FUNCTION|SCHEMA|SEQUENCE|TYPE|DATABASE)\b/i;
    next unless $roles =~ /\bservice_role\b/i;
    for my $object (split /,/, $objects) {
      $granted{lc $1} = 1 if $object =~ /^\s*$name\s*$/;
    }
  }

  my @tables = sort keys %tables;
  die "FAIL: found no CREATE TABLE statements\n" unless @tables;
  my $failed = 0;
  for my $table (@tables) {
    if (!$rls{$table})     { print "FAIL: Table $table has no ENABLE ROW LEVEL SECURITY\n"; $failed++ }
    if (!$granted{$table}) { print "FAIL: Table $table has no GRANT to service_role\n"; $failed++ }
  }
  exit 1 if $failed;
  print "OK: All ", scalar(@tables), " tables have RLS enabled and a GRANT to service_role\n";
'
