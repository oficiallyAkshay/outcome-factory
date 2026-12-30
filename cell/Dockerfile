# The cell image: tools only. No key, no private name, nothing personal: this repository is public.
# Built once by the cell-image workflow and published; every Railway cell starts from that one image. The versions are in
# tools.json and the cell's own number is in VERSION: change either and the number goes up.
# Pool Shark and Spillproof are not in the image: each start takes their latest release (receiver/poolshark.mjs, receiver/spillproof.mjs)
# from the repositories POOLSHARK_REPO and SPILLPROOF_REPO name.
FROM node:22-trixie-slim

ARG CLAUDE_CODE_VERSION
ARG CLAUDE_SWAP_VERSION
ARG PLAYWRIGHT_VERSION
ARG POOLSHARK_REPO
ARG SPILLPROOF_REPO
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
# Spillproof, the screen of a push to a public repository, is cloned at each start by a root step (receiver/spillproof.mjs), so a job
# cannot change it. It is at <SPILLPROOF_CLI> and at ~/.spillproof/scanner. The home folder is root's with the sticky bit: the cell user
# writes there and cannot replace what is root's. The private list is not here: a cell gets a command that reads it, or its hashes.
RUN mkdir /home/node/.spillproof && ln -s /opt/spillproof/current /home/node/.spillproof/scanner \
	&& chown root:node /home/node && chmod 1775 /home/node
ENV SPILLPROOF_CLI=/opt/spillproof/current/bin/spillproof.mjs SPILLPROOF_HOME=/var/lib/poolshark/spillproof
# The configuration repositories (receiver/config-repos.mjs) are copied by a root step: the folder of the copies is root's, so a job reads
# them and cannot change or replace them, and git lets the cell user read those folders. The skills folder takes the user's own files,
# and root's links in it stay.
# ~/.claude is root's too, so no job can rename or replace the skills folder the root step links into.
RUN mkdir -p /home/node/.outcome-factory/pins /home/node/.claude/skills \
	&& chown root:node /home/node/.outcome-factory /home/node/.claude /home/node/.claude/skills && chmod 1775 /home/node/.outcome-factory /home/node/.claude /home/node/.claude/skills \
	&& git config --system --add safe.directory '/home/node/.outcome-factory/pins/*'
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
# The one file of the engine the receiver reads (the start check). tests/cell-image-files.test.mjs fails when the receiver reads a file no line here copies.
COPY src/start-check.mjs src/credential-shapes.mjs src/act-words.mjs ./src/
RUN mkdir -p /scratch /var/lib/poolshark && chown node:node /scratch /var/lib/poolshark && ln -s /opt/rustup /home/node/.rustup
ENV CELL_VERSION=${CELL_VERSION} CELL_POOLSHARK_REPO=${POOLSHARK_REPO} CELL_SPILLPROOF_REPO=${SPILLPROOF_REPO} DISABLE_AUTOUPDATER=1 POOLSHARK_STATE_DIR=/var/lib/poolshark
USER node
RUN d="$(mktemp -d)" && cd "$d" && cargo init --lib --name probe -q && cargo generate-lockfile -q \
	&& cargo test --locked -q && cargo clippy --locked -- -D warnings && cargo fmt --check \
	&& cd / && rm -rf "$d" /scratch/cargo /scratch/cargo-target
# The start needs root for that one step; start.sh gives it up before the receiver runs.
USER root
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=15s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8000/health').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "cell/receiver/start.sh"]
