#!/bin/sh
# Entrypoint of the optional Ollama service of the Oog stack (profiles ollama and ollama-gpu, see compose.yaml).
#
# Ollama shares the network of the workbench and listens on its loopback only (OLLAMA_HOST=127.0.0.1:11434): only
# processes in the workbench reach it, nothing else in the stack and nothing on the host.
#
# The script starts the server and pulls the embedding model OOG_OLLAMA_EMBED_MODEL when it is not there yet, so that
# the first embedding does not fail on a missing model. A model that cannot be pulled is logged, and the next start
# tries again; nothing here stops the server.
set -eu

MODEL=${OOG_OLLAMA_EMBED_MODEL:-}

log() {
    printf 'oog-ollama: %s\n' "$*" >&2
}

ollama serve &
server=$!
# docker stop: the server gets the signal and the time to stop.
stop() {
    kill -TERM "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
    exit 0
}
trap stop TERM INT

waited=0
until ollama list >/dev/null 2>&1; do
    waited=$((waited + 1))
    if [ "$waited" -gt 120 ]; then
        log "warning: the server did not answer within 120 s, the model is not pulled"
        MODEL=
        break
    fi
    sleep 1
done

if [ -n "$MODEL" ]; then
    if ollama show "$MODEL" >/dev/null 2>&1; then
        log "$MODEL is there"
    elif ollama pull "$MODEL" >/dev/null 2>&1; then
        log "$MODEL is pulled"
    else
        log "warning: $MODEL could not be pulled; the next start tries again"
    fi
fi

wait "$server"
