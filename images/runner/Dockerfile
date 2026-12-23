# syntax=docker/dockerfile:1
#
# The Seifert runner image (ARCHITECTURE.md, "Runner"): a distroless Node base with no shell and no
# package manager, a pinned `terraform` whose checksum is verified, a provider filesystem mirror
# built from lock files, and the runner as one esbuild bundle (no node_modules). It runs as a
# non-root user and writes only below /tmp, so the root filesystem can be read-only (mount /tmp as
# a tmpfs or an ephemeral volume).
#
# Build from the repository root after `pnpm build`:
#   docker build -f images/runner/Dockerfile -t seifert-runner .
#
# Not built yet: S3 had no network. Before the first build, pin the two base images by digest
# and fill in the terraform checksums (TODO(S6)); the build refuses to run with the placeholders.

# TODO(S6): pin by digest, for example debian:12-slim@sha256:<digest>.
ARG BUILDER_IMAGE=debian:12-slim
# TODO(S6): pin by digest, for example gcr.io/distroless/nodejs22-debian12:nonroot@sha256:<digest>.
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot

FROM ${BUILDER_IMAGE} AS terraform
ARG TARGETARCH
ARG TERRAFORM_VERSION=1.15.8
# TODO(S6): from terraform_1.15.8_SHA256SUMS, after checking its signature with HashiCorp's key.
ARG TERRAFORM_SHA256_AMD64=TODO
ARG TERRAFORM_SHA256_ARM64=TODO
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) sum="${TERRAFORM_SHA256_AMD64}" ;; \
      arm64) sum="${TERRAFORM_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    if ! printf '%s' "${sum}" | grep -Eq '^[0-9a-f]{64}$'; then \
      echo "the terraform checksum for ${TARGETARCH} is not pinned" >&2; exit 1; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl unzip; \
    curl -fsSLo /tmp/terraform.zip \
      "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_${TARGETARCH}.zip"; \
    echo "${sum}  /tmp/terraform.zip" | sha256sum -c -; \
    mkdir -p /out/bin; \
    unzip -q /tmp/terraform.zip terraform -d /out/bin; \
    /out/bin/terraform version

# One directory per provider set, each with a configuration and its .terraform.lock.hcl (locked
# for linux_amd64 and linux_arm64). Every set is mirrored into the same directory, so the mirror
# holds every version some set locks; stacks must lock versions the mirror has.
COPY images/runner/providers/ /mirror-src/
RUN set -eu; \
    found=0; \
    for set in /mirror-src/*/; do \
      found=1; \
      test -f "${set}.terraform.lock.hcl" || { echo "${set} has no .terraform.lock.hcl" >&2; exit 1; }; \
      (cd "${set}" && /out/bin/terraform providers mirror -platform="linux_${TARGETARCH}" /out/providers); \
    done; \
    test "${found}" = 1
# Check the mirror the way the runner uses it: filesystem mirror only, lock file read-only, so
# every package must match a lock file checksum.
RUN set -eu; \
    printf 'disable_checkpoint = true\nprovider_installation {\n  filesystem_mirror {\n    path = "/out/providers"\n  }\n}\n' > /tmp/mirror.rc; \
    for set in /mirror-src/*/; do \
      rm -rf /tmp/verify; cp -r "${set}" /tmp/verify; \
      (cd /tmp/verify && TF_CLI_CONFIG_FILE=/tmp/mirror.rc /out/bin/terraform init -backend=false -input=false -lockfile=readonly); \
    done

FROM ${RUNTIME_IMAGE}
COPY --from=terraform /out/bin/terraform /opt/seifert/bin/terraform
COPY --from=terraform /out/providers /opt/seifert/providers
COPY packages/runner/bundle/runner.mjs /opt/seifert/runner.mjs
# TODO(S6): generator steps (ARCHITECTURE.md, "Sources"). Each supported tool is baked in at the
# versions stacks may pin, never downloaded at job time: for `errtraq`, its CLI bundled into one
# file at a pinned release (/opt/seifert/generators/errtraq/<version>/cli.mjs), run by
# /nodejs/bin/node without a shell, and listed for the entry point (SEIFERT_GENERATORS, a JSON map
# of tool to { version, command, args }) and for `parseStackRegistry` (`generators`). Open: errtraq
# stack files import errtraq's packages and its generated roots reference `errtraq build` output,
# which the bundle must provide (see the S5 journal entry).
# The entry point reads these with the rest of its SEIFERT_* settings and refuses unknown ones
# (packages/runner/src/settings.ts); the task definition adds the deployment's (SEIFERT_REGION,
# SEIFERT_STORE_TABLE, SEIFERT_BLOB_BUCKET, SEIFERT_VAULT_*, SEIFERT_SOURCES, SEIFERT_JOB_ROLE_ARN;
# TODO(S6c): from the generated root) and RunTask the job's (SEIFERT_JOB_ID, SEIFERT_STACK,
# SEIFERT_PLAN_ID).
ENV SEIFERT_TERRAFORM=/opt/seifert/bin/terraform \
    SEIFERT_PROVIDER_MIRROR=/opt/seifert/providers \
    SEIFERT_WORK_ROOT=/tmp/seifert \
    NODE_ENV=production
USER 65532:65532
WORKDIR /tmp
# TODO(S9): the Lambda executor needs the runtime API loop; ECS and CodeBuild run this directly.
ENTRYPOINT ["/nodejs/bin/node", "/opt/seifert/runner.mjs"]
