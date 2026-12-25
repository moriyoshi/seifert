# syntax=docker/dockerfile:1
#
# The Seifert runner image (ARCHITECTURE.md, "Runner"): a distroless Node base with no shell and no
# package manager, a pinned `terraform` whose checksum is verified, a provider filesystem mirror
# built from lock files, and the runner as one esbuild bundle (no node_modules). It runs as a
# non-root user and writes only below /tmp, so the root filesystem can be read-only (mount /tmp as
# a tmpfs or an ephemeral volume).
#
# The build context is what `seifert build` writes to `<out>/runner-image/`: this file, the
# runner bundle (`runner.mjs`) and the provider sets (`providers/<set>/main.tf` with its
# `.terraform.lock.hcl`, generated from the union of the stacks' allow-lists and locked with
# `--lock-providers`):
#   seifert build --deployment <file> --registry <file> --out out --lock-providers terraform
#   docker build -t seifert-runner out/runner-image
#
# Pins (checked 2026-12-24): both base images by the digest of their multi-platform index, and
# terraform by the checksums of terraform_1.15.8_SHA256SUMS, whose signature was verified with
# HashiCorp's key (fingerprint C874 011F 0AB4 0511 0D02 1055 3436 5D94 72D7 468F, signing subkey
# 374E C75B 4859 1360 4A83 1CC7 C820 C6D5 CD27 AB87). Update all three together.

ARG BUILDER_IMAGE=debian:12-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e

FROM ${BUILDER_IMAGE} AS terraform
ARG TARGETARCH
ARG TERRAFORM_VERSION=1.15.8
ARG TERRAFORM_SHA256_AMD64=d25ce7b6902013ad905db3d2eab0be4cd905887fe88b81a6171b8d5503c31f3d
ARG TERRAFORM_SHA256_ARM64=8891e9dcedc9e3b8950bc6af9d4d8af1f4cfade3062f53b9dc403a89f6ce8c9c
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
COPY providers/ /mirror-src/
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

# tini 0.19.0, the static build: PID 1 on ECS after the credential handover, because Node cannot
# reap orphans re-parented to it (packages/runner/src/handover.ts). Checksums checked 2026-12-25;
# both binaries' detached signatures verified with the maintainer's key (Thomas Orozco,
# 595E 85A6 B1B4 779E A4DA AEC7 0B58 8DFF 0527 A9B7).
FROM ${BUILDER_IMAGE} AS tini
ARG TARGETARCH
ARG TINI_VERSION=0.19.0
ARG TINI_SHA256_AMD64=c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee
ARG TINI_SHA256_ARM64=eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) sum="${TINI_SHA256_AMD64}" ;; \
      arm64) sum="${TINI_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    mkdir -p /out/bin; \
    curl -fsSLo /out/bin/tini \
      "https://github.com/krallin/tini/releases/download/v${TINI_VERSION}/tini-static-${TARGETARCH}"; \
    echo "${sum}  /out/bin/tini" | sha256sum -c -; \
    chmod 0555 /out/bin/tini

FROM ${RUNTIME_IMAGE}
COPY --from=terraform /out/bin/terraform /opt/seifert/bin/terraform
COPY --from=tini /out/bin/tini /opt/seifert/bin/tini
COPY --from=terraform /out/providers /opt/seifert/providers
COPY runner.mjs /opt/seifert/runner.mjs
# Later (generators are disabled, decided 2026-12-23): generator steps (ARCHITECTURE.md, "Sources"). Each supported tool is baked in at the
# versions stacks may pin, never downloaded at job time: for `errtraq`, its CLI bundled into one
# file at a pinned release (/opt/seifert/generators/errtraq/<version>/cli.mjs), run by
# /nodejs/bin/node without a shell, and listed for the entry point (SEIFERT_GENERATORS, a JSON map
# of tool to { version, command, args }) and for `parseStackRegistry` (`generators`). Open: errtraq
# stack files import errtraq's packages and its generated roots reference `errtraq build` output,
# which the bundle must provide (see the S5 journal entry).
# The entry point reads these with the rest of its SEIFERT_* settings and refuses unknown ones
# (packages/runner/src/settings.ts); the task definition adds the deployment's (SEIFERT_REGION,
# SEIFERT_STORE_TABLE, SEIFERT_BLOB_BUCKET, SEIFERT_VAULT_*, SEIFERT_SOURCES from the generated
# root, SEIFERT_JOB_ROLE_ARN from the ecs-runner module) and RunTask the job's (SEIFERT_JOB_ID,
# SEIFERT_STACK, SEIFERT_PLAN_ID).
ENV SEIFERT_TERRAFORM=/opt/seifert/bin/terraform \
    SEIFERT_INIT=/opt/seifert/bin/tini \
    SEIFERT_PROVIDER_MIRROR=/opt/seifert/providers \
    SEIFERT_WORK_ROOT=/tmp/seifert \
    NODE_ENV=production
USER 65532:65532
WORKDIR /tmp
# One entry point for every executor: ECS runs it as the container's PID 1 (no init process) with the job
# values in the environment, and the handover makes tini PID 1 with the runner as its child; as a Lambda container image (AWS_LAMBDA_RUNTIME_API set) it serves the runtime
# API (packages/runner/src/lambda.ts). On both it first hands its base credentials (Lambda's keys, ECS's
# container credentials URI) over to a re-executed image of itself and refuses to start while any readable
# /proc/<pid>/environ still holds them (packages/runner/src/handover.ts). CodeBuild is not supported: it
# needs a shell in the build image (ARCHITECTURE.md, "Executors not supported").
ENTRYPOINT ["/nodejs/bin/node", "/opt/seifert/runner.mjs"]
