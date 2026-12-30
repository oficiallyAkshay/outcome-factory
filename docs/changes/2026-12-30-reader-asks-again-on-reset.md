The front process now asks a reader thread again on a new connection when a kept connection was closed while it idled, so that read stays on the reader and no longer falls back to the engine.
