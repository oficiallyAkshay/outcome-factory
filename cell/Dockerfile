# The cell image: tools only. No key, no private name, nothing personal: this repository is public.
# Built once by the cell-image workflow and published; every Railway cell starts from that one image. The versions are in
# tools.json and the cell's own number is in VERSION: change either and the number goes up.
FROM node:22-trixie-slim

ARG CLAUDE_CODE_VERSION
ARG CLAUDE_SWAP_VERSION
ARG PLAYWRIGHT_VERSION
ARG POOLSHARK_COMMIT
ARG POOLSHARK_REPO
ARG SPILLPROOF_REPO
ARG SPILLPROOF_COMMIT
ARG GITLEAKS_VERSION
ARG GITLEAKS_SHA256
ARG RUSTUP_VERSION
ARG RUSTUP_SHA256
ARG RUST_VERSION
ARG CELL_VERSION

# tini is process 1: node does not collect orphans. git and gh for the job's clone and push; procps for ps.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git gh procps tini curl gcc libc6-dev python3 pipx \
	&& rm -rf /var/lib/apt/lists/*
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && npm cache clean --force
# The account switcher Pool Shark reads: a cell can hold several logins.
RUN PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install "claude-swap==${CLAUDE_SWAP_VERSION}"
# Pool Shark, pinned to one commit: it stays the part that picks the Claude account. The receiver starts it as a command.
RUN git init -q /opt/poolshark \
	&& git -C /opt/poolshark fetch -q --depth 1 https://github.com/${POOLSHARK_REPO}.git "${POOLSHARK_COMMIT}" \
	&& git -C /opt/poolshark checkout -q --detach FETCH_HEAD \
	&& test "$(git -C /opt/poolshark rev-parse HEAD)" = "${POOLSHARK_COMMIT}" \
	&& rm -rf /opt/poolshark/.git && cd /opt/poolshark && npm install -g . && chmod -R a+rX /opt/poolshark
# One headless browser with fonts, in a shared path; the last step draws a page and fails the build when it cannot.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN npm install -g "playwright-core@${PLAYWRIGHT_VERSION}" \
	&& playwright-core install --with-deps chromium-headless-shell \
	&& apt-get install -y --no-install-recommends fonts-liberation fonts-noto-color-emoji \
	&& BIN="$(find /opt/pw-browsers -type f -name chrome-headless-shell | head -n 1)" \
	&& test -x "$BIN" && ln -s "$BIN" /usr/local/bin/chromium && ln -s "$BIN" /usr/local/bin/chrome \
	&& chmod -R a+rX /opt/pw-browsers && rm -rf /var/lib/apt/lists/* && npm cache clean --force
RUN printf '<h1>ok</h1>' > /tmp/probe.html \
	&& chromium --no-sandbox --disable-gpu --screenshot=/tmp/probe.png --window-size=400,200 file:///tmp/probe.html \
	&& test -s /tmp/probe.png && rm -f /tmp/probe.html /tmp/probe.png
# Spillproof, the screen of a push to a public repository, at one commit. The private list is not here: it reaches a cell as hashes only.
RUN git init -q /opt/spillproof \
	&& git -C /opt/spillproof fetch -q --depth 1 https://github.com/${SPILLPROOF_REPO}.git "${SPILLPROOF_COMMIT}" \
	&& git -C /opt/spillproof checkout -q --detach FETCH_HEAD \
	&& test "$(git -C /opt/spillproof rev-parse HEAD)" = "${SPILLPROOF_COMMIT}" \
	&& rm -rf /opt/spillproof/.git && chmod -R a+rX /opt/spillproof
ENV SPILLPROOF_CLI=/opt/spillproof/bin/spillproof.mjs SPILLPROOF_HOME=/var/lib/poolshark/spillproof
# gitleaks, checked against its published sha256.
RUN curl -fsSL -o /tmp/gitleaks.tar.gz "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" \
	&& echo "${GITLEAKS_SHA256}  /tmp/gitleaks.tar.gz" | sha256sum -c - \
	&& tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks && rm -f /tmp/gitleaks.tar.gz && gitleaks version
# Rust with clippy and rustfmt in shared paths; gcc is above.
RUN curl -fsSL -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" \
	&& echo "${RUSTUP_SHA256}  /tmp/rustup-init" | sha256sum -c - && chmod +x /tmp/rustup-init \
	&& RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" -c clippy -c rustfmt \
	&& rm -f /tmp/rustup-init && chmod -R a+rX /opt/rustup /opt/cargo \
	&& apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/scratch/cargo CARGO_TARGET_DIR=/scratch/cargo-target PATH=/opt/cargo/bin:${PATH}
RUN git config --system credential.https://github.com.helper '!gh auth git-credential' \
	&& git config --system user.name "Outcome Factory" && git config --system user.email "noreply@outcome-factory.invalid"

# The receiver, owned by root: a job cannot change it.
WORKDIR /app
COPY cell/VERSION cell/tools.json ./cell/
COPY cell/receiver ./cell/receiver
RUN mkdir -p /scratch /var/lib/poolshark && chown node:node /scratch /var/lib/poolshark && ln -s /opt/rustup /home/node/.rustup
ENV CELL_VERSION=${CELL_VERSION} DISABLE_AUTOUPDATER=1 POOLSHARK_STATE_DIR=/var/lib/poolshark
USER node
RUN d="$(mktemp -d)" && cd "$d" && cargo init --lib --name probe -q && cargo generate-lockfile -q \
	&& cargo test --locked -q && cargo clippy --locked -- -D warnings && cargo fmt --check \
	&& cd / && rm -rf "$d" /scratch/cargo /scratch/cargo-target
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=15s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8000/health').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "cell/receiver/main.mjs"]
