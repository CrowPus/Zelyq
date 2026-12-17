# Pipelines: cloud credentials without stored keys (OIDC)

Status: **planned, not built** (written 2026-12-17). Open decisions are in section 10.
Compared with GitHub Actions (`id-token: write`, `aws-actions/configure-aws-credentials`), GitLab
(`id_tokens:`) and CircleCI (OIDC tokens), which all do this, and with AWS's own advice for CI/CD
platforms: use short-lived credentials from an identity provider, not long-lived access keys.

## 1. Why

Today a pipeline that deploys to AWS reads an access key and secret from Vault. Those keys last
until someone rotates them, work from anywhere, and anyone who copies them has them.

With OIDC, Zelyq proves to the cloud which run is asking, with a token it signs and that expires
in minutes. The cloud checks the signature against Zelyq's public keys, checks the token against
the role's rules (this team, this pipeline, this branch or environment), and hands out credentials
that last about an hour. Nothing long-lived is stored anywhere.

The same token works with Google Cloud (Workload Identity Federation), Azure (federated
credentials), HashiCorp Vault (JWT auth) and anything else that trusts an OIDC issuer.

Zelyq already speaks OIDC the other way round (people sign in to Zelyq through an outside
provider, `ZELYQ_OIDC_*`). This plan makes Zelyq an **issuer** for its own pipeline runs. The two
do not share keys or settings.

## 2. What a person writes

AWS, in one step. The credentials are there for the steps after it, in the same stage:

```yaml
stages:
  - name: Deploy
    steps:
      - aws-credentials:
          role: arn:aws:iam::123456789012:role/zelyq-deploy
          region: eu-central-1
          # session: 1h                 # how long the credentials last: 15m to the role's maximum
      - run: aws s3 sync dist s3://shop-site --delete
```

Any other cloud or service, with the token itself:

```yaml
      - id-token:
          audience: https://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/zelyq/providers/zelyq
          # The token is in $ZELYQ_ID_TOKEN for the steps after it, and in the file $ZELYQ_ID_TOKEN_FILE.
```

A step never asks for a key, and the file holds no secret: a run that has not been allowed a token
gets none (section 6).

## 3. The token

A JWT, signed by the Zelyq server, valid for **10 minutes**.

| Claim | Example | |
|---|---|---|
| `iss` | `https://zelyq.example.com/api/oidc` | The issuer, from `ZELYQ_PUBLIC_URL` |
| `aud` | `sts.amazonaws.com` | From the step; `aws-credentials` sets it |
| `sub` | `team:acme:pipeline:deploy:environment:production` | What a cloud's rules match (below) |
| `iat`, `nbf`, `exp`, `jti` | | `exp` is 10 minutes after `iat`; `jti` is unique |
| `team`, `team_id` | `acme`, `t_…` | |
| `pipeline`, `pipeline_id` | `deploy`, `p_…` | |
| `run_id`, `run_number` | `r_…`, `42` | |
| `trigger` | `push`, `manual`, `schedule`, `pull_request`, `pipeline` | |
| `ref`, `branch`, `sha` | `refs/heads/main`, `main`, `9f2c…` | |
| `environment`, `environment_protected` | `production`, `true` | Only when the stage deploys to an environment |
| `actor` | `ada@example.com` | Who started or approved the run; absent for triggers |

**The subject.** AWS can match only `aud` and `sub` for an OIDC provider that is not one of its
own, so `sub` carries the scope:

- `team:<team>:pipeline:<pipeline>:environment:<environment>` when the stage deploys to an
  environment;
- else `team:<team>:pipeline:<pipeline>:ref:<ref>`
  (for example `…:ref:refs/heads/main`, or `…:ref:refs/pull/7/merge` for a pull request).

A role's rule is then one line: *only `deploy` of team `acme`, to `production`*. Team and pipeline
are their slugs (section 10, decision 1).

**AWS session tags.** The token also carries `https://aws.amazon.com/tags` with `team`, `pipeline`
and `run`, so CloudTrail shows which run did what, and policies can use them.

## 4. Zelyq as an issuer

- `GET /api/oidc/.well-known/openid-configuration`: the discovery document (issuer, `jwks_uri`,
  `id_token_signing_alg_values_supported: ["RS256"]`, the claims above).
- `GET /api/oidc/jwks`: the public keys. Public, cacheable for an hour, rate limited.
- **Keys:** RSA 2048, `RS256` (the one every cloud accepts; Azure accepts only RS256). The private
  key is kept in the database, encrypted with the server's master key (as Vault values are). It is
  never shown, never leaves the server, and never reaches a runner.
- **Rotation:** a new key every 90 days. The old one stays in the JWKS for 24 hours more, so tokens
  already handed out still verify. Admin → Settings → Pipelines → **Rotate now** retires the
  current key at once, for a leak.
- **The issuer needs a public https address.** The cloud fetches the JWKS itself. Without
  `ZELYQ_PUBLIC_URL` on https, the feature is off and the steps say why.

## 5. Getting AWS credentials

`aws-credentials` runs on the **Zelyq server**, not the runner. The server makes the token, calls
`AssumeRoleWithWebIdentity` at AWS STS (plain HTTPS, no SDK), and gives the result to the steps after
it, as `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` and
`AWS_DEFAULT_REGION`.

- The token never reaches the runner's machine; only the credentials do, and they expire.
- The three secrets are masked in logs like Vault values.
- `RoleSessionName` is `zelyq-<team>-<run number>`, so AWS's own logs name the run.
- When AWS refuses, the step says why in words a person can act on: the role does not trust this
  issuer; the trust rule does not match this `sub` (and the step shows the `sub` it sent); the role
  does not exist; the session is longer than the role allows.
- Outputs for later steps: `steps.<id>.outputs.account`, `role`, `expires`.

`id-token` is different: the token itself goes to the runner, as the step that uses it must send it
somewhere. It is masked, and it expires in 10 minutes.

## 6. Safety

- **Only a pipeline that asks gets a token.** The steps are the asking. A pipeline written or
  changed by an outside agent already needs a person's approval (docs/agents.md); the approval
  shows these steps like any other.
- **Pull requests from forks never run** (already true), so outside code never gets a token.
- **Pull requests from the same repository do run**, with `ref: refs/pull/…` in the subject. The
  AWS guide shows rules that allow only `main` or a protected environment, and warns against
  `team:acme:*`.
- **Protected environments:** a stage that deploys to one gets its token after the approval, with
  `environment_protected: true`. A rule on `…:environment:production` therefore means "only after an
  admin approved".
- **The team can turn it off**, and an instance admin can turn it off for everyone.
- **Every token is recorded** in the team's Activity: which run, which audience, which subject. No
  token value is recorded.
- **Vault keys still work.** Teams that cannot expose Zelyq publicly (section 8) keep them.

## 7. Setting up AWS (the guide in the docs)

Once per AWS account: IAM → Identity providers → Add provider → OpenID Connect.

- Provider URL: `https://zelyq.example.com/api/oidc`
- Audience: `sts.amazonaws.com`

Then a role with this trust policy, and the permissions the deploy needs:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::123456789012:oidc-provider/zelyq.example.com/api/oidc" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "zelyq.example.com/api/oidc:aud": "sts.amazonaws.com",
        "zelyq.example.com/api/oidc:sub": "team:acme:pipeline:deploy:environment:production"
      }
    }
  }]
}
```

The guide also gives the same in Terraform, a rule for "any branch of one pipeline" with
`StringLike`, and the matching setup for Google Cloud and Azure. Ops can write the trust policy for
a pipeline when asked: it knows the team, pipeline and environment.

## 8. Limits

- Zelyq must be reachable by the cloud at a **public https address** with a certificate the cloud
  trusts. A Zelyq only on a private network cannot use this.
- A token is good for 10 minutes and the AWS credentials for their session (1 hour by default).
  A stage that runs longer asks again with a second `aws-credentials` step.
- Credentials are for the steps after the step, in that stage only. Another stage asks again
  (decision 2).

## 9. Changes

- **packages/core:** the `aws-credentials` and `id-token` steps in the pipeline schema; their
  labels; the visual editor's blocks.
- **packages/db:** a table for signing keys (id, kid, encrypted private key, public JWK, created,
  retired), with a migration.
- **apps/server:**
  - `services/pipelines/oidc.ts`: keys, rotation, making and signing tokens (Node's own crypto,
    no new library).
  - Routes: discovery and JWKS, public and rate limited.
  - The two steps in the engine: STS call, outputs, masking, the Activity record.
  - Settings: on/off for the instance and the team, **Rotate now**.
- **apps/web:** the settings, and on a run's page, which tokens were handed out (audience, subject).
- **docs:** a section in pipelines.md, and a guide for AWS, Google Cloud and Azure.

Tests:
- A token verifies with the JWKS; every claim; expiry.
- The subject with and without an environment, and for a pull request.
- Rotation: the old key stays verifiable for 24 hours.
- The STS call against a stand-in for AWS: success, each refusal and its message.
- Masking of the three credentials.
- No token without https, for a forked pull request, or with the feature turned off.

## 10. Decisions to make

1. **Names or ids in `sub`.** Slugs read well in a trust policy, but renaming a team or pipeline
   breaks the rule. Ids never change, but are hard to read. Proposed: slugs in `sub`, and ids in
   their own claims for AWS session tags and for Google Cloud and Azure, which can match any claim.
   Renaming a pipeline that has `aws-credentials` warns about it.
2. **How long credentials last in a run:** until the end of the stage (proposed), the whole run, or
   only the next step.
3. **Where `aws-credentials` runs:** on the server (proposed: the token never leaves Zelyq), or on
   the runner (works when the server cannot reach AWS, but the token then reaches the machine).
4. **Token lifetime:** 10 minutes (proposed), or a step setting up to 60 minutes.
5. **First version:** AWS and the generic `id-token` together (proposed), or AWS first.
