---
title: "The P-256 certificate news, simplified"
date: "2026-12-18"
excerpt: "If the P-256 certificate headlines felt confusing, here is the plain version, based on Security Now episode 1108, and what to do before the March 2027 browser deadline."
tags: "Security, Certificates, Cryptography, P-256, PKI"
cover: "/certificate-signing-diagram.png"
---

If the P-256 certificate headlines felt confusing, here is the plain version, based on Security Now episode 1108, "P-256: An Obituary" (December 8, 2026).

## What a certificate is

A TLS (Transport Layer Security) certificate is the digital ID card a website shows your browser. It names the site and carries the site's public key, the shareable half of a key pair used to set up the secure connection.

A Certificate Authority (CA) is a trusted issuer. It signs the certificate with its private key, a secret only the CA holds. Your browser checks that signature with the CA's public key. If the check passes, the certificate is genuine and unaltered.

![How a Certificate Authority signs a TLS certificate](/certificate-signing-diagram.png)

## What P-256 is, and a little history

P-256 is a specific elliptic curve, a mathematical shape used to build keys. ECDSA (Elliptic Curve Digital Signature Algorithm) is the signing method that uses it.

It was introduced on August 16, 1997, and is credited to Jerry Solinas of the NSA (National Security Agency). It goes by three names: P-256 at NIST (the National Institute of Standards and Technology), secp256r1, and prime256v1. Its starting seed was never fully explained, and after the 2013 Dual_EC_DRBG (Dual Elliptic Curve Deterministic Random Bit Generator) random-number backdoor, some researchers wondered whether that seed hid a problem too. In 2015 the NSA's CNSA (Commercial National Security Algorithm) suite kept the larger sibling curve, P-384, and left P-256 off.

## Where you already use it

P-256 shows up in TLS handshakes, passkeys and FIDO (Fast IDentity Online) security keys, software updates, DNSSEC (the signatures that protect DNS lookups), eSIM activations, JSON (JavaScript Object Notation) Web Tokens, Certificate Transparency logs, and Apple's Secure Enclave. TLS 1.3 requires every implementation to support it.

## What changed

On December 2, the NSA urged a move to post-quantum cryptography, algorithms designed to resist future quantum computers. P-256 was missing from its list of approved curves.

On December 5, Anthropic and OpenAI said their researchers had separately found weaknesses in some of the cryptography that protects the internet, that those weaknesses "are in the underlying mathematics and have always existed," and that they are "not an immediate threat to the public." They did not name the algorithms.

Then the browsers moved. Google said that as of March 15, 2027, Chrome intends to stop trusting CA keys that use ECDSA P-256. Microsoft said that by the same date, Edge will stop trusting any site certificate that chains to a CA with an ECDSA P-256 key. A chain is the path from the site's certificate, through any intermediate CAs, up to a root the browser trusts. A P-256 signature anywhere in that chain means a full-page warning in Chrome.

The show's summary: the two leading browsers put P-256 certificate authorities on a roughly 100-day clock, while nobody has officially said that P-256 has any problem at all.

## How big is this?

It affects around 25% of unexpired certificates these browsers trust, but more than 99% of those expire before the deadline anyway, so most sites move off P-256 simply by renewing. About three quarters of the current exposure comes from one intermediate, Google Trust Services' WE1, which Cloudflare hands to most of its customers. Let's Encrypt needs no change, since its roots and intermediates already sign with P-384.

## A real example: monocacyhills.com

[monocacyhills.com](https://monocacyhills.com) is my neighborhood site. It sits behind Cloudflare, so visitors see a certificate Cloudflare manages. On December 18, 2026, [p256check.com](https://p256check.com/) showed the same chain as the screenshot below.

![p256check.com result for monocacyhills.com: chains to a P-256 CA, Chrome will block from March 15 2027, intermediate WE1 and leaf both P-256, root GTS Root R4 is P-384](/monocacyhills-p256check.png)

The checker heading says the site chains to a P-256 CA, and that Chrome will block it from March 15, 2027. The red finding is the intermediate CA: WE1 uses a P-256 key. That is the problem. The site's own leaf certificate key is also P-256. The checker notes that, but leaf P-256 by itself is not what browsers will reject.

Breaking down the chain:

- Leaf `monocacyhills.com`: ECDSA P-256, signed with ecdsa-with-SHA256, issuer WE1, expires 2027-03-01.
- Intermediate WE1: ECDSA P-256, signed with ecdsa-with-SHA384, issuer GTS Root R4, expires 2029-02-20.
- Root GTS Root R4 from the trust store: ECDSA P-384, expires 2036-06-22. That root is fine.
- A cross-signed copy labeled not needed: GTS Root R4, also P-384, expires 2028-01-28.

Response headers show the server as `cloudflare`. The leaf and WE1 both use `prime256v1` (another name for P-256). The root is P-384.

In plain English: the red intermediate is the problem because WE1 is the CA whose key is P-256. A P-256 leaf alone is not the rejection trigger. The P-384 root is fine. The current leaf expires on March 1, 2027, two weeks before the March 15 deadline.

Cloudflare's December 11, 2026 post, [Post-quantum your domain](https://blog.cloudflare.com/pq-your-domain/), says Cloudflare is reissuing the certificates it manages for the visitor-to-Cloudflare connection onto chains that use only P-384 CA keys. It is also moving each certificate's own key from P-256 to P-384, and plans to finish by January 15, 2027. If Cloudflare manages the certificate, Cloudflare says there is nothing to do. Custom uploaded certificates are not reissued automatically and need replacement by February 23, 2027. There is no dashboard control that forces the managed reissue early.

## Next steps

1. Check your sites at [https://p256check.com/](https://p256check.com/).
2. If a chain uses a P-256 signature, plan the replacement before March 15, 2027, and ask your CA what it is moving to.
3. Inventory where you use cryptography, including VPNs, TLS, certificates, and software signing, and note which algorithm each one uses.
4. Turn on post-quantum key exchange where your products already support it, starting with data that must stay confidential for years.
5. Treat certificates and signing as their own project. They take the longest, because everyone who checks the signature has to support the new algorithm.

Check Point's write-up of this week, including where its products already use ML-KEM (Module-Lattice-Based Key-Encapsulation Mechanism, the NIST post-quantum algorithm for agreeing on encryption keys) and its six next steps in more detail:
[https://blog.checkpoint.com/security/post-quantum-cryptography-what-happened-and-what-to-do-this-week/](https://blog.checkpoint.com/security/post-quantum-cryptography-what-happened-and-what-to-do-this-week/)

ML-KEM protects the key exchange, which keeps traffic private. It does not replace the certificate signatures that P-256 is used for. Those signatures are a separate migration.

The useful signal is not the rumor. It is the browser deadline.
