# SPDX-License-Identifier: AGPL-3.0-or-later
#
# The fork's gateway tests (test/fluxer_gateway/fork/) and upstream's wire-epoch
# guard (test/fluxer_gateway/docs/wire_epoch_test.gleam), run by the "Test gateway"
# step of .forgejo/workflows/build-images.yaml before any image is built.
#
# BUILD_STAGE is fluxer_gateway/Dockerfile's `build` stage, tagged by that step: the
# same Erlang, Gleam and Rust as the shipped image, with its deps downloaded and the
# NIF built. Build context: the repository root. Nothing from here is pushed.
#
# The daemon is the build node's DinD, which cannot bind-mount the job's checkout,
# so the tests are copied in. The full upstream suite runs locally, not here.

ARG BUILD_STAGE=fluxer-gateway-build:local
FROM ${BUILD_STAGE} AS tests

WORKDIR /usr/src/app/fluxer_gateway

# Read by fork/activities_test and fork/guild_copy_test as ../packages/constants/fixtures.
COPY packages/constants/fixtures /usr/src/app/packages/constants/fixtures
COPY fluxer_gateway/scripts ./scripts
COPY fluxer_gateway/test ./test

RUN FLUXER_TEST_ONLY=fork/,docs/wire_epoch scripts/gleam.sh test
