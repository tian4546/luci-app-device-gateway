#!/bin/sh
# Standalone, single-device IPv6 bridge-mark / RPDB probe.
# This file is intentionally not installed by the application package.

set -eu

NFT_FAMILY='bridge'
NFT_TABLE='dg6_probe'
STATE_FILE='/tmp/dg6_probe.state'
LOCK_FILE='/var/lock/dg6_probe.lock'

die() {
	printf 'dg6-probe: error: %s\n' "$*" >&2
	exit 1
}

info() {
	printf 'dg6-probe: %s\n' "$*"
}

usage() {
	cat <<'EOF'
Usage:
  ipv6-mark-route-probe.sh check --mac MAC --mark HEX --table ID --priority ID \
      --gateway IPV6 --lan-prefix PREFIX [--ifname IFNAME]
  ipv6-mark-route-probe.sh start --mac MAC --mark HEX --table ID --priority ID \
      --gateway IPV6 --lan-prefix PREFIX [--ifname IFNAME]
  ipv6-mark-route-probe.sh status
  ipv6-mark-route-probe.sh stop

The script does not supply a default gateway, mark, table, priority or LAN prefix.
`check` performs read-only preflight checks and nftables syntax validation.
`start` creates only the dg6_probe bridge table, its one-device mark rule, one
connected LAN-prefix route, one default route, and one fwmark RPDB rule.
`stop` removes only objects recorded in /tmp/dg6_probe.state.

Do not run `start` on a production router until the selected parameters have
been reviewed against its current nftables rules and IPv6 policy rules.
EOF
}

need_root() {
	[ "$(id -u)" = '0' ] || die 'must run as root'
}

need_commands() {
	for cmd in nft ip awk grep sed mktemp flock; do
		command -v "$cmd" >/dev/null 2>&1 || die "required command is missing: $cmd"
	done
}

valid_uint() {
	case "$1" in
		''|*[!0-9]*) return 1 ;;
		*) [ "$1" -gt 0 ] 2>/dev/null ;;
	esac
}

valid_mark() {
	case "$1" in
		0x[0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) return 1 ;;
		0x[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) ;;
		*) return 1 ;;
	esac

	local_value=$(( $1 ))
	[ "$local_value" -gt 0 ] && [ "$local_value" -le 2147483647 ] || return 1
	[ $((local_value & (local_value - 1))) -eq 0 ] || return 1
	# 0x02000000 is already a proxy flag in the live openbox/sing-box rules.
	[ $((local_value & 0x02000000)) -eq 0 ]
}

valid_mac() {
	printf '%s\n' "$1" | grep -Eiq '^([0-9a-f]{2}:){5}[0-9a-f]{2}$'
}

valid_ifname() {
	case "$1" in
		''|*[!a-zA-Z0-9_.:-]*) return 1 ;;
		*) [ "${#1}" -le 15 ] ;;
	esac
}

parse_start_args() {
	MAC=''
	MARK=''
	TABLE=''
	PRIORITY=''
	GATEWAY=''
	LAN_PREFIX=''
	IFNAME='br-lan'

	while [ "$#" -gt 0 ]; do
		case "$1" in
			--mac) [ "$#" -ge 2 ] || die '--mac needs a value'; MAC="$2"; shift 2 ;;
			--mark) [ "$#" -ge 2 ] || die '--mark needs a value'; MARK="$2"; shift 2 ;;
			--table) [ "$#" -ge 2 ] || die '--table needs a value'; TABLE="$2"; shift 2 ;;
			--priority) [ "$#" -ge 2 ] || die '--priority needs a value'; PRIORITY="$2"; shift 2 ;;
			--gateway) [ "$#" -ge 2 ] || die '--gateway needs a value'; GATEWAY="$2"; shift 2 ;;
			--lan-prefix) [ "$#" -ge 2 ] || die '--lan-prefix needs a value'; LAN_PREFIX="$2"; shift 2 ;;
			--ifname) [ "$#" -ge 2 ] || die '--ifname needs a value'; IFNAME="$2"; shift 2 ;;
			*) die "unknown argument: $1" ;;
		esac
	done

	valid_mac "$MAC" || die 'invalid --mac'
	valid_mark "$MARK" || die '--mark must be one unused single bit, 0x1 through 0x7fffffff, excluding the known 0x02000000 proxy bit'
	valid_uint "$TABLE" || die '--table must be a positive numeric ID'
	valid_uint "$PRIORITY" || die '--priority must be a positive numeric ID'
	[ "$TABLE" -le 2147483647 ] 2>/dev/null || die '--table is out of range'
	[ "$PRIORITY" -le 2147483647 ] 2>/dev/null || die '--priority is out of range'
	valid_ifname "$IFNAME" || die 'invalid --ifname'
	[ -n "$GATEWAY" ] || die '--gateway is required; no next hop is assumed'
	[ -n "$LAN_PREFIX" ] || die '--lan-prefix is required; no prefix is assumed'
}

make_nft_batch() {
	file="$1"
	cat > "$file" <<EOF
add rule bridge $NFT_TABLE prerouting ether type ip6 ether saddr $MAC ip6 saddr != fe80::/10 ip6 daddr != ff00::/8 meta nftrace set 1
add rule bridge $NFT_TABLE prerouting ether type ip6 ether saddr $MAC ip6 saddr != fe80::/10 ip6 daddr != ff00::/8 meta mark set meta mark | $MARK counter
EOF
}

check_priority_free() {
	if ip -6 rule show | awk -v want="$PRIORITY:" '$1 == want { found=1 } END { exit !found }'; then
		die "IPv6 rule priority $PRIORITY is already occupied"
	fi
}

check_table_free() {
	table_names="$TABLE"
	if [ -r /etc/iproute2/rt_tables ]; then
		table_alias="$(awk -v id="$TABLE" '$1 == id && $1 !~ /^#/ { print $2; exit }' /etc/iproute2/rt_tables)"
		[ -z "$table_alias" ] || table_names="$TABLE|$table_alias"
	fi
	if ip -6 rule show | grep -E "lookup[[:space:]]+($table_names)([[:space:]]|$)" >/dev/null 2>&1; then
		die "IPv6 route table $TABLE is already referenced by a rule"
	fi
	if [ -n "$(ip -6 route show table "$TABLE" 2>/dev/null || true)" ]; then
		die "IPv6 route table $TABLE is not empty"
	fi
}

check_mark_free() {
	# Fail conservatively if any current nft literal uses the selected bit.
	# An administrator must still review dynamic policy owners before start.
	for literal in $(nft -a list ruleset | grep -E 'meta mark|ct mark' | grep -Eo '0x[0-9a-fA-F]+' || true); do
		if [ $((literal & MARK)) -ne 0 ]; then
			die "mark bit $MARK overlaps current nft literal $literal"
		fi
	done
	for literal in $(ip -6 rule show | grep -Eo '0x[0-9a-fA-F]+' || true); do
		[ $((literal & MARK)) -eq 0 ] || die "mark bit $MARK overlaps current IPv6 RPDB literal $literal"
	done
}

preflight() {
	need_root
	need_commands
	[ -d "/sys/class/net/$IFNAME" ] || die "interface does not exist: $IFNAME"
	[ ! -e "$STATE_FILE" ] || die "state file already exists: $STATE_FILE; inspect it before proceeding"
	if nft list table "$NFT_FAMILY" "$NFT_TABLE" >/dev/null 2>&1; then
		die "nftables table $NFT_FAMILY $NFT_TABLE already exists"
	fi
	check_priority_free
	check_table_free
	check_mark_free

	# This is a lookup only; it does not add a route or neighbor entry manually.
	ip -6 route get "$GATEWAY" oif "$IFNAME" >/dev/null 2>&1 ||
		die "gateway is not currently route-resolvable through $IFNAME"

	TMP_NFT="$(mktemp /tmp/dg6-probe-nft.XXXXXX)" || die 'cannot create temporary nft check file'
	trap 'rm -f "$TMP_NFT"' EXIT HUP INT TERM
	printf 'add table bridge %s\n' "$NFT_TABLE" > "$TMP_NFT"
	nft -c -f "$TMP_NFT" || die 'nftables bridge-table capability check failed'
	rm -f "$TMP_NFT"
	trap - EXIT HUP INT TERM
	info 'read-only preflight passed; bridge-table capability is available and no network object was created'
}

write_state() {
	state_tmp="$(mktemp /tmp/dg6-probe-state.XXXXXX)" || die 'cannot create state file'
	{
		printf 'mac=%s\n' "$MAC"
		printf 'mark=%s\n' "$MARK"
		printf 'table=%s\n' "$TABLE"
		printf 'priority=%s\n' "$PRIORITY"
		printf 'gateway=%s\n' "$GATEWAY"
		printf 'lan_prefix=%s\n' "$LAN_PREFIX"
		printf 'ifname=%s\n' "$IFNAME"
	} > "$state_tmp"
	chmod 0600 "$state_tmp"
	mv -f "$state_tmp" "$STATE_FILE"
}

rollback_start() {
	[ "${RULE_ADDED:-0}" = '1' ] && ip -6 rule del priority "$PRIORITY" fwmark "$MARK/$MARK" lookup "$TABLE" >/dev/null 2>&1 || true
	[ "${DEFAULT_ADDED:-0}" = '1' ] && ip -6 route del table "$TABLE" default via "$GATEWAY" dev "$IFNAME" >/dev/null 2>&1 || true
	[ "${LAN_ADDED:-0}" = '1' ] && ip -6 route del table "$TABLE" "$LAN_PREFIX" dev "$IFNAME" >/dev/null 2>&1 || true
	[ "${NFT_ADDED:-0}" = '1' ] && nft delete table "$NFT_FAMILY" "$NFT_TABLE" >/dev/null 2>&1 || true
	[ -z "${STATE_FILE_CREATED:-}" ] || rm -f "$STATE_FILE"
}

start_probe() {
	parse_start_args "$@"
	preflight
	RULE_ADDED=0
	LAN_ADDED=0
	DEFAULT_ADDED=0
	NFT_ADDED=0
	STATE_FILE_CREATED=''
	trap 'rollback_start' EXIT HUP INT TERM

	ip -6 route add table "$TABLE" "$LAN_PREFIX" dev "$IFNAME" || die 'failed to add the test LAN route'
	LAN_ADDED=1
	ip -6 route add table "$TABLE" default via "$GATEWAY" dev "$IFNAME" || die 'failed to add the test default route'
	DEFAULT_ADDED=1

	nft add table "$NFT_FAMILY" "$NFT_TABLE" || die 'failed to create the isolated bridge table'
	NFT_ADDED=1
	nft add chain "$NFT_FAMILY" "$NFT_TABLE" prerouting '{ type filter hook prerouting priority -300; policy accept; }' || die 'failed to create the bridge prerouting chain'
	TMP_NFT="$(mktemp /tmp/dg6-probe-nft.XXXXXX)" || die 'cannot create temporary nft file'
	make_nft_batch "$TMP_NFT"
	nft -f "$TMP_NFT" || { rm -f "$TMP_NFT"; die 'failed to install the isolated bridge rules'; }
	rm -f "$TMP_NFT"

	ip -6 rule add priority "$PRIORITY" fwmark "$MARK/$MARK" lookup "$TABLE" || die 'failed to add the test RPDB rule'
	RULE_ADDED=1
	write_state
	STATE_FILE_CREATED=1
	trap - EXIT HUP INT TERM
	info "started single-device IPv6 probe for $MAC; no IPv4, fw4, RA or DHCPv6 settings were changed"
}

load_state() {
	[ -r "$STATE_FILE" ] || die "no probe state file: $STATE_FILE"
	MAC=''; MARK=''; TABLE=''; PRIORITY=''; GATEWAY=''; LAN_PREFIX=''; IFNAME=''
	while IFS='=' read -r key value; do
		case "$key" in
			mac) MAC="$value" ;;
			mark) MARK="$value" ;;
			table) TABLE="$value" ;;
			priority) PRIORITY="$value" ;;
			gateway) GATEWAY="$value" ;;
			lan_prefix) LAN_PREFIX="$value" ;;
			ifname) IFNAME="$value" ;;
			'') ;;
			*) die "unexpected key in state file: $key" ;;
		esac
	done < "$STATE_FILE"
	valid_mac "$MAC" && valid_mark "$MARK" && valid_uint "$TABLE" && valid_uint "$PRIORITY" && valid_ifname "$IFNAME" ||
		die 'probe state file failed validation'
}

status_probe() {
	load_state
	printf 'nft table: '
	if nft list table "$NFT_FAMILY" "$NFT_TABLE" >/dev/null 2>&1; then printf 'present\n'; else printf 'absent\n'; fi
	printf 'IPv6 rule: '
	if ip -6 rule show | grep -F "priority $PRIORITY fwmark $MARK/$MARK lookup $TABLE" >/dev/null 2>&1 ||
	   ip -6 rule show | grep -E "^$PRIORITY:.*fwmark[[:space:]]+$MARK(/$MARK)?[[:space:]]+lookup[[:space:]]+$TABLE" >/dev/null 2>&1; then
		printf 'present\n'
	else
		printf 'absent or changed\n'
	fi
	ip -6 route show table "$TABLE"
}

stop_probe() {
	need_root
	need_commands
	load_state
	# Remove the selector before its route so no packet can select a half-removed table.
	if ip -6 rule show | awk -v want="$PRIORITY:" '$1 == want { found=1 } END { exit !found }'; then
		ip -6 rule del priority "$PRIORITY" fwmark "$MARK/$MARK" lookup "$TABLE" || die 'failed to remove the exact probe rule'
	fi
	ip -6 route del table "$TABLE" default via "$GATEWAY" dev "$IFNAME" >/dev/null 2>&1 || true
	ip -6 route del table "$TABLE" "$LAN_PREFIX" dev "$IFNAME" >/dev/null 2>&1 || true
	if nft list table "$NFT_FAMILY" "$NFT_TABLE" >/dev/null 2>&1; then
		nft delete table "$NFT_FAMILY" "$NFT_TABLE" || die 'failed to remove the probe nft table'
	fi
	rm -f "$STATE_FILE"
	info 'probe objects removed; no global nftables, route, conntrack or neighbor flush was performed'
}

main() {
	[ "$#" -ge 1 ] || { usage; exit 2; }
	command -v flock >/dev/null 2>&1 || die 'required command is missing: flock'
	exec 9>"$LOCK_FILE" || die 'cannot open probe lock file'
	flock -x 9 || die 'cannot acquire probe lock'
	action="$1"
	shift
	case "$action" in
		check)
			parse_start_args "$@"
			preflight
			;;
		start)
			start_probe "$@"
			;;
		status)
			[ "$#" -eq 0 ] || die 'status takes no arguments'
			status_probe
			;;
		stop)
			[ "$#" -eq 0 ] || die 'stop takes no arguments'
			stop_probe
			;;
			-h|--help|help) usage ;;
		*) die "unknown action: $action" ;;
	esac
}

main "$@"
