# IPv6 bridge mark / policy-routing probe

This directory contains an isolated one-device experiment. It is not installed
by the LuCI package and is not a complete IPv6 feature implementation.

The script requires explicit values for the test MAC, mark, route table,
priority, IPv6 next hop and current LAN prefix. It does not guess the bypass
router address. The known live proxy mark bit `0x02000000` is rejected. Before
starting, the script checks that the nft table, route table and priority are
unused, scans current mark expressions for bit overlap, checks the next-hop
lookup, and uses `nft -c` to verify that the bridge family accepts table
creation. `start` creates the unique table and prerouting chain, then atomically
adds both rules. If the kernel rejects a step, the script removes the table and
rolls back the routes added first.

The test bridge rule is deliberately narrow: one MAC, IPv6 only, non-link-local
source, and non-multicast destination. It does not match `iifname`, because the
bridge hook can report the physical bridge port rather than the bridge master.
It sets a
single mark bit with OR, preserving other packet-mark bits. The dedicated route
table has the current LAN prefix routed directly over the LAN bridge, followed
by a default route through the explicitly supplied bypass next hop. The RPDB
rule is installed last so the policy becomes active only after the routes and
nft table exist.

## Review before use

The main router snapshot showed existing marks from openbox and sing-box. The
preflight checks are conservative but do not replace a human review of the
complete nft ruleset, current `ip -6 rule` output, table IDs, and next-hop
topology. Review how the selected test device is treated by sing-box/openbox;
some existing rules may overwrite packet marks after bridge prerouting.

Use a dedicated test device and a short test window. Do not use this probe as a
production service. Do not run it until the test mark, route table, priority,
LAN prefix and bypass next hop have been checked against the live router.

## Read-only preflight

Example shape only; replace every placeholder with reviewed values:

```sh
./ipv6-mark-route-probe.sh check \
  --mac '<TEST_DEVICE_MAC>' \
  --mark '<UNUSED_SINGLE_BIT_MARK>' \
  --table '<UNUSED_TABLE_ID>' \
  --priority '<UNUSED_PRIORITY>' \
  --gateway '<BYPASS_IPV6_NEXT_HOP>' \
  --lan-prefix '<CURRENT_LAN_IPV6_PREFIX>' \
  --ifname br-lan
```

`check` does not create nftables or routing objects. It does run a route lookup
and an nftables check-only batch.

## Proof sequence after approval

1. Record `nft -a list ruleset`, `ip -6 rule show`, `ip -6 route show table all`,
   `ip -6 neigh show`, and the test device's IPv6 addresses.
2. Start the probe using the exact values that passed preflight.
3. Run `nft monitor trace` in one terminal and capture LAN/egress packets with
   `tcpdump -eni br-lan ip6` and the actual egress device.
4. Generate a new IPv6 flow from the test device. Verify its MAC at LAN ingress,
   the trace mark after bridge prerouting, the marked `ip -6 route get` result,
   and the real egress packet. An nft counter increase alone is not proof.
5. Check return packets on the bypass and main router, conntrack behavior,
   neighbor resolution and ICMPv6 Packet Too Big handling.
6. Stop the experiment with the script, then compare all captured baselines.

The script itself does not enable nft trace globally. Its trace rule applies
only to the test MAC's qualifying IPv6 traffic.

## Cleanup

After a successful `start`, run `./ipv6-mark-route-probe.sh stop`. It deletes
the exact recorded RPDB selector first, then the two probe routes, then only
the `bridge dg6_probe` table. It does not flush fw4, conntrack, the global route
tables, or the neighbor table. If the state file is absent or malformed, stop
refuses to guess which objects to delete.
