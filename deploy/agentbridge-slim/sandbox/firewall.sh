#!/bin/sh
# Owns a sandbox teammate's network namespace. Outbound TCP is dropped except to
# the hosts in ALLOW ("host:port host:port"): the SLIM node and the model gateway.
# Names are re-resolved every 60 s because load balancers rotate addresses;
# addresses are only ever added during a run. Port-level denial comes from the
# Landlock launcher in the teammate container.
set -eu
: "${ALLOW:?ALLOW must list host:port destinations}"
iptables -F OUTPUT
iptables -N SBX_ALLOW 2>/dev/null || iptables -F SBX_ALLOW
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -j SBX_ALLOW
iptables -A OUTPUT -j DROP
if ip6tables -F OUTPUT 2>/dev/null; then
  ip6tables -A OUTPUT -o lo -j ACCEPT
  ip6tables -A OUTPUT -j DROP
fi
refresh() {
  for spec in $ALLOW; do
    host="${spec%:*}"; port="${spec##*:}"
    for ip in $(getent ahostsv4 "$host" | awk '{print $1}' | sort -u); do
      if ! iptables -C SBX_ALLOW -p tcp -d "$ip" --dport "$port" -j ACCEPT 2>/dev/null; then
        iptables -A SBX_ALLOW -p tcp -d "$ip" --dport "$port" -j ACCEPT
        echo "allow $host $ip:$port"
      fi
    done
  done
}
refresh
touch /tmp/firewall-ready
echo "firewall ready"
while sleep 60; do refresh; done
