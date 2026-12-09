---
title: "Transit Gateway Through a Check Point Cross-AZ Cluster to Azure VPN"
date: "2026-12-09"
excerpt: "How AWS spokes, Transit Gateway attachments, and a Cross-AZ firewall reach the Internet and an active-active Azure VNG—and how one missing eth1 route broke the return path."
tags: "AWS, Azure, Transit Gateway, Check Point, Cross-AZ, VPN, Networking"
cover: "/tgw-crossaz-azure-design.png"
---

*How AWS spokes, Transit Gateway attachments, and a Cross-AZ firewall reach the Internet and an active-active Azure VNG—and how one missing eth1 route broke the return path.*

> **Disclosure:** I work at Check Point. This is my personal blog, and the views here are my own. The build notes below come from a lab I ran myself.

The IPsec tunnels to Azure came up early. Internet egress from a workload subnet looked fine until the reply left the firewall and vanished. BGP said Established. The packet capture said otherwise.

This post is about the AWS half of that design: spokes into Transit Gateway, a Check Point R82.20 Cross-AZ cluster as the inspection point, Hide NAT out to the Internet, and route-based VPN into an active-active Azure VPN Gateway. The diagram is the map I wish I'd had before I chased ghosts in Gaia.

![Transit Gateway design for the Check Point Cross-AZ cluster: attachments and route tables](/tgw-crossaz-azure-design.png)

## What the design is trying to do

Three AWS VPCs hang off one Transit Gateway:

- **Workloads** (`10.1.0.0/16`) — where applications live. Example host: `10.1.20.113`.
- **SMS** — Check Point Security Management on `10.0.10.0/24`.
- **Cross-AZ** (`10.10.0.0/16`) — the firewall VPC. Cluster `awsxazcluster`, members in two AZs, eth0 external / eth1 internal.

Everything interesting leaves a spoke toward the TGW, lands on the Cross-AZ attachment, and hits the **active** member. From there traffic either:

1. Gets **Hide NAT** on eth0 and goes out the Internet Gateway, or
2. Leaves over a route-based VTI (`vpnt21` / `vpnt22`) into Azure.

Azure is an active-active Virtual Network Gateway (route-based, BGP on), with two IPsec tunnels on one connection and eBGP learning the Azure VNet while the cluster advertises the AWS prefixes you actually want on the far side.

## Route tables that matter

Ignore the local VPC routes for a moment. The routes this design depends on are:

**Spoke subnet (workloads)**  
`0.0.0.0/0` → Transit Gateway. Default out means “send it to the firewall path,” not “send it to an IGW in this VPC.”

**TGW route table: spokes**  
Associated with the Workloads and SMS attachments. `0.0.0.0/0` → Cross-AZ attachment. Spokes do not talk to each other here; they hairpin through the firewall VPC.

**TGW route table: firewall**  
Associated with the Cross-AZ attachment. More-specifics back to the spokes: `10.1.0.0/16` → Workloads, `10.0.10.0/24` → SMS.

**Cross-AZ attachment subnets (eth0 side of the TGW attachment)**  
`0.0.0.0/0` → the **active member's firewall ENI**. That is how TGW-delivered packets enter the gateway.

**eth0 (external) subnets**  
`0.0.0.0/0` → IGW for egress, plus a route for the SMS subnet back through the TGW so management stays reachable the long way when needed.

**eth1 (internal) subnets**  
`10.1.0.0/16` → Transit Gateway. This is the return path for workload traffic after the firewall is done with it.

Turn **appliance mode on** for the Cross-AZ VPC attachment. AWS documents that for stateful appliances spanning AZs so flow affinity does not flip mid-conversation. Source/destination check also has to be off on ENIs that forward.

## Forward path: workload to Internet

Numbered the same way as the diagram:

1. Host `10.1.20.113` sends to `0.0.0.0/0`; the subnet route table hands it to the TGW.
2. The spokes TGW table sends that traffic to the Cross-AZ attachment.
3. The attachment-subnet route table delivers it to the active firewall's eth0 ENI.
4. The gateway accepts the flow and applies **Hide NAT**, so the source becomes the eth0 VIP.
5. The eth0 subnet table sends it to the Internet Gateway.
6. The IGW maps the VIP to the public Elastic IP and the packet leaves.

Azure-bound traffic follows the same first hops. Instead of Hide NAT + IGW, the firewall encrypts out a VTI toward the Azure VPN Gateway. Replies from Azure still leave the cluster toward the spokes on **eth1**, same as Internet return traffic.

## Return path: where it actually broke

Replies for Internet egress come back through the IGW to the eth0 VIP. Gaia un-NATs them and, correctly, sends `10.1.0.0/16` out **eth1** toward the TGW.

In my build the eth1 subnet route table had the local VPC route and nothing else. No `10.1.0.0/16` → TGW. `fw monitor` showed the story cleanly:

```text
eth0:i  10.1.20.113 -> 1.1.1.1      (request in)
eth0:O  10.10.20.177 -> 1.1.1.1     (Hide NAT to VIP)
eth0:i  1.1.1.1 -> 10.10.20.177     (reply in)
eth0:I  1.1.1.1 -> 10.1.20.113      (un-NATed)
eth1:o  1.1.1.1 -> 10.1.20.113      (out toward TGW)
```

Then silence. The packet left the firewall into a subnet that did not know how to reach the workloads VPC. Adding `10.1.0.0/16` via the Transit Gateway on the eth1 route table fixed egress. The same path covers Azure → workload replies, because those also exit eth1 toward the TGW.

From there the firewall TGW table sends `10.1.0.0/16` to the Workloads attachment, and the workloads VPC delivers locally.

## Azure side, in brief

Peer IPsec to the **cluster Elastic IP**, not the individual members. On a Cross-AZ cluster that EIP follows the active member.

I ended up with a hybrid VPN setup: SmartConsole owns the community and the two Azure interoperable devices (one per Azure public IP); Gaia owns numbered VTIs and BGP. Azure's custom APIPA BGP addresses have to sit in `169.254.21.0`–`169.254.22.255`. Active-active on the VNG gives you two tunnels and two BGP sessions on one connection—useful HA next to ClusterXL, as long as both sessions and both return paths are real.

BGP Established is not the finish line. After routing worked, ICMP between an AWS host and an Azure VM still failed until a security group and Windows Firewall were scoped correctly. The network was fine; the endpoints were not.

## What I'd check first next time

1. Spoke → TGW → Cross-AZ attachment → active ENI on the way in.
2. Appliance mode on the firewall attachment; src/dst check off on forwarding ENIs.
3. eth1 subnet route for every spoke prefix that must come back through the TGW.
4. Firewall TGW table more-specifics back to those spokes.
5. Hide NAT and IGW mapping for Internet; VTI + BGP for Azure—and `ip route get` on the gateway for anything that should *not* enter the tunnel.
6. Host firewalls and security groups last, not first.

A green tunnel with a missing return route looks exactly like a firewall problem. It usually isn't. It's a route table you forgot to draw.
