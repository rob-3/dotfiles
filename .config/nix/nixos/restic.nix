# Restic backups to S3.
#
# Scope: the whole guest filesystem ("/"), minus kernel/virtual filesystems,
# caches, swap and the Nix store (which is rebuildable from this flake).
# "/boot" (EFI) is included, but see the notes in configuration.nix about
# also saving the partition table if you want a bare-metal restore.
#
# No pruning: snapshots are kept forever (pruneOpts is empty, so no
# restic-prune-full unit is generated). Dedup means unchanged data is not
# re-uploaded, but indexes and metadata still grow over time — see the
# "pruning by hand" note at the bottom if that ever becomes a problem.
#
# One-time setup, as root:
#
#   1. Cloudflare R2: create the bucket "linux-home-backups" in the dashboard
#      and an R2 API token scoped to *Object Read & Write* on that bucket only.
#      Turn on object versioning, and add a lifecycle rule that expires
#      noncurrent versions after e.g. 30 days (protection against a corrupted
#      or empty backup being uploaded over a good one, since nothing prunes).
#
#   2. Repo password file (needed for backup *and* restore):
#        install -D -m 0600 /dev/null /var/lib/restic/password
#        printf '%s' 'the-long-password' > /var/lib/restic/password
#      Store a copy somewhere off this machine (password manager). Losing it
#      means the snapshots are unrecoverable, even though AWS still has them.
#
#   3. S3 credentials file:
#        install -D -m 0600 /dev/null /var/lib/restic/s3.env
#        $EDITOR /var/lib/restic/s3.env        # see the template below
#
#   4. nixos-rebuild switch --flake ~/.config/nix/nixos#nixos
#      sudo systemctl start restic-backups-full   # first run initialises repo
#      sudo systemctl list-timers 'restic-*'
#      sudo journalctl -u restic-backups-full -f
#
# /var/lib/restic/s3.env template (Cloudflare R2 uses region "auto"):
#
#   AWS_ACCESS_KEY_ID=<R2 access key id>
#   AWS_SECRET_ACCESS_KEY=<R2 secret access key>
#   AWS_DEFAULT_REGION=auto
#
# The token is the only credential here; a leaked one can delete every
# snapshot, so scope it to this single bucket and rotate it if it leaks.
# R2 has no egress fees, so the weekly --read-data-subset check is cheap.
#
# The module also puts a `restic-full` wrapper on $PATH with the repo,
# credentials and cache env already set, so day-to-day commands are just:
#      sudo restic-full snapshots
#      sudo restic-full backup --dry-run -v          # what would the next run add?
#      sudo restic-full stats
#      sudo restic-full restore latest --target /var/restore --include /etc
#
{ config, lib, pkgs, ... }:

let
  # Cloudflare R2. The path is <bucket>/<prefix>; bump the prefix per host if
  # you ever back up a second machine to the same bucket.
  repository = "s3:https://6ed87e78d2f96e61548bffdf6c6f5ef6.r2.cloudflarestorage.com/linux-home-backups/nixos";

  # Must be readable by root only; NOT part of the nix store.
  # KEEP THE QUOTES: `passwordFile = /var/lib/restic/password;` (an unquoted
  # Nix path) copies the file into /nix/store, world-readable, forever — and
  # the same applies to environmentFile.
  passwordFile = "/var/lib/restic/password";
  environmentFile = "/var/lib/restic/s3.env";

  name = "full";

  # Exactly the excludes from the old ~/bin/backup script.
  junk = [
    "/home/rob/.ghcup"
    "/home/rob/.cache"
    "/home/rob/.Trash"
    "/home/rob/.android"
    "/home/rob/.m2"
    "/home/rob/.npm"
    "/home/rob/.yarn"
    "/home/rob/.local/share/containers"
    "/home/rob/.bun"
    "node_modules"
  ];
in
{
  services.restic.backups.${name} = {
    inherit repository passwordFile environmentFile;

    # `restic init` automatically if the repo does not exist yet.
    initialize = true;

    # Backup the root filesystem rather than a hand-picked list of paths, so
    # nothing is silently missed when new things show up on disk.
    paths = [ "/" ];

    exclude = [
      # kernel / virtual filesystems – backing these up is meaningless or hangs
      "/proc"
      "/sys"
      "/dev"
      "/run"
      "/tmp"
      "/var/tmp"
      "/lost+found"
      # swapfile (16 GiB of noise)
      "/swapfile"
      # other mounts, if any (UTM 9p share etc.)
      "/mnt"
      "/media"
      "/var/lib/restic"
      # rebuildable from this flake; press `nixos-rebuild` to regenerate.
      # Comment this out (~30-40 GiB of store, dedupes well after the first
      # run) if you want the backups to boot without network access.
      # ("/etc/nixos" and /nix/var/nix/profiles are still included, so the
      # snapshot records both the flake and which generation was live.)
      "/nix/store"
    ] ++ junk;

    extraBackupArgs = [
      "--tag" "auto"
      # Honour CACHEDIR.TAG (~/.cache, ~/.mozilla/... etc.).
      # NOTE: the NixOS option is called `noCache`, but that maps to
      # `--no-cache` (don't keep a local copy of the *repo* cache), which is
      # not what we want here — restic's `--exclude-caches` is.
      "--exclude-caches"
      # "--limit-upload" "4096"   # KiB/s, useful if the uplink is shared
    ];

    # Consistent copies of live databases. Add one line per database file:
    # backupPrepareCommand = ''
    #   ${pkgs.sqlite}/bin/sqlite3 /home/rob/app.db ".backup /var/backup/app.db"
    # '';
    # backupCleanupCommand = ''
    #   rm -f /var/backup/app.db
    # '';

    timerConfig = {
      OnCalendar = "hourly";
      RandomizedDelaySec = "5m"; # keep a little jitter, not a stampede
      Persistent = true; # catch up after the VM was powered off
    };

    # No automatic `restic check` here: the module appends it to the *same*
    # unit, so an hourly timer would mean an hourly --read-data-subset download.
    # Run it by hand instead (R2 egress is free, but it's ~1 GB per 5%):
    #   sudo restic-full check --read-data-subset=5%
    # checkOpts = [ "--read-data-subset=5%" ]; # re-enables it in the unit
  };

  # The password/credentials files are created by hand (secrets do not belong
  # in the nix store); this just gives them a directory with sane permissions.
  systemd.tmpfiles.rules = [ "d /var/lib/restic 0700 root root -" ];
}

# Pruning by hand, later, if you ever want to:
#   sudo -i
#   export $(cat /var/lib/restic/s3.env) RESTIC_REPOSITORY=... RESTIC_PASSWORD_FILE=...
#   restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 12 --keep-yearly 2 --dry-run
# (with AWS_DEFAULT_REGION=auto for R2)
#   restic prune
# Then `restic check --read-data` once. `forget` alone (no --prune) only deletes
# snapshot references; the data stays in S3 until prune runs.
