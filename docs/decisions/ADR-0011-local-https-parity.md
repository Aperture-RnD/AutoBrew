# ADR-0011: Local HTTPS mirrors production HTTPS

- **Status:** Accepted (2026-10-28) — implemented in phase 2D
- **Supersedes:** the HTTP-on-localhost fallback in phase 2E's dev server

## Context
Production HTTPS is CloudFront + API Gateway with ACM certificates (TLS policy
`TLSv1.2_2021`, HSTS, strict security headers). Public CAs cannot issue certificates for
`localhost`, and distributing a publicly trusted certificate's private key would be a
credential leak. The team requires dev to mirror production HTTPS behavior with no plain
HTTP path (secure by default, no dev/prod drift, smaller local attack surface).

## Decision
- All local HTTP surfaces are **HTTPS-only, no plain listener**: web dev server, local API,
  and cognito-local (behind a pinned TLS-terminating proxy container). Servers fail closed
  if certificates are missing and point to `npm run devca`.
- Certificates come from the **name-constrained** dev HTTPS CA (`localhost`, `*.localhost`,
  127.0.0.0/8, ::1) that each developer trusts once; server certs are ECDSA P-256, correct
  SANs, short validity, auto-renewed by devca. The MQTT device CA is never trusted by OS or
  browsers.
- TLS settings and security headers (CSP, HSTS, nosniff, referrer policy, frame deny) are
  defined once and used by both CDK (CloudFront response headers policy) and local servers.
  Minimum TLS 1.2 with the CloudFront policy's cipher suites.
- Strict `Host` header allow-list on local servers (DNS-rebinding defense).
- Tests: TLS 1.0/1.1 and plain HTTP refused; headers match the shared definition.

## Consequences
One-time CA trust step per developer (documented in `docs/local-dev.md`); one extra
container. The only intended difference from production is the issuing CA.
