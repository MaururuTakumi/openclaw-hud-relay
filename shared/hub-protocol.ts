export type HubRole = "app" | "relay";

export type HubControlMessage = { type: "peer-online" } | { type: "peer-offline" };

export const HUB_RECONNECT_CLOSE_CODE = 4000;
export const HUB_BACKPRESSURE_CLOSE_CODE = 1013;
export const HUB_INVALID_FRAME_CLOSE_CODE = 1008;
export const HUB_MAX_FRAME_CLOSE_CODE = 1009;
export const HUB_IDLE_CLOSE_CODE = 1001;
export const HUB_DEFAULT_PATH = "/hub";
export const HUB_DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
export const HUB_DEFAULT_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const HUB_DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const HUB_DEFAULT_PING_INTERVAL_MS = 30 * 1000;
export const HUB_DEFAULT_HELLO_TIMEOUT_MS = 5 * 1000;
