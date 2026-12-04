# Shared helpers: start CAD services detached from the parent shell/agent.
# macOS has no setsid(1) — use Perl POSIX::setsid + double-fork.

cad_kill_tree() {
  local pid="${1:-}"
  [[ -n "$pid" ]] || return 0
  local c
  for c in $(pgrep -P "$pid" 2>/dev/null || true); do
    cad_kill_tree "$c"
  done
  kill "$pid" 2>/dev/null || true
  sleep 0.15
  kill -9 "$pid" 2>/dev/null || true
}

cad_stop_one() {
  local name="$1"
  local pidfile=".logs/${name}.pid"
  if [[ -f "$pidfile" ]]; then
    local pid
    pid="$(cat "$pidfile" || true)"
    if [[ -n "${pid:-}" ]]; then
      cad_kill_tree "$pid"
    fi
    rm -f "$pidfile"
  fi
}

# Usage: cad_start_detached <name> <command string>
# Writes .logs/<name>.pid with the daemon PID (orphan, new session).
cad_start_detached() {
  local name="$1"
  local cmd="$2"
  local root="${CAD_ROOT:-$(pwd)}"
  local logfile=".logs/${name}.log"
  local pidfile=".logs/${name}.pid"

  cad_stop_one "$name"
  mkdir -p .logs
  : > "$logfile"

  DETACH_LOG="$logfile" \
  DETACH_PID="$pidfile" \
  DETACH_ROOT="$root" \
  DETACH_CMD="$cmd" \
  DETACH_PATH="$root/.tools/bin:${PATH:-/usr/bin:/bin}" \
  /usr/bin/perl -e '
    use strict;
    use warnings;
    use POSIX qw(setsid);

    my $log     = $ENV{DETACH_LOG}  or die "DETACH_LOG\n";
    my $pidfile = $ENV{DETACH_PID}  or die "DETACH_PID\n";
    my $root    = $ENV{DETACH_ROOT} or die "DETACH_ROOT\n";
    my $cmd     = $ENV{DETACH_CMD}  or die "DETACH_CMD\n";
    my $path    = $ENV{DETACH_PATH} // $ENV{PATH};

    defined(my $pid = fork) or die "fork: $!\n";
    exit 0 if $pid;                    # parent returns immediately

    setsid() or die "setsid: $!\n";
    defined(my $pid2 = fork) or die "fork2: $!\n";
    exit 0 if $pid2;                   # session leader exits → orphan grandchild

    chdir $root or die "chdir: $!\n";
    open STDIN,  "<",  "/dev/null" or die $!;
    open STDOUT, ">>", $log        or die $!;
    open STDERR, ">&", STDOUT      or die $!;
    $ENV{PATH} = $path;
    $ENV{HOME} = $ENV{HOME} // "/var/empty";

    open my $fh, ">", $pidfile or die "pidfile: $!\n";
    print {$fh} "$$\n";
    close $fh;

    exec "bash", "-lc",
      "set -a; [[ -f .env ]] && . ./.env; set +a; exec $cmd"
      or die "exec: $!\n";
  '

  # Wait until grandchild wrote its pid
  local i pid=""
  for i in $(seq 1 50); do
    if [[ -s "$pidfile" ]]; then
      pid="$(tr -d " \n" < "$pidfile" || true)"
      if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        echo "started $name pid=$pid (detached)"
        return 0
      fi
    fi
    sleep 0.1
  done
  echo "WARN: $name pidfile not ready — see $logfile" >&2
  return 1
}
