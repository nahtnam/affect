#!/usr/bin/env bash
# Prepare the dedicated IPv4 bridge on a fresh, disposable GitHub-hosted runner.
set -euo pipefail

bridge=br-affect-org
docker network create --driver bridge \
  --opt "com.docker.network.bridge.name=$bridge" \
  --opt com.docker.network.bridge.enable_icc=false affect-org-build >/dev/null

# INPUT protects the runner itself, including its public address. DOCKER-USER
# protects destinations reached through forwarding, including Azure IMDS and
# its host-agent address. Install all rules before starting any app containers.
sudo iptables -I INPUT 1 -i "$bridge" -j DROP
sudo iptables -N AFFECT-ORG-EGRESS
sudo iptables -I DOCKER-USER 1 -i "$bridge" -j AFFECT-ORG-EGRESS
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
  172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4 168.63.129.16/32; do
  sudo iptables -A AFFECT-ORG-EGRESS -d "$net" -j DROP
done
sudo iptables -A AFFECT-ORG-EGRESS -p udp -d 1.1.1.1 --dport 53 -j RETURN
sudo iptables -A AFFECT-ORG-EGRESS -p tcp -d 1.1.1.1 --dport 53 -j RETURN
sudo iptables -A AFFECT-ORG-EGRESS -p tcp --dport 443 -j RETURN
sudo iptables -A AFFECT-ORG-EGRESS -j DROP
