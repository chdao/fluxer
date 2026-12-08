#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Text and dry-run checks for .forgejo/workflows/build-images.yaml (with
# .forgejo/gateway-tests.Dockerfile, which its "Test gateway" step builds) and
# .forgejo/k8s-changes-member-cosmetics.patch. No network, no docker, no registry:
# the "Build and push" step is extracted and run with docker and git stubbed out.
#
#   .forgejo/tests/build_images_workflow.test.sh
#
# patch_applies_to_a_copy needs the deployment checkout (default ~/projects/fluxer,
# override with FLUXER_DEPLOY_DIR). Only its k8s/ and scripts/pin-images.sh are copied;
# secrets/ is never read or copied. Without the checkout that case is skipped, not failed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORKFLOW="$ROOT/.forgejo/workflows/build-images.yaml"
PATCH="$ROOT/.forgejo/k8s-changes-member-cosmetics.patch"
DEPLOY_DIR=${FLUXER_DEPLOY_DIR:-$HOME/projects/fluxer}

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

failures=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1: $2"; failures=$((failures + 1)); }
skip() { echo "skip - $1: $2"; }

# The body of the "Build and push" step's `run: |` block, de-indented.
extract_build_step() {
	awk '
		/^      - name: Build and push$/ { in_step = 1; next }
		in_step && /^      - name: / { exit }
		in_step && /^        run: \|$/ { in_run = 1; next }
		in_run {
			if ($0 ~ /^ *$/) { print ""; next }
			if ($0 !~ /^          /) { exit }
			print substr($0, 11)
		}
	' "$WORKFLOW"
}

# Runs the extracted step with GITHUB_REF=$1 and the given image input; prints the
# docker invocations, one per line.
run_build_step() {
	local ref=$1 images_input=$2 dir="$WORK/run-$RANDOM"
	mkdir -p "$dir/bin" "$dir/src/.forgejo"
	echo "2026.1120.185209" >"$dir/src/.forgejo/upstream-version"
	cat >"$dir/bin/docker" <<-'EOF'
		#!/usr/bin/env bash
		echo "docker $*" >>"$DOCKER_LOG"
	EOF
	cat >"$dir/bin/git" <<-'EOF'
		#!/usr/bin/env bash
		case "$*" in
			"rev-parse --short=9 HEAD") echo abcdef123 ;;
			"log -1 "*) echo 2026-11-25T00:00:00Z ;;
			*) echo "unexpected git $*" >&2; exit 1 ;;
		esac
	EOF
	chmod +x "$dir/bin/docker" "$dir/bin/git"
	extract_build_step >"$dir/step.sh"
	(
		cd "$dir/src"
		ALL_IMAGES=$(sed -n 's/^  ALL_IMAGES: //p' "$WORKFLOW")
		export ALL_IMAGES
		export PATH="$dir/bin:$PATH" DOCKER_LOG="$dir/docker.log" BUILD_LOG="$dir/build.log"
		export REGISTRY=registry.example.invalid GITHUB_REPOSITORY_OWNER=charles
		export GITHUB_SHA=abcdef1234567890 GITHUB_REF="$ref" IMAGES_INPUT="$images_input"
		export REGISTRY_TOKEN=not-a-token
		bash "$dir/step.sh" >/dev/null 2>&1
	) || { echo "STEP-FAILED"; return 0; }
	cat "$dir/docker.log"
}

# --- admin_is_built -----------------------------------------------------------
t=admin_is_built
all_images=$(sed -n 's/^  ALL_IMAGES: //p' "$WORKFLOW")
if ! grep -qw admin <<<"$all_images"; then
	fail $t "ALL_IMAGES ('$all_images') has no admin"
elif ! grep -Eq '^ *admin\) dockerfile=fluxer_admin/Dockerfile;' "$WORKFLOW"; then
	fail $t "the case has no 'admin) dockerfile=fluxer_admin/Dockerfile'"
elif ! grep -q 'admin' <<<"$(sed -n '/^        description: /p' "$WORKFLOW")"; then
	fail $t "the workflow_dispatch input description does not list admin"
else
	log=$(run_build_step refs/heads/main "")
	if [ "$log" = STEP-FAILED ]; then
		fail $t "the extracted build step failed"
	elif ! grep -Eq -- '^docker build .*-f fluxer_admin/Dockerfile .*-t registry.example.invalid/charles/fluxer-admin:2026.1120.185209-sb.abcdef123( |$)' <<<"$log"; then
		fail $t "no docker build of fluxer-admin from fluxer_admin/Dockerfile"
	elif ! grep -qx 'docker push -q registry.example.invalid/charles/fluxer-admin:2026.1120.185209-sb.abcdef123' <<<"$log"; then
		fail $t "the immutable admin tag is not pushed"
	else
		pass $t
	fi
fi

# --- moving_tag_only_on_main -----------------------------------------------------
t=moving_tag_only_on_main
# Text check: every non-comment line naming :soundboard sits inside an
# `if [ "${GITHUB_REF...}" = refs/heads/main ]; then ... fi` block of the build step.
outside=$(extract_build_step | awk '
	/^[[:space:]]*#/ { next }
	/^[[:space:]]*if .*GITHUB_REF.*= *"?refs\/heads\/main"?/ { depth++; next }
	depth > 0 && /^[[:space:]]*fi([[:space:]]|$)/ { depth--; next }
	/:soundboard/ && depth == 0 { print NR": "$0 }
')
moving_lines=$(extract_build_step | grep -v '^[[:space:]]*#' | grep -c ':soundboard' || true)
if [ -n "$outside" ]; then
	fail $t "':soundboard' outside the refs/heads/main condition: $outside"
elif [ "$moving_lines" -eq 0 ]; then
	fail $t "the build step never tags :soundboard"
else
	# Behaviour: a branch build tags and pushes nothing moving; main moves every image.
	branch_log=$(run_build_step refs/heads/feature/member-cosmetics "")
	main_log=$(run_build_step refs/heads/main "")
	if [ "$branch_log" = STEP-FAILED ] || [ "$main_log" = STEP-FAILED ]; then
		fail $t "the extracted build step failed"
	elif grep -q ':soundboard' <<<"$branch_log"; then
		fail $t "a non-main build touches :soundboard: $(grep ':soundboard' <<<"$branch_log" | head -1)"
	elif ! grep -q 'docker push -q registry.example.invalid/charles/fluxer-api:2026.1120.185209-sb.abcdef123' <<<"$branch_log"; then
		fail $t "a non-main build does not push the immutable tag"
	else
		missing=""
		for image in $all_images; do
			grep -qx "docker push -q registry.example.invalid/charles/fluxer-$image:soundboard" <<<"$main_log" ||
				missing="$missing $image"
		done
		if [ -n "$missing" ]; then
			fail $t "a main build does not push :soundboard for:$missing"
		else
			pass $t
		fi
	fi
fi

# --- patch_applies_to_a_copy -----------------------------------------------------
t=patch_applies_to_a_copy
if [ ! -f "$PATCH" ]; then
	fail $t "missing $PATCH"
elif [ ! -f "$DEPLOY_DIR/k8s/50-core.yaml" ] || [ ! -f "$DEPLOY_DIR/scripts/pin-images.sh" ]; then
	skip $t "no deployment checkout at $DEPLOY_DIR"
else
	copy="$WORK/deploy"
	mkdir -p "$copy/scripts"
	# Only what the patch touches. Never secrets/.
	cp -r "$DEPLOY_DIR/k8s" "$copy/k8s"
	cp "$DEPLOY_DIR/scripts/pin-images.sh" "$copy/scripts/pin-images.sh"
	if grep -q '^[-+][-+][-+] [ab]/secrets' "$PATCH"; then
		fail $t "the patch touches secrets/"
	elif ! out=$(cd "$copy" && patch -p1 --dry-run <"$PATCH" 2>&1); then
		fail $t "patch -p1 --dry-run failed: $out"
	elif ! (cd "$copy" && patch -s -p1 <"$PATCH"); then
		fail $t "patch -p1 failed on the copy"
	else
		fork=$(sed -n 's/^FORK_IMAGES="\(.*\)"$/\1/p' "$copy/scripts/pin-images.sh")
		upstream=$(sed -n 's/^UPSTREAM_IMAGES="\(.*\)"$/\1/p' "$copy/scripts/pin-images.sh")
		admin_block=$(awk '/^metadata: \{name: admin, namespace: fluxer\}/ { on = 1 } on && /^---/ { exit } on' "$copy/k8s/50-core.yaml")
		if ! grep -qw admin <<<"$fork" || grep -qw admin <<<"$upstream"; then
			fail $t "pin-images.sh does not move admin to FORK_IMAGES (fork='$fork' upstream='$upstream')"
		elif ! grep -Eq '^        image: registry\.forked\.io/charles/fluxer-admin:' <<<"$admin_block"; then
			fail $t "the admin Deployment does not use registry.forked.io/charles/fluxer-admin"
		elif ! grep -q 'name: forked-registry-pull' <<<"$admin_block"; then
			fail $t "the admin Deployment has no imagePullSecrets for the fork registry"
		elif grep -q 'ghcr.io/fluxerapp/fluxer-admin' "$copy"/k8s/*.yaml; then
			fail $t "ghcr.io/fluxerapp/fluxer-admin is still referenced"
		else
			# The patched pin-images.sh's fork loop must re-pin the admin line.
			(cd "$copy" && for image in $fork; do
				sed -i -E "s#image: registry.forked.io/charles/fluxer-$image:.*\$#image: registry.forked.io/charles/fluxer-$image:TEST-TAG#" k8s/*.yaml
			done)
			if grep -q 'image: registry.forked.io/charles/fluxer-admin:TEST-TAG$' "$copy/k8s/50-core.yaml"; then
				pass $t
			else
				fail $t "pin-images.sh's fork loop does not re-pin the admin image"
			fi
		fi
	fi
fi

# --- The "Test gateway" step ------------------------------------------------------
# The fork's gateway tests and upstream's wire-epoch guard run in the gateway
# Dockerfile's build stage before any image is built or pushed.
TESTS_DOCKERFILE="$ROOT/.forgejo/gateway-tests.Dockerfile"

# The body of the named step's `run: |` block, de-indented.
extract_step() {
	awk -v name="$1" '
		$0 == "      - name: " name { in_step = 1; next }
		in_step && /^      - name: / { exit }
		in_step && /^        run: \|$/ { in_run = 1; next }
		in_run {
			if ($0 ~ /^ *$/) { print ""; next }
			if ($0 !~ /^          /) { exit }
			print substr($0, 11)
		}
	' "$WORKFLOW"
}

# Runs the extracted "Test gateway" step with the given image input. A docker
# call whose arguments contain $2 (when set) fails. Prints the docker
# invocations, then "STATUS=<exit status>".
run_gateway_test_step() {
	local images_input=$1 fail_on=${2:-} dir="$WORK/gw-$RANDOM" status=0
	mkdir -p "$dir/bin" "$dir/src"
	cat >"$dir/bin/docker" <<-'EOF'
		#!/usr/bin/env bash
		echo "docker $*" >>"$DOCKER_LOG"
		if [ -n "$DOCKER_FAIL_ON" ] && [[ "$*" == *"$DOCKER_FAIL_ON"* ]]; then exit 1; fi
		exit 0
	EOF
	chmod +x "$dir/bin/docker"
	: >"$dir/docker.log"
	extract_step "Test gateway" >"$dir/step.sh"
	(
		cd "$dir/src"
		ALL_IMAGES=$(sed -n 's/^  ALL_IMAGES: //p' "$WORKFLOW")
		export ALL_IMAGES
		export PATH="$dir/bin:$PATH" DOCKER_LOG="$dir/docker.log" BUILD_LOG="$dir/build.log"
		export DOCKER_FAIL_ON="$fail_on" GITHUB_RUN_NUMBER=77 IMAGES_INPUT="$images_input"
		bash "$dir/step.sh" >/dev/null 2>&1
	) || status=$?
	cat "$dir/docker.log"
	echo "STATUS=$status"
}

# --- gateway_tests_run_before_the_gateway_image ------------------------------------
t=gateway_tests_run_before_the_gateway_image
test_line=$(grep -n '^      - name: Test gateway$' "$WORKFLOW" | cut -d: -f1 || true)
build_line=$(grep -n '^      - name: Build and push$' "$WORKFLOW" | cut -d: -f1 || true)
if [ -z "$test_line" ]; then
	fail $t "the workflow has no 'Test gateway' step"
elif [ -z "$build_line" ] || [ "$test_line" -gt "$build_line" ]; then
	fail $t "the 'Test gateway' step does not come before 'Build and push'"
elif [ ! -f "$TESTS_DOCKERFILE" ]; then
	fail $t "missing $TESTS_DOCKERFILE"
elif ! grep -qx 'RUN FLUXER_TEST_ONLY=fork/,docs/wire_epoch scripts/gleam.sh test' "$TESTS_DOCKERFILE"; then
	fail $t "the tests Dockerfile does not run 'FLUXER_TEST_ONLY=fork/,docs/wire_epoch scripts/gleam.sh test'"
elif ! grep -Eq '^COPY fluxer_gateway/test \./test$' "$TESTS_DOCKERFILE" ||
	! grep -Eq '^COPY fluxer_gateway/scripts \./scripts$' "$TESTS_DOCKERFILE" ||
	! grep -Eq '^COPY packages/constants/fixtures /usr/src/app/packages/constants/fixtures$' "$TESTS_DOCKERFILE"; then
	fail $t "the tests Dockerfile does not copy test/, scripts/ and the shared fixtures"
elif ! grep -Eq '^FROM \$\{BUILD_STAGE\} AS tests$' "$TESTS_DOCKERFILE"; then
	fail $t "the tests Dockerfile does not start from the build stage it is given"
else
	out=$(run_gateway_test_step "")
	stage_build=$(grep -E -- '^docker build .*-f fluxer_gateway/Dockerfile .*--target build ' <<<"$out" || true)
	tests_build=$(grep -E -- '^docker build .*-f \.forgejo/gateway-tests\.Dockerfile ' <<<"$out" || true)
	stage_tag=$(sed -n 's/.* -t \([^ ]*\) .*/\1/p' <<<"$stage_build")
	if ! grep -qx 'STATUS=0' <<<"$out"; then
		fail $t "the extracted step failed: $out"
	elif [ -z "$stage_build" ] || [ -z "$stage_tag" ]; then
		fail $t "no tagged build of the gateway Dockerfile's build stage"
	elif [ -z "$tests_build" ]; then
		fail $t "no build of .forgejo/gateway-tests.Dockerfile"
	elif ! grep -q -- "--build-arg BUILD_STAGE=$stage_tag " <<<"$tests_build"; then
		fail $t "the tests build is not given the build stage ($stage_tag): $tests_build"
	elif ! grep -q -- '--no-cache-filter tests ' <<<"$tests_build"; then
		fail $t "the tests could be skipped as a cached layer"
	elif ! grep -q -- '--platform linux/amd64 ' <<<"$stage_build"; then
		fail $t "the build stage is not built for linux/amd64, so the image build cannot reuse it"
	elif [ "$(grep -n -- 'gateway-tests.Dockerfile' <<<"$out" | cut -d: -f1)" -lt \
		"$(grep -n -- '--target build' <<<"$out" | cut -d: -f1)" ]; then
		fail $t "the tests are built before the build stage"
	else
		pass $t
	fi
fi

# --- gateway_tests_only_when_the_gateway_is_built ---------------------------------
t=gateway_tests_only_when_the_gateway_is_built
out=$(run_gateway_test_step "api admin")
if ! grep -qx 'STATUS=0' <<<"$out"; then
	fail $t "the step failed without the gateway: $out"
elif grep -q '^docker build' <<<"$out"; then
	fail $t "a build without the gateway still builds: $(grep '^docker build' <<<"$out" | head -1)"
else
	out=$(run_gateway_test_step "gateway")
	if ! grep -q 'gateway-tests.Dockerfile' <<<"$out"; then
		fail $t "an input of just 'gateway' does not run the tests"
	else
		pass $t
	fi
fi

# --- a_failing_gateway_test_stops_the_job -----------------------------------------
t=a_failing_gateway_test_stops_the_job
out=$(run_gateway_test_step "" gateway-tests.Dockerfile)
if grep -qx 'STATUS=0' <<<"$out"; then
	fail $t "the step succeeds when the tests fail"
else
	out=$(run_gateway_test_step "" "--target build")
	if grep -qx 'STATUS=0' <<<"$out"; then
		fail $t "the step succeeds when the build stage fails"
	elif grep -q 'gateway-tests.Dockerfile' <<<"$out"; then
		fail $t "the tests run on a failed build stage"
	else
		pass $t
	fi
fi

if [ "$failures" -ne 0 ]; then
	echo "$failures failed"
	exit 1
fi
echo "all passed"
