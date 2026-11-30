# Deploying AutoBrew to AWS

Course-release setup (ADR-0013): one AWS account on the "new AWS experience", every stack
in **us-east-2**, CLI access through `aws login` (temporary credentials, no access keys).
Every command that changes the account is run or approved by a team member.

## 1. Prerequisites
- Node 24 LTS, `npm ci` at the repo root.
- AWS CLI v2 (2.32+ for `aws login`).
- A profile pinned to the region, then a login session (lasts up to 12 h):
  ```bash
  aws configure set region us-east-2 --profile autobrew-dev
  aws login --profile autobrew-dev
  aws sts get-caller-identity --profile autobrew-dev
  ```
- A spend limit / budget that cannot stop the service before Dec 18 (≥ $40/month;
  expected cost is about $15–20/month, see §7).

## 2. One-time CDK bootstrap
Creates the `CDKToolkit` stack (asset bucket, ECR repository, deploy roles):
```bash
cd cloud
npx cdk bootstrap aws://<account-id>/us-east-2 --profile autobrew-dev --tags project=autobrew
```

## 3. Build and deploy
```bash
npm run build:web                      # production SPA → web/dist (no config.json in it)
cd cloud
npx cdk diff --profile autobrew-dev    # review first
npx cdk deploy AutoBrewData AutoBrewAuth AutoBrewIot AutoBrewApi AutoBrewWeb \
  --profile autobrew-dev --outputs-file ../.docker-data/cdk-outputs.json
```
- `AutoBrewWeb` uploads `web/dist` and generates `/config.json` at deploy time from the
  stack references (same-origin `https://<cloudfront>/v1`, AWS Cognito, SRP only). Rebuild
  the web app and redeploy `AutoBrewWeb` to publish a new build.
- `AutoBrewData` keeps the table and KMS key on stack deletion (deletion protection +
  retain) so readings cannot be wiped by accident.
- Outputs go to the git-ignored `.docker-data/`.

After deploying, subscribe an email to the alarm topic (`AutoBrewIot` → SNS topic
`Alarms`) in the console, so the address never enters the repo.

## 4. Provision devices
All credentials land only in the git-ignored `secrets/aws/`; nothing is printed.
```bash
npm run provision -- check                                   # read-only
npm run provision -- gateway --gateway-id gw-<id>            # Thing + cert + policy
npm run provision -- node --node-id n-<uid> --gateway-id gw-<id>   # per node
```
- `gateway` writes `secrets/aws/<gw>/certificate.pem.crt`, `private.pem.key`,
  `secrets/aws/AmazonRootCA1.pem` (SHA-256 fingerprint pinned) and
  `secrets/aws/iot-endpoint.txt`, then prints the next command: building the gateway's
  encrypted NVS image (`firmware/gateway-esp32s3/README.md`).
- `node` binds the node to its gateway in the deployed table and saves its claim code to
  `secrets/aws/claim-codes.json`. The node ID comes from `autobrew label` on the node's
  USB console.
- Neither command overwrites existing credentials or bindings.

### Revoking or rotating a gateway certificate
If a key may have leaked, revoke **before** anything else:
```bash
aws iot list-thing-principals --thing-name gw-<id> --profile autobrew-dev
aws iot update-certificate --certificate-id <id> --new-status REVOKED --profile autobrew-dev
aws iot detach-thing-principal --thing-name gw-<id> --principal <cert-arn> --profile autobrew-dev
aws iot detach-policy --policy-name AutoBrewGatewayPolicy --target <cert-arn> --profile autobrew-dev
```
Then move the old `secrets/aws/<gw>/` files out of the repo, run `provision gateway`
again, rebuild and flash the NVS image.

## 5. Verify
- `https://<cloudfront-domain>/` loads; `http://` redirects to HTTPS; HSTS, CSP,
  `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy` headers are present.
- `GET /v1/health` → 200; `GET /v1/nodes` without or with a forged token → 401.
- The execute-api endpoint refuses TLS 1.0/1.1 (`SecurityPolicy_TLS13_1_2_2021_06`; a
  policy change takes about 15 minutes to apply).
- A gateway reading appears as `NODE#<id>/TS#…` and `LATEST` items, and on the dashboard.

## 6. Tear down
`npx cdk destroy` removes everything except the retained table, KMS key and log buckets;
delete those by hand only when the data is no longer needed. Revoke device certificates
first (§4).

## 7. Cost (us-east-2, course traffic)
| Item | Monthly |
|---|---|
| Regional WAF (web ACL + 5 rules) | ≈ $10 |
| KMS customer keys | $1–2 |
| Secrets Manager (2 secrets) | $0.80 |
| IoT Core (2 nodes, 10 s telemetry ≈ 0.5 M messages) | ≈ $0.60 |
| CloudWatch alarms + logs | < $1 |
| DynamoDB, Lambda, API Gateway, CloudFront, S3, Cognito Essentials | cents (mostly free tier) |
| **Total** | **≈ $15–20** |
