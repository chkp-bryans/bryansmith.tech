---
title: "Route-Based VPN: Check Point R82.20 Cross-AZ Cluster in AWS to Azure VPN Gateway"
date: "2026-12-09"
excerpt: "Two tunnels, two BGP sessions, one Cross-AZ cluster. What I tried connecting Check Point in AWS to an active-active Azure VPN Gateway, what broke, and what finally worked—including the Transit Gateway return path."
tags: "AWS, Azure, Transit Gateway, Check Point, Cross-AZ, VPN, Networking, BGP"
cover: "/tgw-crossaz-azure-design.png"
---

*Two tunnels, two BGP sessions, one cluster. What I tried, what broke, and what finally worked.*

> **Disclosure:** I work at Check Point. This is my personal blog, and the views here are my own. The build notes below come from a lab I ran myself.

Connecting a Check Point gateway to an Azure VPN Gateway is well-trodden ground. Doing it from an **AWS Cross-AZ cluster** to an **active-active Azure VPN Gateway**, with **route-based IKEv2/IPsec, numbered VTIs, ClusterXL and BGP over APIPA addresses**, turned out to be a lot more interesting. The tunnel itself came up fairly early. Getting routing, return paths, failover and the second BGP session right took much longer, and most of what I learned is in the parts that broke.

This post walks through the whole build, in the order I hit things, so you can skip the dead ends.

**A note on addresses:** public IPs in this post and diagram are replaced with documentation addresses (`203.0.113.x`, `198.51.100.x`). Everything else reflects the real build.

![Transit Gateway design for the Check Point Cross-AZ cluster: attachments and route tables](/tgw-crossaz-azure-design.png)

## TL;DR

- **Peer to the cluster EIP, not the members.** For a Cross-AZ cluster, Azure builds IPsec to the cluster's public Elastic IP. The EIP follows the active member.
- **Automation didn't fit this topology.** CloudGuard Controller VPN automation, Enhanced Link Selection and Simplified Route-Based VPN each ran into a wall.
- **Azure's APIPA range is narrow.** Custom APIPA BGP addresses must fall in `169.254.21.0` to `169.254.22.255`.
- **What worked is a hybrid.** SmartConsole owns the community and peers, Gaia owns manually created numbered VTIs and BGP, and ClusterXL gives each VTI a virtual IP.
- **Azure advertises its whole VNet as a `/16`.** That covered my AWS management subnet and pulled management traffic into the tunnel. A more-specific static route on each member fixed it.
- **An access rule was breaking IKE.** The cleanup rule dropped IKE packets sourced from the cluster's private VIPs. BGP hold timers expired every 5 to 20 minutes until I added an accept rule.
- **The second BGP session needed a change on the cluster side.** The Azure Local Network Gateway holds one BGP peer IP. Setting the `vpnt22` cluster VIP to that same address brought the second session up. I couldn't fully prove why, and I explain that below.
- **BGP up is not the finish line.** The return path in AWS and the endpoint firewalls were the last things between "Established" and "working".
- **Quantum-safe key exchange isn't possible on this tunnel yet.** Check Point R82 and higher support hybrid ML-KEM key exchange, but as of December 9, 2026 Azure VPN Gateway doesn't support ML-KEM, so this tunnel uses classical Diffie-Hellman.

## Final design

Check Point R82.20 Cross-AZ cluster to Azure active-active VPN Gateway:

| Item | Value |
|------|-------|
| Check Point cluster | `awsxazcluster` (members `xazgw1a`, `xazgw1b`), R82.20, ClusterXL High Availability |
| Check Point ASN | `65001` |
| VPN endpoint | Cluster Elastic IP (`203.0.113.10` in this post) |
| Azure gateway | `EastVNG`, `VpnGw1AZ`, route-based, active-active, BGP enabled |
| Azure ASN | `65515` |
| Azure public IPs | `198.51.100.11`, `198.51.100.12` (one per IP configuration) |
| Azure GatewaySubnet | `10.0.0.0/24` (default BGP IPs `10.0.0.4`, `10.0.0.5`) |
| Azure custom APIPA BGP IPs | `169.254.21.1`, `169.254.22.1` |
| Azure Local Network Gateway | One, with BGP peer IP `169.254.21.4`, and one connection carrying both tunnels |
| VTIs | `vpnt21` and `vpnt22` (numbered) |
| VTI member addresses | `xazgw1a`: `.21.2`, `.22.2` \| `xazgw1b`: `.21.3`, `.22.3` |
| Cluster VIP on both VTIs | `169.254.21.4` (see Step 8) |
| AWS prefixes advertised | `10.0.10.0/24` (SMS subnet), `10.1.0.0/16` (workloads VPC) |
| Ports | IKEv2 UDP/500, NAT-T UDP/4500, ESP (IP protocol 50), BGP TCP/179 |

**Why only the SMS `/24` is advertised.** The address range of the AWS VPC that holds the Security Management Server overlaps with the Azure side. Rather than advertise the whole VPC range, I advertise only the SMS subnet (`10.0.10.0/24`). Azure's `10.0.0.0/24` is the GatewaySubnet and only hosts the VPN Gateway infrastructure. If you have overlapping ranges, scope what you advertise to the smallest prefix that does the job. The overlap also affects the gateways themselves, which I cover in Step 9.

## Step 1: Build the Azure side

I started on the Azure side because it's the most predictable.

Create a subnet named exactly `GatewaySubnet`. Microsoft recommends `/27` or larger. I used a `/24` in the lab.

Deploy a Virtual Network Gateway (`EastVNG`):

| Setting | Value |
|---------|-------|
| SKU | `VpnGw1AZ` |
| Gateway type / VPN type | VPN / Route-based |
| Active-active | Enabled |
| Configure BGP | Enabled, ASN `65515` |
| Public IPs | Two (one per IP configuration) |
| Custom APIPA BGP IPs | `169.254.21.1` (IP configuration `default`), `169.254.22.1` (`activeActive`) |

A few decisions here paid off later:

- **Active-active** gives you two public IPs and two BGP peer addresses, a much better HA story for a clustered firewall. Each gateway instance builds its own IPsec tunnel to your on-premises device, and both tunnels are part of the same connection. ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/vpn-gateway/about-active-active-gateways))

  In the portal and in the API you manage this as **one gateway with two IP configurations**, each with its own public IP and BGP addresses. That's how I describe it in this post.

- **BGP needs a route-based gateway and different ASNs on each side.** Azure reserves `65515`, and an on-premises peer can't reuse it. Check Point got `65001`.

- **Custom APIPA addresses** have to sit in `169.254.21.0` to `169.254.22.255`, and they must be unique across your on-premises devices and all connected gateways. ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/vpn-gateway/configure-bgp))

  Azure only uses the custom APIPA address when the Local Network Gateway's BGP peer IP is also an APIPA address. Otherwise it falls back to a GatewaySubnet address.

- Azure's BGP timers are fixed at 60 seconds keepalive and 180 seconds hold, so don't expect to negotiate shorter ones. ([Microsoft Tech Community](https://techcommunity.microsoft.com/discussions/azurenetworking/my-first-techcommunity-post-azure-vpn-gateway-bgp-timer-mismatches/4503580))

## Step 2: Decide what the Check Point VPN peer actually is

This is the part that's specific to Cross-AZ. In a Cross-AZ cluster the public Elastic IP is associated with the **active** member and moves on failover. So:

- **IPsec peer = the cluster EIP**, not the individual member IPs.
- Don't build per-member Azure Local Network Gateways.
- In SmartConsole, point VPN Link Selection at the cluster's public IP.

Keep the outer and inner halves separate in your head:

```text
OUTER (IPsec endpoints)                     INNER (BGP over the tunnels)
Azure public IP #1 ------+                  Azure APIPA BGP IP #1 <-> Check Point VTI/BGP IP
                         +-- cluster EIP    Azure APIPA BGP IP #2 <-> Check Point VTI/BGP IP
Azure public IP #2 ------+
```

I chose route-based VPN with VTIs and eBGP over a domain-based VPN. The Azure gateway was already BGP-enabled, and I wanted dynamic routing and cleaner failover.

### What I tried first (and why it didn't stick)

**Attempt 1: CloudGuard Controller discovery + "Update VPN Configuration from Cloud"**

Discovery worked and the Azure VNG showed up. The VPN automation step did not:

```text
Could not detect an external IP address for awsxazcluster
```

**Takeaway:** discovery and VPN automation are separate capabilities. The Cross-AZ cluster's public EIP doesn't map cleanly into that workflow.

**Attempt 2: Enhanced Link Selection**

I tried ELS to solve the external-IP detection problem. It surfaced `Interfaces: N/A` and added complexity without helping the route-based design.

**Attempt 3: Two manual Azure interoperable devices (worked)**

I created one interoperable device per Azure public IP (`Azure-EastVNG-1` and `Azure-EastVNG-2`). With one object per endpoint, the peer relationships were deterministic. These stayed in the final design.

**Attempt 4: Simplified Route-Based VPN**

Simplified Route-Based VPN arrived in R82.10 and automates VTIs and BGP from SmartConsole. I enabled it on R82.20 and it did generate both, so the automation works in principle. It was a poor fit here for three reasons:

1. **Built for Check Point to Check Point.** Check Point describes the auto-generated VTIs as created between *internally managed* Check Point firewalls. An Azure gateway modeled as an interoperable device isn't that. ([Check Point docs](https://sc1.checkpoint.com/documents/R82.20/WebAdminGuides/EN/CP_R82.20_SitetoSiteVPN_AdminGuide/Content/Topics-VPNSG/Route-Based-VPN.htm))
2. **APIPA range mismatch.** It generated `169.254.0.x` addressing, which is outside the range Azure accepts for custom APIPA BGP addresses.
3. **Cross-AZ member addressing.** The member-specific VTI addresses weren't conveniently editable in the generated configuration.

**Attempt 5 (what worked): turn off the BGP automation, build the VTIs by hand**

SmartConsole stays in charge of the VPN community and peers. Gaia takes over the VTIs and BGP. Numbered VTIs with ClusterXL VIPs let me pick addressing that satisfies Azure's APIPA rules and still present a clustered VPN endpoint.

## Step 3: SmartConsole configuration

Check Point's own guides for VPN on cluster deployments, and the guide for connecting to Azure Virtual WAN, call for these. Check each against your own community:

- **An empty group as the encryption domain** for route-based peers. Domain-based VPN takes precedence over route-based when both could match, so if traffic isn't following your VTIs, check this first. ([sk113735](https://supportcenter.checkpoint.com/supportcenter/portal?solutionid=sk113735), [sk176249](https://support.checkpoint.com/results/sk/sk176249))
- **Link selection** set to *Always use this IP address > Statically NATed IP*, with the cluster's public address. This applies when the gateway is NATed behind a public IP, as an AWS cluster is. ([sk176249](https://support.checkpoint.com/results/sk/sk176249))
- A **VPN community** containing the cluster and both Azure interoperable devices, with IKEv2.
- **Permanent tunnels**, as the Check Point cluster VPN guide recommends. ([Check Point docs](https://sc1.checkpoint.com/documents/IaaS/WebAdminGuides/EN/CloudGuard_Network_for_AWS_Single_AZ_Cluster/Content/Topics-AWS-SingleAZ-Cluster-DG/Configuring-SiteToSite-VPN.htm))

### IKE and IPsec settings

The Azure connection uses a custom policy, so the Check Point community has to match it exactly, or the tunnel can come up and then fail at rekey:

| Setting | Value |
|---------|-------|
| IKE version | IKEv2 |
| IKE phase 1 | AES256, SHA256, DH group 14 |
| IPsec phase 2 | AES256, SHA256, PFS none |
| IPsec SA lifetime | 3600 seconds, 0 KB |
| DPD timeout | 45 seconds |
| Policy-based traffic selectors | Disabled |
| Custom BGP addresses | Enabled: primary `169.254.21.1`, secondary `169.254.22.1` |

### Quantum-safe encryption: Check Point is ready, Azure isn't yet

I wanted to know whether this tunnel could use post-quantum key exchange. As of **December 9, 2026**, it can't, because only one side supports it.

**Check Point side.** R82 and higher support Quantum Safe Key Exchange. It's a hybrid IKEv2 key exchange that combines classical Diffie-Hellman with ML-KEM, built on IKEv2 Multiple Key Exchanges (RFC 9370) and the IKEv2 Intermediate Exchange (RFC 9242). It affects key establishment only, and the ESP data plane keeps standard algorithms such as AES-GCM. ([Check Point blog](https://blog.checkpoint.com/innovation/quantum-safe-cyber-security-current-capabilities-and-the-road-ahead/)) You turn it on with the *Quantum Safe Key Exchange* checkbox under Encryption on the VPN community. Check Point lists one limitation: it isn't supported with Traditional Mode VPN. ([Check Point docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_SitetoSiteVPN_AdminGuide/Content/Topics-VPNSG/Quantum-Safe-Key-Exchange.htm))

If you want to see it in action, Peter Elmer (CheckMates MVP) posted a short video showing how to enable it on firewalls in site-to-site VPNs running R82.10 or R82.20, with CPU monitoring from his lab: [Configured your VPN for Post Quantum Cryptography](https://community.checkpoint.com/t5/Firewall-Security-Management/Configured-your-VPN-for-Post-Quantum-Cryptography/td-p/285607). It's worth watching before you try this on your own gateways.

**Azure side.** As of December 9, 2026, Azure VPN Gateway doesn't support ML-KEM or any hybrid key exchange. Azure's custom IPsec/IKE policy lets you pick from DH groups 24, ECP384, ECP256, 14, 2048, 2, 1 and None, and the PFS options are the same kind. All of them are classical. ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/vpn-gateway/ipsec-ike-policy-howto)) Azure also requires a complete policy with one combination per connection, and the connection can't establish if the two sides' policies don't match.

What that means for this build:

- **The tunnel stays classical.** I kept AES256, SHA256 and DH group 14 on both sides, because that's what both ends can negotiate.
- **I didn't enable the Check Point checkbox on this community.** The community contains the Azure interoperable devices, so I don't know how Azure would respond to the hybrid offer, and I didn't want to find out on a working pair of tunnels.
- **Stronger classical groups exist but aren't quantum-safe.** Azure offers ECP384 and DHGroup24, and PFS can be turned on. Those harden the exchange against today's attacks. They don't protect against the "harvest now, decrypt later" problem that ML-KEM addresses.
- **Revisit when Azure adds support.** Peter's post is a good starting point for the Check Point side, and the Azure policy page is the one to watch.

### Let IKE out of the cluster

The firewall has to accept IKE and NAT-T that it originates. My first `fw ctl zdebug + drop` run showed this, and I ignored it as noise:

```text
Packet proto=17 10.10.10.226:500 -> 198.51.100.11:500 dropped by fw_send_log_drop
Reason: Rulebase drop - on layer "Network" rule 12
```

That's UDP/500 from member A's private VIP to an Azure public IP, hitting the cleanup rule. Later I saw the same drop from member B's VIP. Add an explicit rule above the cleanup rule:

| Field | Value |
|-------|-------|
| Source | The cluster object and both private VIPs |
| Destination | `Azure-EastVNG-1`, `Azure-EastVNG-2` |
| Services | IKE (UDP/500), NAT-T (UDP/4500) |
| Action | Accept, log on |

Include both VIPs, or a failover brings the drop back. I found out what this was costing me in Step 7.

## Step 4: Create the numbered VTIs on both members

A VTI needs the remote peer to already exist in the VPN community, so this comes after Step 3. Run the commands on each cluster member in Gaia Clish. The tunnel ID is an integer from 1 to 99, and Gaia adds the `vpnt` prefix.

`xazgw1a`:

```text
add vpn tunnel 21 type numbered local 169.254.21.2 remote 169.254.21.1 peer Azure-EastVNG-1
add vpn tunnel 22 type numbered local 169.254.22.2 remote 169.254.22.1 peer Azure-EastVNG-2
save config
```

`xazgw1b`:

```text
add vpn tunnel 21 type numbered local 169.254.21.3 remote 169.254.21.1 peer Azure-EastVNG-1
add vpn tunnel 22 type numbered local 169.254.22.3 remote 169.254.22.1 peer Azure-EastVNG-2
save config
```

Then in SmartConsole, get interfaces with topology on the cluster object and assign the cluster virtual IPs. Install policy. See Step 8 for what ended up on `vpnt22`.

| Interface | Peer | xazgw1a | xazgw1b | Azure BGP peer |
|-----------|------|---------|---------|----------------|
| `vpnt21` | `Azure-EastVNG-1` | `169.254.21.2` | `169.254.21.3` | `169.254.21.1` |
| `vpnt22` | `Azure-EastVNG-2` | `169.254.22.2` | `169.254.22.3` | `169.254.22.1` |

## Step 5: BGP on Gaia

Check Point is ASN `65001`, with one external neighbor per VTI toward the Azure APIPA addresses. Configure both cluster members identically.

```text
set as 65001
set bgp external remote-as 65515 on
set bgp external remote-as 65515 peer 169.254.21.1 on
set bgp external remote-as 65515 peer 169.254.22.1 on
save config
```

### Accept routes from Azure

Gaia won't install BGP routes without an inbound route filter. On my members, `show configuration inbound-route-filter` showed only the default OSPF and RIP entries, and Azure's routes didn't appear until I added a BGP policy. The import-policy ID for AS-number-based policies is in the 512 to 1024 range. ([Check Point docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/Inbound-Route-Filters-IPv4-BGP-Configuring-in-Gaia-Clish.htm))

```text
set inbound-route-filter bgp-policy 512 based-on-as as 65515 on
set inbound-route-filter bgp-policy 512 accept-all-ipv4
save config
```

After that, Azure's route showed up:

```text
B  10.0.0.0/16 via 169.254.21.1, vpnt21, cost None, active age 5
```

### Advertise only what you intend to

My first attempt was route redistribution. It exported far more than I wanted. `adj-rib-out` showed the default route and a cluster-internal `/32` going to Azure alongside my two prefixes:

```text
show bgp peer 169.254.21.1 adj-rib-out
0.0.0.0/0
10.0.10.0/24
10.1.0.0/16
10.10.21.131/32
```

The static-route redistribution has no per-prefix option, and my attempt to filter it with aggregates failed, because an aggregate can't be built from a contributing route with the same mask length. The tool that worked is a **route map** on the BGP export. Each entry matches an exact prefix and the static protocol. ([Check Point docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/Route-Maps-Configuring-in-Gaia-Clish-Procedure.htm), [examples](https://sc1.checkpoint.com/documents/R81/WebAdminGuides/EN/CP_R81_Gaia_Advanced_Routing_AdminGuide/Topics-GARG/Route-Maps-Configuring-in-Gaia-Clish-Examples.htm))

```text
set routemap AZURE-OUT id 10 match network 10.0.10.0/24 exact
set routemap AZURE-OUT id 10 match protocol static
set routemap AZURE-OUT id 10 allow
set routemap AZURE-OUT id 20 match network 10.1.0.0/16 exact
set routemap AZURE-OUT id 20 match protocol static
set routemap AZURE-OUT id 20 allow
set bgp external remote-as 65515 export-routemap AZURE-OUT preference 1 on
save config
```

Three things worth knowing:

1. **A route map overrides route redistribution.** Gaia warned me: if both are configured for the same protocol, the route map takes precedence. A route map with only prefix matches exported nothing until I added `match protocol static`.
2. **Check the export after you set it.** `show bgp peer <peer> adj-rib-out` should list exactly your prefixes. Unmatched routes weren't exported on my version, but verify yours.
3. **Configure both members, and save.** At one point a member had no route map at all. A member that was Standby when you made the change won't show routes in `adj-rib-out` until it becomes active.

Other points:

- **Don't set `local-address` on a clustered BGP peer.** The R82 routing guide says not to when running BGP in a cluster. ([Check Point docs](https://sc1.checkpoint.com/documents/R82.20/WebAdminGuides/EN/CP_R82.20_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/BGP-Configuring-in-Gaia-Clish-External-BGP.htm))
- **The Check Point side has to start the BGP session.** Per Microsoft guidance, when APIPA addresses are used on the VPN gateway, it doesn't initiate BGP sessions from its APIPA address, so the on-premises device must initiate. ([Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/1688353/bgp-peering-ips-via-virtual-network-gateway))
- **Graceful Restart is off in my build.** Check Point recommends enabling it on both sides to avoid a BGP outage at failover. ([Check Point docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/BGP-during-cluster-failover.htm))

### What I advertise toward Azure

| Prefix | Purpose | Advertised? |
|--------|---------|-------------|
| `10.0.10.0/24` | AWS SMS subnet (management) | Yes |
| `10.1.0.0/16` | AWS workloads VPC | Yes |
| `10.10.0.0/16` | Cross-AZ firewall VPC | No |
| `0.0.0.0/0` | Default route | No |
| `169.254.x.x` | VTI / APIPA ranges | No |
| Cluster-internal `/32` static routes | Member-to-member | No |

## Step 6: The Azure Local Network Gateway and connection

On the Azure side, **one Local Network Gateway** represents the Check Point cluster, and **one Site-to-Site connection** carries both tunnels, one per gateway IP configuration.

| Setting | Value |
|---------|-------|
| LNG endpoint | The cluster EIP |
| LNG BGP | Enabled, ASN `65001` |
| LNG BGP peer IP | `169.254.21.4` |
| Connection protocol | IKEv2 |
| BGP on the connection | Enabled |
| Custom BGP addresses | Enabled, `169.254.21.1` and `169.254.22.1` |
| IPsec/IKE policy | Custom, as in the table in Step 3 |

Keep an eye on that LNG BGP peer IP. It becomes the problem in Step 8.

## Step 7: Hold timers expiring

Once the first BGP session was up, it kept resetting. On both members I saw `HoldTimerExpiredError` entries in `show bgp peer <peer> detailed`, every 5 to 20 minutes with no fixed pattern:

```text
Notifications
Dec 7 16:40:47 HoldTimerExpiredError - Hold Timer expired
Dec 7 16:21:24 HoldTimerExpiredError - Hold Timer expired
Dec 7 16:15:55 HoldTimerExpiredError - Hold Timer expired
```

I checked timers first, because Azure's fixed 60/180 timers cause this when the on-premises side uses a shorter hold time. Mine matched (Interval 60s, Holdtime 180s). The resets followed whichever member was active, which pointed at something both members shared.

The cause turned out to be the dropped IKE traffic from Step 3. After I added the accept rule for both private VIPs, the resets stopped. I can't prove the link from the logs. It's a correlation: the drops and the resets both stopped when the rule went in, and BGP stayed stable afterward. If you see this pattern, look for drops of UDP/500 and UDP/4500 from your cluster before you tune anything BGP-related.

## Step 8: Getting the second BGP session up

With the IKE rule fixed, tunnel 1 was stable. Tunnel 2's IPsec SAs were up, but its BGP session sat in `Active` and never reached `Established`. A failover to the other member didn't change that.

The Azure side showed why it was odd. The BGP peer status listed `169.254.21.4` as the neighbor for **both** gateway IP configurations. One was `Connected` and the other was `Connecting`:

```text
Neighbor       ASN    State       ConnectedDuration  RoutesReceived
169.254.21.4   65001  Connected   00:01:03           1
169.254.21.4   65001  Connecting  0                  0
```

`169.254.21.4` is the cluster VIP on `vpnt21`, and it's also the LNG's BGP peer IP, so both Azure IP configurations were looking for the same neighbor. My `vpnt22` VIP was `169.254.22.4`. I couldn't find Microsoft documentation that says how one LNG peer IP serves both IP configurations of an active-active gateway.

**What I changed:** in SmartConsole I set the cluster VIP on `vpnt22` to `169.254.21.4`, the same address as `vpnt21`, and installed policy. A few minutes later both sessions were `Established`:

```text
PeerID         AS     Routes  ActRts  State         InUpds  OutUpds  Uptime
169.254.21.1   65515  1       1       Established   1       1        00:22:19
169.254.22.1   65515  1       0       Established   3       1        00:00:12
```

Check Point's guide for connecting to Azure Virtual WAN also gives two tunnels the same local address on a gateway ([sk176249](https://support.checkpoint.com/results/sk/sk176249)). That's a different Azure product, so I used it only as a precedent for the Check Point side.

**What I can't tell you.** After the change, `cphaprob -a if` listed both interfaces with the new VIP:

```text
Virtual cluster interfaces: 2
vpnt21  169.254.21.4
vpnt22  169.254.21.4
```

But `adj-rib-out` for `169.254.22.1` still showed next hop `169.254.22.4`, `show route` still listed `169.254.22.4/32` on `vpnt22`, and a capture on `vpnt22` showed the session running between Azure's `169.254.22.1` and the member address `169.254.22.2`:

```text
tcpdump -ni vpnt22 port 179
IP 169.254.22.1.bgp > 169.254.22.2.39525: Flags [P.] ... BGP
```

So the session came up right after the change, but the captured traffic doesn't show the shared VIP as the source address. I haven't determined which part of the change, or what else that cleared at the same time, made Azure accept the session. I'm reporting it as I saw it: setting both VTIs to the same cluster VIP, plus the policy install, was followed by the second session establishing, and it has been stable since. If you try this, check the source address on your own wire before you rely on any explanation.

What the end state looks like:

- Both sessions are `Established`.
- Gaia installs one best path. `show route inactive bgp` holds the other as a standby:

  ```text
  B i 10.0.0.0/16 via 169.254.22.1, vpnt22, cost None, age 491
  ```

- Azure shows both sessions `Connected`, with the second session's uptime counting up in step with the first.

## Step 9: The overlap trap (management and logging stop working)

The moment the first BGP route landed, I lost management connectivity. I couldn't ping the SMS from either gateway, and logging stopped.

**What happened.** The route Azure advertises is its whole VNet, `10.0.0.0/16`. My SMS lives at `10.0.10.0/24` in AWS. The gateway had no more-specific route for the SMS, so the BGP `/16` became the best match, and the gateway started sending SMS traffic into `vpnt21`. Azure has no path to the SMS, so the traffic went nowhere.

`ip route get` showed it plainly:

```text
[Expert@member-a:0]# ip route get 10.0.10.86
10.0.10.86 via 169.254.21.1 dev vpnt21 src 169.254.21.2
```

**The fix.** Add a more-specific static route for the SMS subnet on each member. Longest prefix wins, so the `/24` beats BGP's `/16`. Before BGP, SMS traffic had followed the default route, so point the static route at that same next hop. The next hop is different on each member because the members sit in different AZ subnets.

```text
# member A (default route next hop)
set static-route 10.0.10.0/24 nexthop gateway address 10.10.10.1 on
save config

# member B
set static-route 10.0.10.0/24 nexthop gateway address 10.10.20.1 on
save config
```

([Check Point static route docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_AdminGuide/Content/Topics-GAG/IPv4-Static-Routes-Gaia-Clish.htm))

**Pick the egress from what worked before, not from what looks logical.** I first pointed the route at the other internal interface because an existing route used it, and the SMS never answered. A `tcpdump` and an `fw ctl zdebug + drop` run showed it wasn't the rulebase: the SMS had never accepted traffic from that source address. The default route's interface was the one that worked.

**Do both members.** A static route is per member. Until member B had its own, it kept sending SMS traffic into the tunnel, which showed up as asymmetric flows ("First packet isn't SYN" drops) on member A.

**The same applies to any other destination in an overlapping range.** Azure's `/16` covers all of `10.0.x.x`, so every AWS host the gateways need inside that range needs its own more-specific route.

**Azure doesn't keep `10.0.10.0/24`.** Both sessions send two prefixes, but Azure reports `RoutesReceived 1` on each, and the learned-routes table never lists `10.0.10.0/24`. That's consistent with Azure dropping a prefix that sits inside its own VNet range. I haven't found documentation for that behavior, so I'm describing what I saw. Microsoft only documents that prefixes identical to a VNet prefix are rejected. ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/vpn-gateway/vpn-gateway-bgp-overview)) If nothing on the Azure side needs to reach your overlapping management subnet, don't advertise it.

## Step 10: The AWS side of the return path

BGP and the VTIs got traffic to and from Azure. Getting **AWS workloads** to work took the AWS route tables. The layout (also shown in the diagram above):

```text
Workloads VPC (10.1.0.0/16) --+
                              +--> Transit Gateway --> Cross-AZ VPC attachment --> cluster --> Azure / Internet
SMS VPC (10.0.10.0/24) -------+
```

In my build:

- **Gaia routes:** the default route and `10.0.10.0/24` go out eth0 via each member's subnet router, and `10.1.0.0/16` goes out eth1 via the eth1 subnet router.
- **eth1 is also the cluster sync interface.** It carries sync and the internal return traffic. It works, but note it if you design this from scratch.

**The missing return route.** Internet egress from a workload subnet reached the firewall, was NATed, and got a reply on eth0. I proved it with `fw monitor`:

```text
eth0:i  10.1.20.113 -> 1.1.1.1            (request in)
eth0:O  10.10.20.177 -> 1.1.1.1           (Hide NAT applied, VIP as the new source)
eth0:i  1.1.1.1 -> 10.10.20.177           (reply in)
eth0:I  1.1.1.1 -> 10.1.20.113            (un-NATed)
eth1:o  1.1.1.1 -> 10.1.20.113            (reply out toward the TGW)
```

The reply left the firewall and died. The route table for the eth1 (internal) subnets had no route for `10.1.0.0/16` to the Transit Gateway. Adding it fixed egress, and I think it also covered traffic from Azure to the workloads, since both leave through the same path.

Two more things to check:

- **Check the whole chain.** For each flow, confirm the source VPC route table sends the traffic to the TGW, the TGW route table for that attachment points at the Cross-AZ VPC attachment, the attachment subnet's route table hands it to the firewall, and the replies have a route back through the TGW.
- **Appliance mode and source/destination check:** AWS documents appliance mode on the firewall VPC attachment to avoid stateful asymmetry across AZs, and the source/destination check has to be off on any ENI that forwards traffic. ([AWS docs](https://docs.aws.amazon.com/prescriptive-guidance/latest/inline-traffic-inspection-third-party-appliances/transit-gateway-asymmetric-routing.html)) Check both on yours.

### The last two blockers were at the endpoints

After the network paths worked, pings between `10.1.20.113` (AWS) and a VM in `10.0.3.0/24` (Azure) still failed in both directions. The firewall trace showed requests leaving correctly and no replies at all. The causes were:

- The **AWS security group** on the Linux host didn't allow ICMP from the Azure subnet.
- **Windows Firewall** on the Azure VM blocked inbound ICMP echo by default.

Scope both rules to the other side's network. It's easy to blame the tunnel when the endpoints drop the packets.

## Verifying it

On each member, in Gaia Clish:

```text
show bgp peers
show bgp peer 169.254.21.1 detailed          # uptime and any HoldTimerExpiredError entries
show bgp peer 169.254.21.1 adj-rib-out       # only your intended prefixes
show route bgp                               # active BGP routes
show route inactive bgp                      # the standby path over the other tunnel
show configuration inbound-route-filter
show routemap AZURE-OUT all
show route static
```

In expert mode:

```text
vpn tu                                       # IKE and IPsec SAs per peer
cphaprob -a if                               # virtual cluster interfaces and VIPs
fw ctl iflist                                # interfaces the firewall kernel is attached to
ip link show vpnt21                          # UP,LOWER_UP flags
ip route get <SMS IP>                        # must NOT go out a vpnt interface
fw monitor -e "accept host(<ip>);"           # follow a packet through the chain
```

From Azure:

```text
az network vnet-gateway list-bgp-peer-status -g <rg> -n <gateway> -o table
az network vnet-gateway list-learned-routes -g <rg> -n <gateway> -o table
```

A BGP session in `Established` with a broken return path, or with the gateway quietly routing management traffic into the tunnel, is the most common false positive in this design.

## Failover testing

Use the cluster admin state, not an interface toggle:

```text
set cluster member admin down
cphaprob state
set cluster member admin up
```

The returning member comes back as Standby. ([Check Point docs](https://sc1.checkpoint.com/documents/R81.10/WebAdminGuides/EN/CP_R81.10_ClusterXL_AdminGuide/Topics-CXLG/Initiating-Manual-Cluster-Failover.htm))

Check Point says BGP drops during a failover and takes 10 to 60 seconds to re-learn unless Graceful Restart is on. ([Check Point docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/BGP-during-cluster-failover.htm)) My failover worked, with both members able to carry the tunnels. Along the way I hit two things worth knowing:

**After a manual VTI toggle, a VTI can stay dead.** I ran `set interface vpnt21 state off` and `on` on one member to simulate a tunnel failure. It reported `state on`, the IPsec SAs were still up, but the VTI never came back. `ip link` showed `state DOWN`, `fw ctl iflist` no longer listed it, and `cphaprob -a if` was missing its VIP. BGP sat in `Idle`. It looked like an IKE problem and wasn't. Deleting and re-creating the VTI on that member fixed it:

```text
delete vpn tunnel 21
add vpn tunnel 21 type numbered local 169.254.21.2 remote 169.254.21.1 peer Azure-EastVNG-1
save config
```

Do this while the member is Standby, then install policy. A VTI change on a Standby member can briefly put it in DOWN while routed reloads, which is expected. ([sk183958](https://support.checkpoint.com/results/sk/sk183958))

**Keep both members' config identical.** One member had no route map and another had different static routes at various points. Check Point requires cluster members to be configured the same way. ([Check Point docs](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/Route-Maps-Configuring-in-Gaia-Clish-Procedure.htm))

## Troubleshooting timeline

| # | What I tried | Result | What I learned |
|---|--------------|--------|----------------|
| 1 | Built EastVNG: VpnGw1AZ, route-based, active-active, BGP | Success | Azure had the HA and BGP capability I needed |
| 2 | CloudGuard Controller discovery, then Update VPN Configuration from Cloud | Discovery worked, automation failed | Discovery and VPN automation are separate |
| 3 | Enhanced Link Selection | Interfaces: N/A | Added complexity, didn't fix the topology |
| 4 | Two manual Azure interoperable devices | Success | One object per public IP is deterministic |
| 5 | Simplified Route-Based VPN | VTIs and BGP generated | Built for Check Point to Check Point, APIPA range wrong |
| 6 | Manual numbered VTIs plus ClusterXL VIPs | Tunnels up | The design that fits |
| 7 | Gaia BGP without an inbound filter | No routes | Gaia needs an inbound route filter |
| 8 | Route redistribution | Default route and a `/32` leaked to Azure | Use a route map with `match protocol static` |
| 9 | Pinged the SMS from the gateways | Failed, logging down | Azure's `/16` overlapped the SMS subnet |
| 10 | Per-member static route for the SMS | Management and logging recovered | Pick the egress from what worked before |
| 11 | Watched BGP | Hold timers expired every 5 to 20 minutes | Cleanup rule was dropping IKE from the VIPs |
| 12 | Accept rule for both private VIPs | BGP stable | Check IKE drops before tuning BGP |
| 13 | Both VTIs on one cluster VIP | Second session established | I couldn't prove which part fixed it |
| 14 | Internet egress from a workload subnet | Failed after NAT | The eth1 subnet route table lacked `10.1.0.0/16` |
| 15 | Pings between AWS and Azure hosts | Failed both ways | Security group and Windows Firewall |
| 16 | Failover with a VTI toggle | VTI stuck down | Delete and re-create fixed it |
| 17 | Looked at post-quantum key exchange | Check Point yes, Azure no | Azure has no ML-KEM option as of 12/9/2026 |

## Lessons learned

- **Automation isn't one feature.** Cloud discovery, VPN automation and Simplified Route-Based VPN behave independently, so one working doesn't guarantee the next.
- **Cross-AZ changes the rules.** The VPN identity is the cluster EIP, and tools that expect an interface-bound external IP can fail to find it.
- **Know Azure's APIPA range up front.** `169.254.21.0` to `169.254.22.255`. Plan your VTI addressing around it.
- **A BGP hold-timer reset doesn't have to be a BGP problem.** Look at drops of IKE traffic from your cluster before touching timers.
- **The LNG has one BGP peer IP, and active-active has two IP configurations.** Plan how the second session reaches it. The change that worked for me was matching the VIPs, but check your own captures.
- **Check what BGP teaches the gateway, not just what you advertise.** Azure's whole-VNet `/16` captured traffic to my own management host. Run `ip route get` for every internal destination the gateway needs.
- **Advertise only what you need, and verify it.** Check `adj-rib-out` after every policy change. A route map overrides redistribution.
- **Test the return path.** A reply that dies after the firewall looks like a firewall problem and isn't.
- **Endpoints matter.** Security groups and host firewalls blocked the last two tests, after everything else worked.
- **Don't toggle a VTI to simulate failure.** Use the cluster admin state, and rebuild the VTI if it ends up stuck.
- **Keep both members identical, and save.**
- **Check both ends before planning quantum-safe VPN.** Check Point supports hybrid ML-KEM from R82, but the peer has to support it too, and Azure VPN Gateway doesn't yet.

## Known limitations

- **No quantum-safe key exchange on this tunnel.** As of December 9, 2026, Azure VPN Gateway doesn't support ML-KEM, so the tunnel uses classical Diffie-Hellman (group 14). Check Point R82 and higher support Quantum Safe Key Exchange, and I haven't tested how Azure responds if the community offers it.
- **`10.0.10.0/24` isn't kept by Azure.** Both sessions advertise it, and only `10.1.0.0/16` is learned. If something in Azure needs to reach an overlapping management subnet, this design doesn't provide that.
- **I haven't pinned down why the second session came up.** I describe what I changed and what I observed, and I'd treat the VIP explanation as unproven.
- **Graceful Restart is off.** Check Point recommends it on both sides, and I haven't tested it with Azure.
- **Not shown here:** Azure-side NSGs and route tables beyond the defaults, and my specific rulebase.

## Wrap-up

The final design gives me two IPsec tunnels from a Check Point Cross-AZ cluster to an active-active Azure VPN Gateway, with eBGP between `65001` and `65515` on both, a standby path in Gaia, cluster-aware VTIs, tightly scoped advertisements, and failover that works. The route to get there was mostly the things around the tunnel: overlap, return paths, a rule that dropped IKE, and a VTI stuck in the kernel. If you're building something similar, I'd start with the manual model, and check what the gateway does with its own management traffic before you celebrate a green tunnel.

---

## References

### Quantum-safe

- [Configured your VPN for Post Quantum Cryptography](https://community.checkpoint.com/t5/Firewall-Security-Management/Configured-your-VPN-for-Post-Quantum-Cryptography/td-p/285607) (Peter Elmer, CheckMates)
- [Best Practices for Quantum Safe Key Exchange and VPN Tunnel Encryption](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_SitetoSiteVPN_AdminGuide/Content/Topics-VPNSG/Quantum-Safe-Key-Exchange.htm) (R82 Site to Site VPN Administration Guide)
- [Quantum-Safe Cyber Security: Current Capabilities and the Road Ahead](https://blog.checkpoint.com/innovation/quantum-safe-cyber-security-current-capabilities-and-the-road-ahead/) (Check Point blog)
- [Configure custom IPsec/IKE connection policies for S2S VPN and VNet-to-VNet: Azure portal](https://learn.microsoft.com/en-us/azure/vpn-gateway/ipsec-ike-policy-howto) (Microsoft Learn)

### Check Point

- [Deploying Cloud Firewall Cross AZ Cluster in AWS](https://sc1.checkpoint.com/documents/IaaS/WebAdminGuides/EN/CP_CloudGuard_for_AWS_Cross_AZ_Cluster/Content/Topics-AWS-CrossAZ-Cluster-DG/Deployment-Steps-CrossAZ-Cluster.htm)
- [Route-Based VPN and Simplified Route-Based VPN](https://sc1.checkpoint.com/documents/R82.20/WebAdminGuides/EN/CP_R82.20_SitetoSiteVPN_AdminGuide/Content/Topics-VPNSG/Route-Based-VPN.htm) (R82.20 Site-to-Site VPN Admin Guide)
- [Configure Site-to-Site VPN on a cluster](https://sc1.checkpoint.com/documents/IaaS/WebAdminGuides/EN/CloudGuard_Network_for_AWS_Single_AZ_Cluster/Content/Topics-AWS-SingleAZ-Cluster-DG/Configuring-SiteToSite-VPN.htm)
- [sk176249: IPsec VPN between Check Point gateways and Azure Virtual WAN](https://support.checkpoint.com/results/sk/sk176249)
- [sk113735: Configuring numbered VTIs](https://supportcenter.checkpoint.com/supportcenter/portal?solutionid=sk113735)
- [sk183958: Adding VTIs on a Standby cluster member](https://support.checkpoint.com/results/sk/sk183958)
- [Configuring Inbound Route Filters for IPv4 BGP in Gaia Clish](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/Inbound-Route-Filters-IPv4-BGP-Configuring-in-Gaia-Clish.htm) (R82)
- [Route Maps: configuration commands](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/Route-Maps-Configuring-in-Gaia-Clish-Procedure.htm) (R82)
- [Route Maps: examples](https://sc1.checkpoint.com/documents/R81/WebAdminGuides/EN/CP_R81_Gaia_Advanced_Routing_AdminGuide/Topics-GARG/Route-Maps-Configuring-in-Gaia-Clish-Examples.htm) (R81)
- [Configuring External BGP in Gaia Clish](https://sc1.checkpoint.com/documents/R82.20/WebAdminGuides/EN/CP_R82.20_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/BGP-Configuring-in-Gaia-Clish-External-BGP.htm) (R82.20)
- [BGP Behavior During ClusterXL Failover](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_Advanced_Routing_AdminGuide/Content/Topics-GARG/BGP-during-cluster-failover.htm) (R82)
- [Configuring IPv4 Static Routes in Gaia Clish](https://sc1.checkpoint.com/documents/R82/WebAdminGuides/EN/CP_R82_Gaia_AdminGuide/Content/Topics-GAG/IPv4-Static-Routes-Gaia-Clish.htm) (R82)
- [Initiating Manual Cluster Failover](https://sc1.checkpoint.com/documents/R81.10/WebAdminGuides/EN/CP_R81.10_ClusterXL_AdminGuide/Topics-CXLG/Initiating-Manual-Cluster-Failover.htm) (R81.10 ClusterXL)

### Microsoft and AWS

- [Configure BGP for Azure VPN Gateway](https://learn.microsoft.com/en-us/azure/vpn-gateway/configure-bgp)
- [About BGP with VPN Gateway](https://learn.microsoft.com/en-us/azure/vpn-gateway/vpn-gateway-bgp-overview)
- [About active-active VPN gateways](https://learn.microsoft.com/en-us/azure/vpn-gateway/about-active-active-gateways)
- [Troubleshoot BGP issues for Azure VPN Gateway](https://learn.microsoft.com/en-us/troubleshoot/azure/vpn-gateway/vpn-gateway-troubleshoot-bgp)
- [AWS Transit Gateway traffic flow and asymmetric routing](https://docs.aws.amazon.com/prescriptive-guidance/latest/inline-traffic-inspection-third-party-appliances/transit-gateway-asymmetric-routing.html) (AWS Prescriptive Guidance)
